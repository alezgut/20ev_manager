import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../api/client';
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

/** Vertical offset from the nickname centre to the panel centre (Winamax's own stat line). */
const PANEL_DY = 0.068;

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

function vpipTone(v: number | null | undefined): string {
  if (v === null || v === undefined) return 'neutral';
  if (v < 18) return 'tight';
  if (v > 32) return 'loose';
  return 'balanced';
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
  const slots = data ? slotsFor(data.table_max) : [];

  return (
    <div
      ref={rootRef}
      className="hud-root"
      style={{ ['--hud-scale' as string]: String(scale), ['--hud-opacity' as string]: String(opacity) }}
    >
      {data?.found &&
        data.seats.map((seat) => {
          if (seat.anonymous) return null;
          const slot = slots[slotIndex(seat, data)];
          if (!slot) return null;
          const st = seat.stats;
          const expanded = hoverSeat === seat.seat_no && st !== null;
          return (
            <div
              key={`${seat.seat_no}:${seat.name}`}
              data-hud-hit=""
              className={`hud-panel tone-${vpipTone(st?.vpip)}${seat.is_hero ? ' is-hero' : ''}`}
              style={{ left: `${slot.x * 100}%`, top: `${(slot.y + PANEL_DY) * 100}%` }}
              title={seat.name}
              onMouseEnter={() => setHoverSeat(seat.seat_no)}
              onMouseLeave={() => setHoverSeat((s) => (s === seat.seat_no ? null : s))}
              onClick={() => void openPopup(seat)}
            >
              {st ? (
                <>
                  <span className="hud-main">
                    {fmtPct(st.vpip)}/{fmtPct(st.pfr)}/{fmtPct(st.three_bet)}
                  </span>
                  <span className="hud-hands">{fmtHands(st.hands)}</span>
                  {expanded && (
                    <span className="hud-extra">
                      WTSD {fmtPct(st.wtsd)} · WWSF {fmtPct(st.wwsf)} · W$SD {fmtPct(st.wsd)} ·{' '}
                      {st.bb_per_100 === null ? '--' : `${st.bb_per_100.toFixed(1)} bb/100`}
                    </span>
                  )}
                </>
              ) : (
                <span className="hud-main hud-empty">--</span>
              )}
            </div>
          );
        })}
    </div>
  );
}
