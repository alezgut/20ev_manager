//! Live table HUD: finds running poker table windows and keeps one frameless, transparent
//! overlay window glued to each of them.
//!
//! Winamax (Electron) table windows: class `Chrome_WidgetWin_1`, title `Winamax <table name>`,
//! frameless (client = window). The lobby is titled just `Winamax`.
//!
//! The overlay is a TOPMOST window placed over its table. Making it an owned window of the table
//! (`GWLP_HWNDPARENT`, still attempted in `configure_overlay`) or inserting it next to the table in
//! z-order is silently refused across processes on many PCs (UIPI), so z-order is not relied on:
//! the overlay is hidden while its table is minimized, and the window region is cut down to the
//! HUD panel rectangles minus every window stacked above the table (`occluders`), so panels never
//! float over unrelated windows and every other pixel passes mouse input straight to the table.
//! It never activates (`WS_EX_NOACTIVATE`) and stays out of the taskbar and Alt-Tab
//! (`WS_EX_TOOLWINDOW`).

/// One detected table window, in physical screen pixels.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HudTableWindow {
    pub hwnd: isize,
    pub table_name: String,
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
    /// `false` while minimized / hidden.
    pub visible: bool,
    /// Screen rectangles `[x, y, w, h]` (physical px) of windows stacked above this table that
    /// overlap it (other tables, browsers, our own popups...). HUD panels are clipped by them.
    pub occluders: Vec<[i32; 4]>,
}

/// Overlay creation attempts for one table window before giving up on it.
pub const MAX_OVERLAY_ATTEMPTS: u32 = 5;
/// Shortest pause between two attempts for the same table (a table being dragged resyncs many
/// times a second: those must not burn every attempt at once).
pub const OVERLAY_RETRY_GAP: std::time::Duration = std::time::Duration::from_secs(4);

/// Failed overlay creations per table window: a window or WebView that cannot be built is retried
/// a few times, then left alone until the table window is closed (not forever every few seconds).
#[derive(Default)]
pub struct OverlayAttempts {
    failed: std::collections::HashMap<isize, (u32, std::time::Instant)>,
}

impl OverlayAttempts {
    /// Whether an overlay for this table may be created now.
    pub fn may_try(&self, hwnd: isize, now: std::time::Instant) -> bool {
        self.failed.get(&hwnd).is_none_or(|(n, at)| {
            *n < MAX_OVERLAY_ATTEMPTS && now.saturating_duration_since(*at) >= OVERLAY_RETRY_GAP
        })
    }

    /// Records a failed creation; `true` when that was the last attempt (report it once).
    pub fn failed(&mut self, hwnd: isize, now: std::time::Instant) -> bool {
        let e = self.failed.entry(hwnd).or_insert((0, now));
        e.0 += 1;
        e.1 = now;
        e.0 == MAX_OVERLAY_ATTEMPTS
    }

    /// The overlay was built.
    pub fn succeeded(&mut self, hwnd: isize) {
        self.failed.remove(&hwnd);
    }

    /// Forgets tables whose window is gone (a new window gets its attempts afresh).
    pub fn retain_tables(&mut self, alive: impl Fn(isize) -> bool) {
        self.failed.retain(|h, _| alive(*h));
    }
}

/// Extracts the table name from a Winamax table window title, or `None` for non-table windows.
pub fn winamax_table_name_from_title(title: &str) -> Option<&str> {
    let name = title.strip_prefix("Winamax ")?.trim();
    if name.is_empty() {
        return None;
    }
    Some(name)
}

/// Most panel rectangles kept from one region message. A table holds up to 9 opponents, each with
/// a capsule, several dynamic-HUD tables and a line badge, plus the hover card: well above 32.
/// Rectangles past the limit would be cut out of the window (invisible and not clickable).
pub const MAX_REGION_RECTS: usize = 256;

