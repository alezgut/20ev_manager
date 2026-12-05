//! Live table HUD: finds running poker table windows and keeps one frameless, transparent
//! overlay window glued to each of them.
//!
//! Winamax (Electron) table windows: class `Chrome_WidgetWin_1`, title `Winamax <table name>`,
//! frameless (client = window). The lobby is titled just `Winamax`.
//!
//! The overlay is an *owned* window of its table (`GWLP_HWNDPARENT`), so Windows keeps it right
//! above that table in z-order, hides it when the table is minimized, and never lets it float
//! above unrelated windows. It never activates (`WS_EX_NOACTIVATE`), stays out of the taskbar and
//! Alt-Tab (`WS_EX_TOOLWINDOW`), and its window region is limited to the HUD panel rectangles so
//! every other pixel passes mouse input straight to the table underneath.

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
    /// Z-order rank among visible top-level windows of other processes (0 = topmost). A change
    /// means the table was raised/lowered and its overlay must be re-stacked right above it.
    pub z: u32,
}

/// Extracts the table name from a Winamax table window title, or `None` for non-table windows.
pub fn winamax_table_name_from_title(title: &str) -> Option<&str> {
    let name = title.strip_prefix("Winamax ")?.trim();
    if name.is_empty() {
        return None;
    }
    Some(name)
}

