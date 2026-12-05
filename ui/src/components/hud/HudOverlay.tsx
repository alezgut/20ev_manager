import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../api/client';
import type { PointerEvent as ReactPointerEvent } from 'react';
import type { HudConfig, HudSeat, HudTableResponse } from '../../api/client';

/**
 * Transparent table overlay rendered inside a native, frameless, click-through window that the
 * desktop shell keeps glued to one Winamax table window. Only the panel rectangles reported via
 * `window.ipc.postMessage` receive mouse input; every other pixel passes clicks to the table.
 */

type Slot = { x: number; y: number };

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
 * Default offset from the nickname centre to the panel centre. Winamax draws the stack right
 * under the nickname and its own stat line under that, so opponents' panels go below both; the
 * hero's panel sits to the right of the nameplate (below it are the hero's cards/action buttons).
 * Users can drag any panel; the dragged position is stored per table size and slot.
 */
const PANEL_OFFSET_HERO: Slot = { x: 0.17, y: 0.035 };
const PANEL_OFFSET_OTHER: Slot = { x: 0, y: 0.11 };

const POS_KEY_PREFIX = 'hud.panelPos.v1.';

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

function fmtPct(v: number | null | undefined): string {
  return v === null || v === undefined || !Number.isFinite(v) ? '--' : String(Math.round(v));
}

function fmtHands(n: number): string {
  if (n >= 100_000) return `${Math.round(n / 1000)}K`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}K`;
  return String(n);
}

/**
 * Colour bands per stat (blue = low, green = normal, yellow = high, red = very high), in the
 * spirit of common cash HUD colour schemes. Thresholds are a starting point for 6-max NL, not
 * taken from any specific HUD.
 */
const BANDS: Record<string, [number, number, number]> = {
  vpip: [16, 26, 36],
  pfr: [12, 20, 28],
  three_bet: [4, 8, 12],
  wtsd: [22, 28, 34],
  wwsf: [40, 46, 52],
  wsd: [45, 51, 57],
};

function tone(stat: string, v: number | null | undefined): string {
  const b = BANDS[stat];
  if (!b || v === null || v === undefined || !Number.isFinite(v)) return 't-na';
  if (v < b[0]) return 't-low';
  if (v < b[1]) return 't-mid';
  if (v < b[2]) return 't-high';
  return 't-max';
}

function bbTone(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return 't-na';
  return v >= 0 ? 't-pos' : 't-neg';
}

declare global {
  interface Window {
    ipc?: { postMessage: (msg: string) => void };
  }
}

export function HudOverlay() {
  const tableName = useMemo(
    () => new URLSearchParams(window.location.search).get('table') ?? '',
    []
  );
  const [data, setData] = useState<HudTableResponse | null>(null);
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
      try {
        const res = await api.hudTable(tableName, ac.signal);
        if (alive) setData(res);
      } catch {
        /* keep the last good state; transient errors are expected while a DB opens */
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

  const reportRegion = useCallback(() => {
    const root = rootRef.current;
    if (!root || !window.ipc) return;
    const rects: number[][] = [];
    root.querySelectorAll<HTMLElement>('[data-hud-hit]').forEach((el) => {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        rects.push([Math.floor(r.left), Math.floor(r.top), Math.ceil(r.width), Math.ceil(r.height)]);
      }
    });
    const msg = JSON.stringify({ type: 'hud_region', rects });
    if (msg !== lastRegion.current) {
      lastRegion.current = msg;
      window.ipc.postMessage(msg);
    }
  }, []);

  useLayoutEffect(() => {
    reportRegion();
  });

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
      if (e.key === null || e.key.startsWith(POS_KEY_PREFIX)) setPosVersion((v) => v + 1);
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
        })
        .catch(() => undefined);
    },
    [cfg]
  );

  const scale = cfg?.scale ?? 1;
  const opacity = cfg?.opacity ?? 0.92;
  const tableMax = data ? Math.max(2, data.table_max || 6) : 6;
  const slots = data ? slotsFor(data.table_max) : [];

  const fresh = (() => {
    if (!data?.found) return false;
    const age = data.file_age_secs;
    if (age === null || age === undefined) return false;
    if (age > STALE_SECS) return false;
    if (age <= FRESH_SECS) return true;
    const writtenAt = Date.now() - age * 1000;
    return writtenAt >= mountedAt.current - 5000;
  })();

  const panelPos = (slot: number, isHero: boolean): Slot => {
    void posVersion;
    if (drag && drag.slot === slot) return { x: drag.x, y: drag.y };
    const saved = loadSavedPos(tableMax, slot);
    if (saved) return saved;
    const base = slots[slot];
    const off = isHero ? PANEL_OFFSET_HERO : PANEL_OFFSET_OTHER;
    return { x: clamp01(base.x + off.x), y: clamp01(base.y + off.y) };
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
      style={{ ['--hud-scale' as string]: String(scale), ['--hud-opacity' as string]: String(opacity) }}
    >
      {data?.found &&
        data.seats.map((seat) => {
          if (seat.anonymous) return null;
          if (!seat.is_hero && !fresh) return null;
          const idx = slotIndex(seat, data);
          if (!slots[idx]) return null;
          const pos = panelPos(idx, seat.is_hero);
          const st = seat.stats;
          return (
            <div
              key={`${seat.seat_no}:${seat.name}`}
              data-hud-hit=""
              className={`hud-panel${seat.is_hero ? ' is-hero' : ''}`}
              style={{ left: `${pos.x * 100}%`, top: `${pos.y * 100}%` }}
              title={`${seat.name}\nVPIP / PFR / 3Bet / hands\nWTSD / WWSF / W$SD / bb100\nClick: popup · drag: move · right-click: reset position`}
              onMouseEnter={() => setHoverSeat(seat.seat_no)}
              onMouseLeave={() => setHoverSeat((h) => (h === seat.seat_no ? null : h))}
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
              {st ? (
                <>
                  <span className="hud-row">
                    <span className={tone('vpip', st.vpip)}>{fmtPct(st.vpip)}</span>
                    <span className="hud-sep">/</span>
                    <span className={tone('pfr', st.pfr)}>{fmtPct(st.pfr)}</span>
                    <span className="hud-sep">/</span>
                    <span className={tone('three_bet', st.three_bet)}>{fmtPct(st.three_bet)}</span>
                    <span className="hud-n">{fmtHands(st.hands)}</span>
                  </span>
                  {hoverSeat === seat.seat_no && (
                    <span className="hud-row hud-row2">
                      <span className={tone('wtsd', st.wtsd)}>{fmtPct(st.wtsd)}</span>
                      <span className="hud-sep">/</span>
                      <span className={tone('wwsf', st.wwsf)}>{fmtPct(st.wwsf)}</span>
                      <span className="hud-sep">/</span>
                      <span className={tone('wsd', st.wsd)}>{fmtPct(st.wsd)}</span>
                      <span className={`hud-n ${bbTone(st.bb_per_100)}`}>
                        {st.bb_per_100 === null || !Number.isFinite(st.bb_per_100)
                          ? '--'
                          : `${st.bb_per_100.toFixed(1)}bb`}
                      </span>
                    </span>
                  )}
                </>
              ) : (
                <span className="hud-row">
                  <span className="t-na">-</span>
                  <span className="hud-sep">/</span>
                  <span className="t-na">-</span>
                  <span className="hud-sep">/</span>
                  <span className="t-na">-</span>
                  <span className="hud-n">0</span>
                </span>
              )}
            </div>
          );
        })}
    </div>
  );
}