/// Parses `{"type":"hud_region","rects":[[x,y,w,h,radius?],...]}` posted by the overlay page
/// (CSS px). `radius` is the panel's corner radius; without it (or when negative) the corner is
/// derived from the height, which fits pill-shaped capsules only.
pub fn parse_region_message(msg: &str) -> Option<Vec<[f64; 5]>> {
    let v: serde_json::Value = serde_json::from_str(msg).ok()?;
    if v.get("type")?.as_str()? != "hud_region" {
        return None;
    }
    let mut out = Vec::new();
    for r in v.get("rects")?.as_array()?.iter().take(MAX_REGION_RECTS) {
        let a = r.as_array()?;
        if a.len() != 4 && a.len() != 5 {
            return None;
        }
        let mut q = [0f64, 0.0, 0.0, 0.0, -1.0];
        for (i, x) in a.iter().enumerate() {
            let f = x.as_f64()?;
            if !f.is_finite() {
                return None;
            }
            q[i] = f;
        }
        if q[2] > 0.0 && q[3] > 0.0 {
            out.push(q);
        }
    }
    Some(out)
}

#[cfg(windows)]
mod imp {
    use super::HudTableWindow;
    use std::ffi::c_void;
    use std::mem::size_of;
    use windows_sys::core::BOOL;
    use windows_sys::Win32::Foundation::{HWND, LPARAM, POINT, RECT};
    use windows_sys::Win32::Graphics::Dwm::{
        DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS,
    };
    use windows_sys::Win32::Graphics::Gdi::{
        ClientToScreen, CombineRgn, CreateRectRgn, CreateRoundRectRgn, DeleteObject, SetWindowRgn, RGN_DIFF, RGN_OR,
    };
    use windows_sys::Win32::System::Threading::GetCurrentProcessId;
    use windows_sys::Win32::UI::HiDpi::GetDpiForWindow;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetClassNameW, GetClientRect, GetWindowLongPtrW, GetWindowThreadProcessId,
        HWND_TOPMOST, GetWindowRect, GetWindowTextW, IsIconic,
        IsWindow, IsWindowVisible, SetWindowLongPtrW, SetWindowPos, ShowWindow, GWLP_HWNDPARENT,
        GWL_EXSTYLE, SWP_NOACTIVATE, SWP_NOOWNERZORDER, SWP_NOZORDER, SW_HIDE, SW_SHOWNOACTIVATE,
        WS_EX_APPWINDOW, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TRANSPARENT,
    };

    fn wide_to_string(buf: &[u16]) -> String {
        let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        String::from_utf16_lossy(&buf[..end])
    }

    struct RawWin {
        hwnd: HWND,
        rect: [i32; 4],
        table_name: Option<String>,
        minimized: bool,
    }

    struct EnumCtx {
        wins: Vec<RawWin>,
        own_pid: u32,
    }

    fn window_rect_phys(hwnd: HWND) -> RECT {
        let mut r = RECT { left: 0, top: 0, right: 0, bottom: 0 };
        // DWM extended frame bounds are always in physical pixels (the Winamax process is not
        // DPI-aware, so its own GetWindowRect coordinates are virtualized).
        let hr = unsafe {
            DwmGetWindowAttribute(
                hwnd,
                DWMWA_EXTENDED_FRAME_BOUNDS as u32,
                (&raw mut r).cast::<c_void>(),
                size_of::<RECT>() as u32,
            )
        };
        if hr != 0 {
            unsafe { GetWindowRect(hwnd, &mut r) };
        }
        r
    }

    fn is_cloaked(hwnd: HWND) -> bool {
        let mut cloaked: u32 = 0;
        let hr = unsafe {
            DwmGetWindowAttribute(
                hwnd,
                DWMWA_CLOAKED as u32,
                (&raw mut cloaked).cast::<c_void>(),
                size_of::<u32>() as u32,
            )
        };
        hr == 0 && cloaked != 0
    }

    unsafe extern "system" fn enum_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
        // SAFETY: `lparam` is the `&mut EnumCtx` passed by `enumerate_tables`.
        let ctx = unsafe { &mut *(lparam as *mut EnumCtx) };
        if unsafe { IsWindowVisible(hwnd) } == 0 || is_cloaked(hwnd) {
            return 1;
        }
        let ex = unsafe { GetWindowLongPtrW(hwnd, GWL_EXSTYLE) } as u32;
        if ex & WS_EX_TRANSPARENT != 0 {
            return 1; // click-through decorations (game overlays, shell effects) never occlude
        }
        let mut title_buf = [0u16; 256];
        let tn = unsafe { GetWindowTextW(hwnd, title_buf.as_mut_ptr(), title_buf.len() as i32) };
        let title = if tn > 0 { wide_to_string(&title_buf) } else { String::new() };
        let mut pid = 0u32;
        unsafe { GetWindowThreadProcessId(hwnd, &mut pid) };
        if pid == ctx.own_pid && title.starts_with("HUD \u{b7} ") {
            return 1; // our own overlays
        }
        let mut table_name = None;
        if pid != ctx.own_pid {
            let mut class_buf = [0u16; 64];
            let n = unsafe { GetClassNameW(hwnd, class_buf.as_mut_ptr(), class_buf.len() as i32) };
            if n > 0 && wide_to_string(&class_buf) == "Chrome_WidgetWin_1" {
                table_name = super::winamax_table_name_from_title(&title).map(str::to_string);
            }
        }
        let minimized = unsafe { IsIconic(hwnd) } != 0;
        let r = window_rect_phys(hwnd);
        let rect = [r.left, r.top, (r.right - r.left).max(0), (r.bottom - r.top).max(0)];
        if !minimized && rect[2] > 0 && rect[3] > 0 || table_name.is_some() {
            ctx.wins.push(RawWin { hwnd, rect, table_name, minimized });
        }
        1
    }

    fn intersect(a: [i32; 4], b: [i32; 4]) -> Option<[i32; 4]> {
        let l = a[0].max(b[0]);
        let t = a[1].max(b[1]);
        let r = (a[0] + a[2]).min(b[0] + b[2]);
        let btm = (a[1] + a[3]).min(b[1] + b[3]);
        (r > l && btm > t).then_some([l, t, r - l, btm - t])
    }

    pub fn enumerate_tables() -> Vec<HudTableWindow> {
        let mut ctx = EnumCtx {
            wins: Vec::new(),
            own_pid: unsafe { GetCurrentProcessId() },
        };
        unsafe {
            EnumWindows(Some(enum_proc), (&raw mut ctx) as LPARAM);
        }
        // `EnumWindows` walks top-level windows from the top of the z-order down.
        let mut out = Vec::new();
        for (i, w) in ctx.wins.iter().enumerate() {
            let Some(name) = &w.table_name else {
                continue;
            };
            let rect = w.rect;
            let visible = !w.minimized && rect[2] > 50 && rect[3] > 50;
            let mut occluders = Vec::new();
            if visible {
                for above in &ctx.wins[..i] {
                    if above.minimized {
                        continue;
                    }
                    if let Some(x) = intersect(rect, above.rect) {
                        occluders.push(x);
                    }
                }
            }
            out.push(HudTableWindow {
                hwnd: w.hwnd as isize,
                table_name: name.clone(),
                x: rect[0],
                y: rect[1],
                w: rect[2],
                h: rect[3],
                visible,
                occluders,
            });
        }
        out.sort_by_key(|t| t.hwnd);
        out
    }

    pub fn is_window_alive(hwnd: isize) -> bool {
        unsafe { IsWindow(hwnd as HWND) != 0 }
    }

    /// Makes `overlay` a non-activating tool window owned by `table`, with an empty click region.
    pub fn configure_overlay(overlay: isize, table: isize) {
        let h = overlay as HWND;
        unsafe {
            let ex = GetWindowLongPtrW(h, GWL_EXSTYLE);
            let new_ex = (ex | (WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE) as isize) & !(WS_EX_APPWINDOW as isize);
            SetWindowLongPtrW(h, GWL_EXSTYLE, new_ex);
            SetWindowLongPtrW(h, GWLP_HWNDPARENT, table);
        }
        set_click_region(overlay, &[]);
    }

    thread_local! {
        /// overlay hwnd -> (panel rects in CSS px, occluders in screen px, table origin)
        static REGION_STATE: std::cell::RefCell<std::collections::HashMap<isize, RegionState>> =
            std::cell::RefCell::new(std::collections::HashMap::new());
    }

    #[derive(Default, Clone)]
    struct RegionState {
        panels: Vec<[f64; 5]>,
        occluders: Vec<[i32; 4]>,
        origin: (i32, i32),
    }

    /// Invisible frame insets `(left, top, right, bottom)` of the overlay: window rect minus
    /// client rect. Window regions are in window coordinates, while the WebView (and the table
    /// alignment) live in client coordinates.
    fn frame_insets(h: HWND) -> (i32, i32, i32, i32) {
        unsafe {
            let mut wr = RECT { left: 0, top: 0, right: 0, bottom: 0 };
            let mut cr = RECT { left: 0, top: 0, right: 0, bottom: 0 };
            if GetWindowRect(h, &mut wr) == 0 || GetClientRect(h, &mut cr) == 0 {
                return (0, 0, 0, 0);
            }
            let mut origin = POINT { x: 0, y: 0 };
            ClientToScreen(h, &mut origin);
            let l = (origin.x - wr.left).max(0);
            let t = (origin.y - wr.top).max(0);
            let r = (wr.right - (origin.x + cr.right)).max(0);
            let b = (wr.bottom - (origin.y + cr.bottom)).max(0);
            (l, t, r, b)
        }
    }

    fn apply_region(overlay: isize, st: &RegionState) {
        let h = overlay as HWND;
        let (fl, ft, _, _) = frame_insets(h);
        unsafe {
            let dpi = GetDpiForWindow(h);
            let scale = if dpi == 0 { 1.0 } else { f64::from(dpi) / 96.0 };
            let rgn = CreateRectRgn(0, 0, 0, 0);
            if rgn.is_null() {
                return;
            }
            for r in &st.panels {
                // Round inwards so no anti-aliased edge pixel (drawn over the WebView's own
                // background, not over the table) is shown, and clip the corners to the panel's
                // rounded shape.
                let l = fl + (r[0] * scale).ceil() as i32;
                let t = ft + (r[1] * scale).ceil() as i32;
                let rr = fl + ((r[0] + r[2]) * scale).floor() as i32;
                let b = ft + ((r[1] + r[3]) * scale).floor() as i32;
                if rr <= l || b <= t {
                    continue;
                }
                let corner = if r[4] >= 0.0 {
                    // Ellipse diameter = 2 * radius, capped by the panel's own size.
                    ((r[4] * 2.0 * scale).round() as i32).min(rr - l).min(b - t).max(0)
                } else {
                    ((b - t) * 4 / 5).max(2)
                };
                // CreateRoundRectRgn excludes the right/bottom edge, hence the +1.
                let part = CreateRoundRectRgn(l, t, rr + 1, b + 1, corner, corner);
                if !part.is_null() {
                    CombineRgn(rgn, rgn, part, RGN_OR);
                    DeleteObject(part);
                }
            }
            for o in &st.occluders {
                let l = fl + o[0] - st.origin.0;
                let t = ft + o[1] - st.origin.1;
                let part = CreateRectRgn(l, t, l + o[2], t + o[3]);
                if !part.is_null() {
                    CombineRgn(rgn, rgn, part, RGN_DIFF);
                    DeleteObject(part);
                }
            }
            // On success the system owns `rgn`; never delete it afterwards.
            if SetWindowRgn(h, rgn, 1) == 0 {
                DeleteObject(rgn);
            }
        }
    }

    /// Limits the overlay's visible + clickable area to `rects_css` (CSS px of the WebView),
    /// minus whatever currently covers the table.
    pub fn set_click_region(overlay: isize, rects_css: &[[f64; 5]]) {
        let st = REGION_STATE.with(|m| {
            let mut m = m.borrow_mut();
            let e = m.entry(overlay).or_default();
            e.panels = rects_css.to_vec();
            e.clone()
        });
        apply_region(overlay, &st);
    }

    pub fn forget_overlay(overlay: isize) {
        REGION_STATE.with(|m| {
            m.borrow_mut().remove(&overlay);
        });
    }

    /// Moves/resizes the overlay onto the table rectangle (physical px) as a TOPMOST, never
    /// activating window, and clips its panels by every window currently stacked above the table.
    ///
    /// Owning a window of the Winamax process, or inserting next to it in z-order, is silently
    /// refused on the user's PC (UIPI), so overlays are topmost and occlusion is handled by the
    /// window region instead.
    pub fn place_overlay(overlay: isize, t: &HudTableWindow) {
        let h = overlay as HWND;
        unsafe {
            if t.visible {
                // Size the window so that its CLIENT area (the WebView) covers the table exactly.
                let (fl, ft, fr, fb) = frame_insets(h);
                let (x, y, w, hh) = (t.x - fl, t.y - ft, t.w + fl + fr, t.h + ft + fb);
                let ok = SetWindowPos(
                    h,
                    HWND_TOPMOST,
                    x,
                    y,
                    w,
                    hh,
                    SWP_NOACTIVATE | SWP_NOOWNERZORDER,
                );
                if ok == 0 {
                    SetWindowPos(
                        h,
                        std::ptr::null_mut(),
                        x,
                        y,
                        w,
                        hh,
                        SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOOWNERZORDER,
                    );
                }
                let st = REGION_STATE.with(|m| {
                    let mut m = m.borrow_mut();
                    let e = m.entry(overlay).or_default();
                    e.occluders = t.occluders.clone();
                    e.origin = (t.x, t.y);
                    e.clone()
                });
                apply_region(overlay, &st);
                ShowWindow(h, SW_SHOWNOACTIVATE);
            } else {
                ShowWindow(h, SW_HIDE);
            }
        }
    }

    pub fn hide_overlay(overlay: isize) {
        unsafe {
            ShowWindow(overlay as HWND, SW_HIDE);
        }
    }
}