/// Parses `{"type":"hud_region","rects":[[x,y,w,h],...]}` posted by the overlay page (CSS px).
pub fn parse_region_message(msg: &str) -> Option<Vec<[f64; 4]>> {
    let v: serde_json::Value = serde_json::from_str(msg).ok()?;
    if v.get("type")?.as_str()? != "hud_region" {
        return None;
    }
    let mut out = Vec::new();
    for r in v.get("rects")?.as_array()?.iter().take(32) {
        let a = r.as_array()?;
        if a.len() != 4 {
            return None;
        }
        let mut q = [0f64; 4];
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
    use windows_sys::Win32::Foundation::{HWND, LPARAM, RECT};
    use windows_sys::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_EXTENDED_FRAME_BOUNDS};
    use windows_sys::Win32::Graphics::Gdi::{
        CombineRgn, CreateRectRgn, DeleteObject, SetWindowRgn, RGN_OR,
    };
    use windows_sys::Win32::System::Threading::GetCurrentProcessId;
    use windows_sys::Win32::UI::HiDpi::GetDpiForWindow;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetClassNameW, GetWindow, GetWindowLongPtrW, GetWindowThreadProcessId,
        GW_HWNDPREV, HWND_TOP, GetWindowRect, GetWindowTextW, IsIconic,
        IsWindow, IsWindowVisible, SetWindowLongPtrW, SetWindowPos, ShowWindow, GWLP_HWNDPARENT,
        GWL_EXSTYLE, SWP_NOACTIVATE, SWP_NOOWNERZORDER, SWP_NOZORDER, SW_HIDE, SW_SHOWNOACTIVATE,
        WS_EX_APPWINDOW, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
    };

    fn wide_to_string(buf: &[u16]) -> String {
        let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        String::from_utf16_lossy(&buf[..end])
    }

    struct EnumCtx {
        out: Vec<HudTableWindow>,
        z: u32,
        own_pid: u32,
    }

    unsafe extern "system" fn enum_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
        // SAFETY: `lparam` is the `&mut EnumCtx` passed by `enumerate_tables`.
        let ctx = unsafe { &mut *(lparam as *mut EnumCtx) };
        if unsafe { IsWindowVisible(hwnd) } == 0 {
            return 1;
        }
        let mut pid = 0u32;
        unsafe { GetWindowThreadProcessId(hwnd, &mut pid) };
        if pid == ctx.own_pid {
            // our own overlays/popups never count in the z-rank of tables
            return 1;
        }
        let z = ctx.z;
        ctx.z += 1;
        let out = &mut ctx.out;
        let mut class_buf = [0u16; 64];
        let n = unsafe { GetClassNameW(hwnd, class_buf.as_mut_ptr(), class_buf.len() as i32) };
        if n <= 0 || wide_to_string(&class_buf) != "Chrome_WidgetWin_1" {
            return 1;
        }
        let mut title_buf = [0u16; 256];
        let tn = unsafe { GetWindowTextW(hwnd, title_buf.as_mut_ptr(), title_buf.len() as i32) };
        if tn <= 0 {
            return 1;
        }
        let title = wide_to_string(&title_buf);
        let Some(table) = super::winamax_table_name_from_title(&title) else {
            return 1;
        };
        let minimized = unsafe { IsIconic(hwnd) } != 0;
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
        out.push(HudTableWindow {
            hwnd: hwnd as isize,
            table_name: table.to_string(),
            x: r.left,
            y: r.top,
            w: (r.right - r.left).max(0),
            h: (r.bottom - r.top).max(0),
            visible: !minimized && r.right - r.left > 50 && r.bottom - r.top > 50,
            z,
        });
        1
    }

    pub fn enumerate_tables() -> Vec<HudTableWindow> {
        let mut ctx = EnumCtx {
            out: Vec::new(),
            z: 0,
            own_pid: unsafe { GetCurrentProcessId() },
        };
        unsafe {
            EnumWindows(Some(enum_proc), (&raw mut ctx) as LPARAM);
        }
        let mut out = ctx.out;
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

    /// Limits the overlay's visible + clickable area to `rects_css` (CSS px of the WebView).
    pub fn set_click_region(overlay: isize, rects_css: &[[f64; 4]]) {
        let h = overlay as HWND;
        unsafe {
            let dpi = GetDpiForWindow(h);
            let scale = if dpi == 0 { 1.0 } else { f64::from(dpi) / 96.0 };
            let rgn = CreateRectRgn(0, 0, 0, 0);
            if rgn.is_null() {
                return;
            }
            for r in rects_css {
                let l = (r[0] * scale).floor() as i32 - 1;
                let t = (r[1] * scale).floor() as i32 - 1;
                let rr = ((r[0] + r[2]) * scale).ceil() as i32 + 1;
                let b = ((r[1] + r[3]) * scale).ceil() as i32 + 1;
                let part = CreateRectRgn(l, t, rr, b);
                if !part.is_null() {
                    CombineRgn(rgn, rgn, part, RGN_OR);
                    DeleteObject(part);
                }
            }
            // On success the system owns `rgn`; never delete it afterwards.
            if SetWindowRgn(h, rgn, 1) == 0 {
                DeleteObject(rgn);
            }
        }
    }

    /// Moves/resizes the overlay onto the table rectangle (physical px) and stacks it directly
    /// above the table, without activating it.
    ///
    /// Owning a window of another process can silently fail (UIPI / protected Electron process),
    /// so z-order is maintained explicitly: the overlay is inserted right below the window that is
    /// currently directly above the table, i.e. between that window and the table.
    pub fn place_overlay(overlay: isize, t: &HudTableWindow) {
        let h = overlay as HWND;
        unsafe {
            if t.visible {
                let table = t.hwnd as HWND;
                let prev = GetWindow(table, GW_HWNDPREV);
                let insert_after: HWND = if prev.is_null() { HWND_TOP } else { prev };
                let mut flags = SWP_NOACTIVATE | SWP_NOOWNERZORDER;
                if prev == h {
                    flags |= SWP_NOZORDER; // already right above the table
                }
                SetWindowPos(h, insert_after, t.x, t.y, t.w, t.h, flags);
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
    pub fn set_click_region(_overlay: isize, _rects_css: &[[f64; 4]]) {}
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
        let r = parse_region_message(r#"{"type":"hud_region","rects":[[10,20,30,40],[0,0,0,5]]}"#).unwrap();
        assert_eq!(r, vec![[10.0, 20.0, 30.0, 40.0]]);
        assert_eq!(parse_region_message(r#"{"type":"hud_region","rects":[]}"#), Some(vec![]));
        assert!(parse_region_message(r#"{"type":"other"}"#).is_none());
        assert!(parse_region_message("not json").is_none());
    }
}
