import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../api/client';
import type { PointerEvent as ReactPointerEvent } from 'react';
import type { HudConfig, HudDynPanel, HudDynResponse, HudSeat, HudTableResponse } from '../../api/client';
import { HudStatPanelBody, hudCardPlacement } from './HudStatPanel';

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
 * Default offset from the nickname centre to the panel centre: right under the stack, where
 * Winamax's own stat line sits when its built-in stats are enabled (users are expected to turn
 * those off). Measured on the user's 6-max client at 150% scaling.
 * Users can drag any panel; the dragged position is stored per table size and slot.
 */
const PANEL_OFFSET_HERO: Slot = { x: 0, y: 0.078 };
const PANEL_OFFSET_OTHER: Slot = { x: 0, y: 0.078 };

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

  // Dynamic HUD: follows the hand in progress (Winamax client log), so it polls faster.
  const dynEnabled = !!cfg?.dynamic_enabled && !!cfg?.dynamic_popup_id;
  useEffect(() => {
    if (!tableName || !dynEnabled) {
      setDyn(null);
      return undefined;
    }
    let alive = true;
    let timer: number | undefined;
    const tick = async () => {
      try {
        const res = await api.hudDynamic(tableName);
        if (alive) setDyn(res.active ? res : null);
      } catch {
        /* keep the last state */
      }
      if (alive) timer = window.setTimeout(tick, 700);
    };
    void tick();
    return () => {
      alive = false;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [tableName, dynEnabled]);

  /**
   * Sends the visible/clickable rectangles to the native side, which clips the window to them.
   * Any transparent pixel inside that region renders light (the window is not layered), so the
   * region must never be larger than what is painted: it grows only after the new content has
   * been presented (two frames later), and it shrinks before content is removed (see
   * `collapseHover`). `skipMore` leaves out the hover line.
   */
  const reportRegion = useCallback((skipMore = false) => {
    const root = rootRef.current;
    if (!root || !window.ipc) return;
    const rects: number[][] = [];
    root.querySelectorAll<HTMLElement>('[data-hud-hit]').forEach((el) => {
      if (skipMore && el.hasAttribute('data-hud-more')) return;
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        rects.push([r.left, r.top, r.width, r.height].map((v) => Math.round(v * 100) / 100));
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
    regionRaf.current = requestAnimationFrame(() => {
      regionRaf.current = requestAnimationFrame(() => {
        regionRaf.current = null;
        reportRegion();
      });
    });
  });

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
          if (seat.anonymous && !seat.stats) return null;
          if (!seat.is_hero && !fresh) return null;
          const idx = slotIndex(seat, data);
          if (!slots[idx]) return null;
          const pos = panelPos(idx, seat.is_hero);
          const st = seat.stats;
          const dynSeat = dyn?.seats.find((d) => d.name === seat.name);
          const below = pos.y <= 0.55;
          return (
            <div key={`${seat.seat_no}:${seat.name}`} style={{ display: 'contents' }}>
            {dynSeat && dynSeat.panels.length > 0 && hoverSeat !== seat.seat_no ? (
              <div
                className={`hud-dyn ${below ? 'is-below' : 'is-above'}`}
                data-hud-hit=""
                style={{ left: `${pos.x * 100}%`, top: `${pos.y * 100}%` }}
              >
                {dynSeat.panels.map((p, i) => (
                  <DynPanel key={`${p.page}:${i}`} panel={p} />
                ))}
              </div>
            ) : null}
            <div
              data-hud-hit=""
              className={`hud-panel${seat.is_hero ? ' is-hero' : ''}${seat.sitting_stats ? ' is-sitting' : ''}`}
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
                note={
                  seat.sitting_stats
                    ? 'инкогнито: только эта сессия'
                    : 'клик — попап · ПКМ — сброс места'
                }
              />
            </div>
            </div>
          );
        })}
    </div>
  );
}

/** One table of the dynamic HUD (cells already filtered to the current hand). */
export function DynPanel({ panel }: { panel: HudDynPanel }) {
  return (
    <div
      className="hud-dyn-panel"
      style={{
        gridTemplateColumns: `repeat(${panel.cols}, auto)`,
        background: panel.background ?? undefined,
      }}
      title={panel.page}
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
          title={c.opps !== undefined ? `${c.opps} opp.` : undefined}
        >
          {c.text}
        </span>
      ))}
    </div>
  );
}
