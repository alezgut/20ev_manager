import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../api/client';
import type { HTMLAttributes, MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from 'react';
import type { HudConfig, HudDynPanel, HudDynResponse, HudLineHint, HudSeat, HudTableResponse } from '../../api/client';
import { useI18n } from '../../i18n';
import { HudStatPanelBody, LineHintBody, hudCardPlacement } from './HudStatPanel';

/**
 * Transparent table overlay rendered inside a native, frameless, click-through window that the
 * desktop shell keeps glued to one Winamax table window. Only the panel rectangles reported via
 * `window.ipc.postMessage` receive mouse input; every other pixel passes clicks to the table.
 */

type Slot = { x: number; y: number };

/** Region rectangles of the elements inside `root` as they will be after a rescale. */
type RegionAdjust = { root: HTMLElement; ox: number; oy: number; ratio: number };

/**
 * Nickname centres on a Winamax 6-max table, as fractions of the table window, measured on the
 * user's client (frameless Electron window, hero always bottom-centre). Slot 0 = hero, then
 * clockwise.
 */
const SLOTS_6MAX: Slot[] = [
  { x: 0.495, y: 0.762 },
  { x: 0.155, y: 0.691 },
  { x: 0.16, y: 0.269 },
  { x: 0.495, y: 0.198 },
  { x: 0.836, y: 0.269 },
  { x: 0.836, y: 0.691 },
];

/**
 * Default offset from the nickname centre to the panel centre: right under the stack, where
 * Winamax's own stat line sits when its built-in stats are enabled (users are expected to turn
 * those off). Measured on the user's 6-max client at 150% scaling. The hero gets no panel on
 * live tables. Users can drag any panel; the dragged position is stored per table size and slot.
 */
const PANEL_OFFSET: Slot = { x: 0, y: 0.078 };

const POS_KEY_PREFIX = 'hud.panelPos.v1.';
const DYN_OFF_PREFIX = 'hud.dynOff.v1.';
/** Position of one dynamic table the user pulled out of its stack, per table size, slot and
 *  table key: offset of the table's top-centre from the capsule centre (window fractions). */
const DYN_BLK_PREFIX = 'hud.dynBlk.v1.';

/** Dynamic HUD zoom (live overlay and replayer): tables are drawn slightly enlarged by
 *  default (the old hover size, applied through the font size in hud.css so stacked tables
 *  still lay out without overlapping); a left click (or right click) toggles a larger size.
 *  No zoom on hover: resizing under the cursor left trails on the live (region-clipped)
 *  overlay. DYN_PIN_SCALE is the zoom of a clicked table relative to that default size. */
export const DYN_BASE_SCALE = 1.35;
export const DYN_PIN_SCALE = 1.8 / DYN_BASE_SCALE;
/** Time to wait after a click before it toggles the zoom, so a double click (reset) wins. */
export const DYN_CLICK_DELAY_MS = 260;

type Off = { dx: number; dy: number };

function readOff(k: string): Off | null {
  try {
    const raw = window.localStorage.getItem(k);
    if (!raw) return null;
    const v = JSON.parse(raw) as Partial<Off>;
    if (typeof v.dx === 'number' && typeof v.dy === 'number' && Number.isFinite(v.dx) && Number.isFinite(v.dy)) {
      return { dx: Math.max(-1, Math.min(1, v.dx)), dy: Math.max(-1, Math.min(1, v.dy)) };
    }
  } catch {
    /* ignore malformed entries */
  }
  return null;
}

function writeOff(k: string, off: Off | null) {
  try {
    if (off) window.localStorage.setItem(k, JSON.stringify(off));
    else window.localStorage.removeItem(k);
  } catch {
    /* storage full or disabled */
  }
}

/** Offset of the whole stack of a seat's dynamic tables (tables not pulled out). */
function loadDynOff(tableMax: number, slot: number): Off | null {
  return readOff(`${DYN_OFF_PREFIX}${tableMax}.${slot}`);
}

function saveDynOff(tableMax: number, slot: number, off: Off | null) {
  writeOff(`${DYN_OFF_PREFIX}${tableMax}.${slot}`, off);
}

function loadBlkOff(tableMax: number, slot: number, key: string): Off | null {
  return readOff(`${DYN_BLK_PREFIX}${tableMax}.${slot}.${key}`);
}

function saveBlkOff(tableMax: number, slot: number, key: string, off: Off | null) {
  writeOff(`${DYN_BLK_PREFIX}${tableMax}.${slot}.${key}`, off);
}

function dynScale(pinned: boolean): number {
  return pinned ? DYN_PIN_SCALE : 1;
}

function posKey(tableMax: number, slot: number): string {
  return `${POS_KEY_PREFIX}${tableMax}.${slot}`;
}

function loadSavedPos(tableMax: number, slot: number): Slot | null {
  try {
    const raw = window.localStorage.getItem(posKey(tableMax, slot));
    if (!raw) return null;
    const v = JSON.parse(raw) as Partial<Slot>;
    if (typeof v.x === 'number' && typeof v.y === 'number' && Number.isFinite(v.x) && Number.isFinite(v.y)) {
      return { x: clamp01(v.x), y: clamp01(v.y) };
    }
  } catch {
    /* ignore malformed entries */
  }
  return null;
}

function clamp01(v: number): number {
  return Math.min(0.98, Math.max(0.02, v));
}

/**
 * Seats are taken from the last hand written to the table's history file. Right after sitting
 * down (or when the hero waits to be dealt in) that hand can be old and show other people, so
 * opponents are shown only when the hand is recent: written after this overlay opened, or less
 * than FRESH_SECS old (app restarted mid-session), and never older than STALE_SECS.
 */
const FRESH_SECS = 120;
const STALE_SECS = 600;

/** Dynamic HUD: consecutive failed polls after which the last hand's tables are dropped. */
const DYN_MAX_FAILS = 3;
/** A poll that hangs longer than this is aborted and counts as a failure. Generous on purpose:
 *  the first poll for players not cached yet evaluates the whole HUD for every seat, and an
 *  aborted request drops that work on the server, so a short limit would never let it finish. */
const DYN_POLL_TIMEOUT_MS = 20_000;
const TABLE_POLL_TIMEOUT_MS = 20_000;

/** Generic clockwise ellipse layout (hero bottom-centre) for table sizes not measured yet. */
function ellipseSlots(n: number): Slot[] {
  const cx = 0.495;
  const cy = 0.48;
  const rx = 0.345;
  const ry = 0.285;
  const out: Slot[] = [];
  for (let i = 0; i < n; i += 1) {
    // angle 90deg = bottom; clockwise on screen means increasing angle in screen coordinates
    const a = Math.PI / 2 + (2 * Math.PI * i) / n;
    out.push({ x: cx + rx * Math.cos(a), y: cy + ry * Math.sin(a) });
  }
  return out;
}

function slotsFor(tableMax: number): Slot[] {
  if (tableMax === 6) return SLOTS_6MAX;
  return ellipseSlots(Math.max(2, Math.min(10, tableMax || 6)));
}

function slotIndex(seat: HudSeat, data: HudTableResponse): number {
  const n = Math.max(2, data.table_max || 6);
  // Winamax rotates the view so the hero always sits bottom-centre. Without a hero (observing)
  // the rotation is unknown: seat 1 is placed bottom-centre.
  const anchor = data.hero_seat ?? 1;
  return (((seat.seat_no - anchor) % n) + n) % n;
}

declare global {
  interface Window {
    ipc?: { postMessage: (msg: string) => void };
  }
}

export function HudOverlay() {
  const { tr } = useI18n();
  const tableName = useMemo(
    () => new URLSearchParams(window.location.search).get('table') ?? '',
    []
  );
  const [data, setData] = useState<HudTableResponse | null>(null);
  // When `data` arrived: its file_age_secs is counted from then, and keeps growing while the
  // polls fail (a failed poll re-renders through `pollFails`).
  const dataAt = useRef<number>(Date.now());
  const [, setPollFails] = useState(0);
  const [dyn, setDyn] = useState<HudDynResponse | null>(null);
  const [cfg, setCfg] = useState<HudConfig | null>(null);
  const [hoverSeat, setHoverSeat] = useState<number | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const lastRegion = useRef<string>('');
  const popupIdRef = useRef<number | null>(null);
  const mountedAt = useRef<number>(Date.now());
  const [posVersion, setPosVersion] = useState(0);
  const [drag, setDrag] = useState<{ slot: number; x: number; y: number } | null>(null);
  const dragRef = useRef<{
    slot: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    moved: boolean;
  } | null>(null);

  // Dynamic HUD: every table (block) moves on its own. A block id is `<slot>|<table key>`.
  // Blocks never dragged hang in a stack under / over the capsule; a dragged one is placed by
  // its saved offset (window fractions). Pinned blocks (session, left click) are zoomed.
  const dynClickTimer = useRef<number | undefined>(undefined);
  const [dynPinned, setDynPinned] = useState<Set<string>>(() => new Set());
  const [dynDrag, setDynDrag] = useState<{ id: string; dx: number; dy: number } | null>(null);
  const dynDragRef = useRef<{
    id: string;
    slot: number;
    key: string;
    x: number;
    y: number;
    dx0: number;
    dy0: number;
    moved: boolean;
  } | null>(null);
  const dynEls = useRef(new Map<string, HTMLDivElement>());
  /** Removes the window listeners of a dynamic-table drag in progress (also on unmount). */
  const dynDragCleanup = useRef<(() => void) | null>(null);
  useEffect(
    () => () => {
      dynDragCleanup.current?.();
      window.clearTimeout(dynClickTimer.current);
    },
    []
  );

  useEffect(() => {
    document.documentElement.style.background = 'transparent';
    document.body.style.background = 'transparent';
    document.body.style.overflow = 'hidden';
  }, []);

  useEffect(() => {
    let alive = true;
    const load = () =>
      api
        .hudConfig()
        .then((c) => {
          if (alive) setCfg(c);
        })
        .catch(() => undefined);
    void load();
    const id = window.setInterval(load, 4000);
    return () => {
      alive = false;
      window.clearInterval(id);
    };
  }, []);

  useEffect(() => {
    if (!tableName) return undefined;
    let alive = true;
    let timer: number | undefined;
    const ctrl = { current: null as AbortController | null };
    const tick = async () => {
      ctrl.current?.abort();
      const ac = new AbortController();
      ctrl.current = ac;
      const hang = window.setTimeout(() => ac.abort(), TABLE_POLL_TIMEOUT_MS);
      try {
        const res = await api.hudTable(tableName, ac.signal);
        if (alive) {
          dataAt.current = Date.now();
          setData(res);
          setPollFails(0);
        }
      } catch {
        /* keep the last good state (transient errors are expected while a DB opens), but
           re-render so its age keeps growing and stale seating is dropped in time */
        if (alive) setPollFails((n) => n + 1);
      } finally {
        window.clearTimeout(hang);
      }
      if (alive) timer = window.setTimeout(tick, 1500);
    };
    void tick();
    return () => {
      alive = false;
      if (timer !== undefined) window.clearTimeout(timer);
      ctrl.current?.abort();
    };
  }, [tableName]);

  // Dynamic HUD: follows the hand in progress (Winamax client log), so it polls faster.
  const dynEnabled = !!cfg?.dynamic_enabled && !!cfg?.dynamic_popup_id;
  useEffect(() => {
    if (!tableName || !dynEnabled) {
      setDyn(null);
      return undefined;
    }
    let alive = true;
    let timer: number | undefined;
    let fails = 0;
    let ac: AbortController | null = null;
    const tick = async () => {
      ac = new AbortController();
      const cur = ac;
      const hang = window.setTimeout(() => cur.abort(), DYN_POLL_TIMEOUT_MS);
      try {
        const res = await api.hudDynamic(tableName, cur.signal);
        fails = 0;
        if (alive) setDyn(res.active ? res : null);
      } catch {
        // A single failure keeps the last state; after a few in a row the tables of a hand
        // that may be long over are dropped.
        fails += 1;
        if (alive && fails >= DYN_MAX_FAILS) setDyn(null);
      } finally {
        window.clearTimeout(hang);
      }
      if (alive) timer = window.setTimeout(tick, 700);
    };
    void tick();
    return () => {
      alive = false;
      if (timer !== undefined) window.clearTimeout(timer);
      ac?.abort();
    };
  }, [tableName, dynEnabled]);

  /**
   * Sends the visible/clickable rectangles to the native side, which clips the window to them.
   * Any transparent pixel inside that region renders light (the window is not layered), so the
   * region must never be larger than what is painted: it grows only after the new content has
   * been presented (two frames later), and it shrinks before content is removed (see
   * `collapseHover`). `skipMore` leaves out the hover line.
   */
  const reportRegion = useCallback((skipMore = false, adjust?: RegionAdjust) => {
    const root = rootRef.current;
    if (!root || !window.ipc) return;
    const rects: number[][] = [];
    root.querySelectorAll<HTMLElement>('[data-hud-hit]').forEach((el) => {
      if (skipMore && el.hasAttribute('data-hud-more')) return;
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        // Corner radius as drawn (CSS transforms such as the hover zoom scale it too), so the
        // window region follows the panel's real shape instead of a pill shape.
        const css = getComputedStyle(el).borderTopLeftRadius;
        const raw = parseFloat(css) || 0;
        const k = el.offsetWidth > 0 ? r.width / el.offsetWidth : 1;
        let radius = css.trim().endsWith('%') ? (raw / 100) * Math.min(r.width, r.height) : raw * k;
        let box = [r.left, r.top, r.width, r.height];
        if (adjust && adjust.root.contains(el)) {
          // Rectangle the element will have once its block is rescaled by `ratio` around (ox, oy).
          const { ox, oy, ratio } = adjust;
          box = [ox + (r.left - ox) * ratio, oy + (r.top - oy) * ratio, r.width * ratio, r.height * ratio];
          radius *= ratio;
        }
        box.push(Math.min(radius, Math.min(box[2], box[3]) / 2));
        rects.push(box.map((v) => Math.round(v * 100) / 100));
      }
    });
    const msg = JSON.stringify({ type: 'hud_region', rects });
    if (msg !== lastRegion.current) {
      lastRegion.current = msg;
      window.ipc.postMessage(msg);
    }
  }, []);

  const regionRaf = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (regionRaf.current !== null) cancelAnimationFrame(regionRaf.current);
    // While a panel or a dynamic table is dragged the clip follows before this frame is painted
    // (the DOM is already laid out here); a frame later leaves the window's dark backing
    // visible behind the moving panel. One more pass next frame catches late layout.
    if (dynDragRef.current?.moved || dragRef.current?.moved) {
      reportRegion();
      regionRaf.current = requestAnimationFrame(() => {
        regionRaf.current = null;
        reportRegion();
      });
      return;
    }
    regionRaf.current = requestAnimationFrame(() => {
      regionRaf.current = requestAnimationFrame(() => {
        regionRaf.current = null;
        reportRegion();
      });
    });
  });

  useEffect(() => {
    // Content inside a card (e.g. the fish cheat sheet) changed size without re-rendering us.
    const onDirty = () => requestAnimationFrame(() => requestAnimationFrame(() => reportRegion()));
    window.addEventListener('hud-region-dirty', onDirty);
    return () => window.removeEventListener('hud-region-dirty', onDirty);
  }, [reportRegion]);

  const collapseTimer = useRef<number | undefined>(undefined);
  const expandHover = useCallback((seatNo: number) => {
    window.clearTimeout(collapseTimer.current);
    setHoverSeat(seatNo);
    // Re-entering before the collapse finished leaves state unchanged (no re-render): restore
    // the hover line's clip rectangle explicitly, after it has been painted.
    requestAnimationFrame(() => requestAnimationFrame(() => reportRegion()));
  }, [reportRegion]);
  const collapseHover = useCallback(
    (seatNo: number) => {
      window.clearTimeout(collapseTimer.current);
      // Clip the hover line away first, drop it from the DOM a few frames later.
      reportRegion(true);
      collapseTimer.current = window.setTimeout(
        () => setHoverSeat((h) => (h === seatNo ? null : h)),
        80
      );
    },
    [reportRegion]
  );

  /**
   * Changes a dynamic block's zoom. Growing: state first (the region follows after paint).
   * Shrinking: the clip region is narrowed to the smaller size first, the block shrinks a few
   * frames later, so no unpainted (light) pixel is ever inside the region.
   */
  const rescaleDyn = useCallback(
    (id: string, fromK: number, toK: number, apply: () => void) => {
      const el = dynEls.current.get(id);
      if (!el || toK >= fromK) {
        apply();
        return;
      }
      const r = el.getBoundingClientRect();
      const above = el.dataset.origin === 'bottom';
      reportRegion(false, {
        root: el,
        ox: r.left + r.width / 2,
        oy: above ? r.bottom : r.top,
        ratio: toK / fromK,
      });
      window.setTimeout(apply, 60);
    },
    [reportRegion]
  );

  useEffect(() => {
    const onResize = () => {
      lastRegion.current = '';
      reportRegion();
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [reportRegion]);

  // Other overlays (other tables) share localStorage: re-read positions when one changes.
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (
        e.key === null ||
        e.key.startsWith(POS_KEY_PREFIX) ||
        e.key.startsWith(DYN_OFF_PREFIX) ||
        e.key.startsWith(DYN_BLK_PREFIX)
      )
        setPosVersion((v) => v + 1);
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  const openPopup = useCallback(
    async (seat: HudSeat) => {
      if (seat.player_id === null) return;
      let popupId = cfg?.popup_id ?? popupIdRef.current;
      if (!popupId) {
        try {
          const list = await api.listPopups();
          popupId = list.popups[0]?.popup_id ?? null;
          popupIdRef.current = popupId;
        } catch {
          popupId = null;
        }
      }
      if (!popupId) return;
      await api
        .openPopupWindow({
          popup_id: popupId,
          subject_kind: 'player',
          player_id: seat.player_id,
          subject_label: seat.name,
          title: seat.name,
          db_path: cfg?.db_path ?? null,
          db_pinned: !!cfg?.db_path,
        })
        .catch(() => undefined);
    },
    [cfg]
  );

  const scale = cfg?.scale ?? 1;
  const tableMax = data ? Math.max(2, data.table_max || 6) : 6;
  const slots = data ? slotsFor(data.table_max) : [];

  const fresh = (() => {
    if (!data?.found) return false;
    const ageAtReply = data.file_age_secs;
    if (ageAtReply === null || ageAtReply === undefined) return false;
    // The reply's age plus the time since it arrived (grows while the polls fail).
    const writtenAt = dataAt.current - ageAtReply * 1000;
    const age = (Date.now() - writtenAt) / 1000;
    if (age > STALE_SECS) return false;
    if (age <= FRESH_SECS) return true;
    return writtenAt >= mountedAt.current - 5000;
  })();

  const panelPos = (slot: number): Slot => {
    void posVersion;
    if (drag && drag.slot === slot) return { x: drag.x, y: drag.y };
    const saved = loadSavedPos(tableMax, slot);
    if (saved) return saved;
    const base = slots[slot];
    return { x: clamp01(base.x + PANEL_OFFSET.x), y: clamp01(base.y + PANEL_OFFSET.y) };
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>, slot: number, pos: Slot) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = {
      slot,
      startX: e.clientX,
      startY: e.clientY,
      originX: pos.x,
      originY: pos.y,
      moved: false,
    };
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d) return;
    const dx = e.clientX - d.startX;
    const dy = e.clientY - d.startY;
    if (!d.moved && Math.hypot(dx, dy) < 4) return;
    d.moved = true;
    const w = Math.max(1, window.innerWidth);
    const h = Math.max(1, window.innerHeight);
    setDrag({ slot: d.slot, x: clamp01(d.originX + dx / w), y: clamp01(d.originY + dy / h) });
  };

  const onPointerUp = (e: ReactPointerEvent<HTMLDivElement>, seat: HudSeat) => {
    const d = dragRef.current;
    dragRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    if (!d) return;
    if (!d.moved) {
      void openPopup(seat);
      return;
    }
    const w = Math.max(1, window.innerWidth);
    const h = Math.max(1, window.innerHeight);
    const final = {
      x: clamp01(d.originX + (e.clientX - d.startX) / w),
      y: clamp01(d.originY + (e.clientY - d.startY) / h),
    };
    try {
      window.localStorage.setItem(posKey(tableMax, d.slot), JSON.stringify(final));
    } catch {
      /* storage full or disabled: the position just won't persist */
    }
    setDrag(null);
    setPosVersion((v) => v + 1);
  };

  const resetPos = (slot: number) => {
    try {
      window.localStorage.removeItem(posKey(tableMax, slot));
    } catch {
      /* ignore */
    }
    setPosVersion((v) => v + 1);
  };

  return (
    <div
      ref={rootRef}
      className="hud-root"
      style={{ ['--hud-scale' as string]: String(scale) }}
    >
      {data?.found &&
        data.seats.map((seat) => {
          // The hero's own stats are not shown on live tables (replayer only).
          if (seat.is_hero) return null;
          if (seat.anonymous && !seat.stats) return null;
          if (!fresh) return null;
          const idx = slotIndex(seat, data);
          if (!slots[idx]) return null;
          const pos = panelPos(idx);
          const st = seat.stats;
          const dynSeat = dyn?.seats.find((d) => d.name === seat.name);
          const below = pos.y <= 0.55;
          return (
            <div key={`${seat.seat_no}:${seat.name}`} style={{ display: 'contents' }}>
            {dynSeat && dynSeat.panels.length > 0 && hoverSeat !== seat.seat_no ? (() => {
              void posVersion;
              const stackOff = loadDynOff(tableMax, idx) ?? { dx: 0, dy: 0 };
              const free: { p: HudDynPanel; id: string; off: Off }[] = [];
              const stacked: { p: HudDynPanel; id: string }[] = [];
              for (const p of dynSeat.panels) {
                const id = `${idx}|${p.key}`;
                const off = dynDrag && dynDrag.id === id ? dynDrag : loadBlkOff(tableMax, idx, p.key);
                if (off) free.push({ p, id, off });
                else stacked.push({ p, id });
              }
              const blockProps = (p: HudDynPanel, id: string, origin: 'top' | 'bottom') => {
                const pinned = dynPinned.has(id);
                const k = dynScale(pinned);
                const dragging = !!dynDrag && dynDrag.id === id;
                const togglePin = () =>
                  rescaleDyn(id, k, dynScale(!pinned), () =>
                    setDynPinned((prev) => {
                      const next = new Set(prev);
                      if (next.has(id)) next.delete(id);
                      else next.add(id);
                      return next;
                    })
                  );
                return {
                  k,
                  className: `${pinned ? 'is-pinned' : ''}${dragging ? ' is-drag' : ''}`,
                  elRef: (el: HTMLDivElement | null) => {
                    if (el) dynEls.current.set(id, el);
                    else dynEls.current.delete(id);
                  },
                  'data-origin': origin,
                  title: `${p.page} · ${tr(
                    'клик — увеличить / уменьшить · ЛКМ — тащить · двойной клик — вернуть на место',
                    'click — zoom in / out · left-drag — move · double click — put back'
                  )}`,
                  onContextMenu: (e: ReactMouseEvent) => {
                    e.preventDefault();
                    togglePin();
                  },
                  onDoubleClick: () => {
                    window.clearTimeout(dynClickTimer.current);
                    dynClickTimer.current = undefined;
                    // A pulled-out table goes back to the stack; in the stack, the stack's own
                    // (older) offset is cleared.
                    if (loadBlkOff(tableMax, idx, p.key)) saveBlkOff(tableMax, idx, p.key, null);
                    else saveDynOff(tableMax, idx, null);
                    setDynPinned((prev) => {
                      const next = new Set(prev);
                      next.delete(id);
                      return next;
                    });
                    setPosVersion((v) => v + 1);
                  },
                  onPointerDown: (e: ReactPointerEvent<HTMLDivElement>) => {
                    if (e.button !== 0) return;
                    // Start from where the table is drawn now: its unzoomed top-centre relative
                    // to the capsule centre.
                    const r = e.currentTarget.getBoundingClientRect();
                    const w = Math.max(1, window.innerWidth);
                    const h = Math.max(1, window.innerHeight);
                    const top = origin === 'bottom' ? r.bottom - r.height / k : r.top;
                    const d = {
                      id,
                      slot: idx,
                      key: p.key,
                      x: e.clientX,
                      y: e.clientY,
                      dx0: (r.left + r.width / 2) / w - pos.x,
                      dy0: top / h - pos.y,
                      moved: false,
                    };
                    dynDragRef.current = d;
                    // The table is re-created when it leaves the stack, which would drop a
                    // capture held by it: the page root holds the capture for the whole drag.
                    const cap = document.documentElement;
                    const pid = e.pointerId;
                    // Captured only once the table really moves: a capture from the press on
                    // would send the clicks (double-click reset) to the page root.
                    const grab = () => {
                      try {
                        cap.setPointerCapture(pid);
                      } catch {
                        /* pointer already gone */
                      }
                    };
                    const move = (ev: PointerEvent) => {
                      if (ev.pointerId !== pid) return;
                      const mx = ev.clientX - d.x;
                      const my = ev.clientY - d.y;
                      if (!d.moved && Math.hypot(mx, my) < 4) return;
                      if (!d.moved) {
                        d.moved = true;
                        grab();
                      }
                      setDynDrag({ id, dx: d.dx0 + mx / w, dy: d.dy0 + my / h });
                    };
                    const detach = () => {
                      window.removeEventListener('pointermove', move);
                      window.removeEventListener('pointerup', finish);
                      window.removeEventListener('pointercancel', finish);
                      try {
                        if (cap.hasPointerCapture(pid)) cap.releasePointerCapture(pid);
                      } catch {
                        /* already released */
                      }
                      if (dynDragCleanup.current === detach) dynDragCleanup.current = null;
                    };
                    const finish = (ev: PointerEvent) => {
                      if (ev.pointerId !== pid) return;
                      detach();
                      dynDragRef.current = null;
                      if (ev.type === 'pointerup' && !d.moved) {
                        // A click without moving toggles the zoom, unless it becomes a double
                        // click (reset), which cancels the pending toggle.
                        window.clearTimeout(dynClickTimer.current);
                        dynClickTimer.current =
                          ev.detail >= 2
                            ? undefined
                            : window.setTimeout(() => {
                                dynClickTimer.current = undefined;
                                togglePin();
                              }, DYN_CLICK_DELAY_MS);
                      }
                      if (ev.type === 'pointerup' && d.moved) {
                        saveBlkOff(tableMax, d.slot, d.key, {
                          dx: d.dx0 + (ev.clientX - d.x) / w,
                          dy: d.dy0 + (ev.clientY - d.y) / h,
                        });
                        setPosVersion((v) => v + 1);
                      }
                      setDynDrag(null);
                    };
                    dynDragCleanup.current?.();
                    dynDragCleanup.current = detach;
                    window.addEventListener('pointermove', move);
                    window.addEventListener('pointerup', finish);
                    window.addEventListener('pointercancel', finish);
                  },
                };
              };
              return (
                <>
                  {stacked.length > 0 ? (
                    <div
                      className={`hud-dyn ${below ? 'is-below' : 'is-above'}`}
                      style={{
                        left: `${(pos.x + stackOff.dx) * 100}%`,
                        top: `${(pos.y + stackOff.dy) * 100}%`,
                        transform: below ? 'translate(-50%, 1.15em)' : 'translate(-50%, calc(-100% - 1.15em))',
                      }}
                    >
                      {stacked.map(({ p, id }) => {
                        const origin = below ? 'top' : 'bottom';
                        const { k, className, ...rest } = blockProps(p, id, origin);
                        return (
                          <DynPanel
                            key={id}
                            panel={p}
                            hit
                            className={className}
                            style={{
                              transform: `scale(${k})`,
                              transformOrigin: below ? 'center top' : 'center bottom',
                            }}
                            {...rest}
                          />
                        );
                      })}
                    </div>
                  ) : null}
                  {free.map(({ p, id, off }) => {
                    const { k, className, ...rest } = blockProps(p, id, 'top');
                    return (
                      <DynPanel
                        key={id}
                        panel={p}
                        hit
                        className={`hud-dyn-free ${className}`}
                        style={{
                          left: `${(pos.x + off.dx) * 100}%`,
                          top: `${(pos.y + off.dy) * 100}%`,
                          transform: `translate(-50%, 0) scale(${k})`,
                          transformOrigin: 'center top',
                        }}
                        {...rest}
                      />
                    );
                  })}
                </>
              );
            })() : null}
            {dyn?.line && dyn.line.name === seat.name && hoverSeat !== seat.seat_no ? (
              <LineBadge line={dyn.line} pos={pos} above={below} />
            ) : null}
            <div
              data-hud-hit=""
              className="hud-panel"
              style={{ left: `${pos.x * 100}%`, top: `${pos.y * 100}%` }}
              onMouseEnter={() => expandHover(seat.seat_no)}
              onMouseLeave={() => collapseHover(seat.seat_no)}
              onPointerDown={(e) => onPointerDown(e, idx, pos)}
              onPointerMove={onPointerMove}
              onPointerUp={(e) => onPointerUp(e, seat)}
              onPointerCancel={() => {
                dragRef.current = null;
                setDrag(null);
              }}
              onContextMenu={(e) => {
                e.preventDefault();
                resetPos(idx);
              }}
            >
              <HudStatPanelBody
                stats={st}
                expanded={hoverSeat === seat.seat_no && !drag}
                playerId={seat.player_id}
                placement={hudCardPlacement(pos.x, pos.y)}
                name={seat.sitting_stats ? null : seat.name}
                note={
                  seat.sitting_stats
                    ? seat.player_id !== null
                      ? // `Incognito N-XXXX`: this sitting's hands are in the database, the popup works
                        tr('инкогнито: только эта сессия · клик — попап', 'incognito: this session only · click — popup')
                      : tr('инкогнито: только эта сессия', 'incognito: this session only')
                    : tr('клик — попап · ПКМ — сброс места', 'click — popup · RMB — reset spot')
                }
              />
            </div>
            </div>
          );
        })}
    </div>
  );
}