#[cfg(not(windows))]
mod imp {
    use super::HudTableWindow;
    pub fn enumerate_tables() -> Vec<HudTableWindow> {
        Vec::new()
    }
    pub fn is_window_alive(_hwnd: isize) -> bool {
        false
    }
    pub fn configure_overlay(_overlay: isize, _table: isize) {}
    pub fn set_click_region(_overlay: isize, _rects_css: &[[f64; 5]]) {}
    pub fn forget_overlay(_overlay: isize) {}
    pub fn place_overlay(_overlay: isize, _t: &HudTableWindow) {}
    pub fn hide_overlay(_overlay: isize) {}
}

pub use imp::*;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn titles() {
        assert_eq!(winamax_table_name_from_title("Winamax Holdem NL20 SH Real 04"), Some("Holdem NL20 SH Real 04"));
        assert_eq!(winamax_table_name_from_title("Winamax"), None);
        assert_eq!(winamax_table_name_from_title("Winamax "), None);
        assert_eq!(winamax_table_name_from_title("Hand2Note 5"), None);
    }

    #[test]
    fn region_messages() {
        let r = parse_region_message(r#"{"type":"hud_region","rects":[[10,20,30,40],[0,0,0,5],[1,2,3,4,6]]}"#).unwrap();
        assert_eq!(r, vec![[10.0, 20.0, 30.0, 40.0, -1.0], [1.0, 2.0, 3.0, 4.0, 6.0]]);
        assert_eq!(parse_region_message(r#"{"type":"hud_region","rects":[]}"#), Some(vec![]));
        assert!(parse_region_message(r#"{"type":"other"}"#).is_none());
        assert!(parse_region_message("not json").is_none());
    }

    #[test]
    fn overlay_attempts_are_spaced_and_limited() {
        use std::time::{Duration, Instant};
        let mut a = OverlayAttempts::default();
        let t0 = Instant::now();
        assert!(a.may_try(7, t0));
        let mut now = t0;
        for i in 1..=MAX_OVERLAY_ATTEMPTS {
            assert!(a.may_try(7, now), "attempt {i}");
            // Only the last failure is reported.
            assert_eq!(a.failed(7, now), i == MAX_OVERLAY_ATTEMPTS);
            // Right after a failure: not yet (the table may resync many times a second).
            assert!(!a.may_try(7, now + Duration::from_millis(200)));
            now += OVERLAY_RETRY_GAP;
        }
        // Out of attempts, however long we wait; other tables are not affected.
        assert!(!a.may_try(7, now + Duration::from_secs(3600)));
        assert!(a.may_try(8, now));
        // The table window was closed: a new one starts afresh.
        a.retain_tables(|h| h != 7);
        assert!(a.may_try(7, now));
        a.failed(7, now);
        a.succeeded(7);
        assert!(a.may_try(7, now));
    }

    #[test]
    fn region_messages_keep_many_rects() {
        let rects: Vec<String> = (0..45).map(|i| format!("[{i},{i},10,10,2]")).collect();
        let msg = format!(r#"{{"type":"hud_region","rects":[{}]}}"#, rects.join(","));
        let r = parse_region_message(&msg).unwrap();
        assert_eq!(r.len(), 45);
        assert_eq!(r[44], [44.0, 44.0, 10.0, 10.0, 2.0]);
        // Still bounded.
        let rects: Vec<String> = (0..MAX_REGION_RECTS + 10).map(|i| format!("[{i},0,1,1]")).collect();
        let msg = format!(r#"{{"type":"hud_region","rects":[{}]}}"#, rects.join(","));
        assert_eq!(parse_region_message(&msg).unwrap().len(), MAX_REGION_RECTS);
    }
}