/** Pasha's exploit line against this fish, placed next to his HUD panel. */
function LineBadge({ line, pos, above }: { line: HudLineHint; pos: { x: number; y: number }; above: boolean }) {
  return (
    <div
      data-hud-hit=""
      className="hud-line"
      style={{
        left: `${pos.x * 100}%`,
        top: `${pos.y * 100}%`,
        transform: above ? 'translate(-50%, calc(-100% - 1.15em))' : 'translate(-50%, 1.15em)',
      }}
    >
      <LineHintBody line={line} />
    </div>
  );
}

/** One table of the dynamic HUD (cells already filtered to the current hand). */
export function DynPanel({
  panel,
  hit = false,
  className,
  style,
  elRef,
  ...rest
}: {
  panel: HudDynPanel;
  hit?: boolean;
  elRef?: (el: HTMLDivElement | null) => void;
} & HTMLAttributes<HTMLDivElement>) {
  const { tr } = useI18n();
  return (
    <div
      ref={elRef}
      data-hud-hit={hit ? '' : undefined}
      className={`hud-dyn-panel${className ? ` ${className}` : ''}`}
      title={panel.page}
      {...rest}
      style={{
        gridTemplateColumns: `repeat(${panel.cols}, auto)`,
        background: panel.background ?? undefined,
        ...style,
      }}
    >
      {panel.cells.map((c, i) => (
        <span
          key={i}
          className={`hud-dyn-cell${c.opps !== undefined ? ' is-stat' : ''}`}
          style={{
            gridRow: c.row + 1,
            gridColumn: `${c.col + 1} / span ${c.col_span}`,
            color: c.fg ?? undefined,
            background: c.bg ?? undefined,
            fontWeight: c.bold ? 700 : 500,
            fontSize: c.font_size ? `${Math.max(0.7, Math.min(1.4, c.font_size / 12))}em` : undefined,
          }}
          title={c.opps !== undefined ? `${c.opps} ${tr('возм.', 'opp.')}` : undefined}
        >
          {c.text}
        </span>
      ))}
    </div>
  );
}
