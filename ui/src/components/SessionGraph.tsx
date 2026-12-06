import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { SessionHandDto } from '../api/types';
import { useI18n } from '../i18n';
import { useTheme } from '../theme';
import { fmtInt, fmtSigned } from '../utils/format';
import { GRAPH_PALETTE } from './PlayerGraphModal';

export type GraphUnit = 'bb' | 'cash';
type SeriesKey = 'net' | 'ev' | 'sd' | 'nsd';

interface Pt {
  i: number; // hand number in the session, 0 = start
  ts: number;
  net: number;
  ev: number;
  sd: number;
  nsd: number;
  marked: boolean;
}

interface SessionGraphProps {
  hands: SessionHandDto[];
  unit: GraphUnit;
  sym: string;
  /** Click on the graph opens the hand under the crosshair. */
  onOpenHand?: (handUid: number) => void;
}

function hm(ts: number): string {
  const d = new Date(ts * 1000);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** Cumulative curves of one session in the look of the main results graph (PlayerGraphModal). */
export const SessionGraph: React.FC<SessionGraphProps> = ({ hands, unit, sym, onOpenHand }) => {
  const { tr } = useI18n();
  const { theme } = useTheme();
  const C = GRAPH_PALETTE[theme];
  const [show, setShow] = useState<Record<SeriesKey, boolean>>({ net: true, ev: true, sd: false, nsd: false });
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const [W, setW] = useState(900);
  const H = 300;

  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const update = () => setW(Math.max(320, Math.round(el.clientWidth - 16)));
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const pts = useMemo<Pt[]>(() => {
    const out: Pt[] = [{ i: 0, ts: hands[0]?.timestamp_utc ?? 0, net: 0, ev: 0, sd: 0, nsd: 0, marked: false }];
    let net = 0;
    let ev = 0;
    let sd = 0;
    let nsd = 0;
    hands.forEach((h, k) => {
      const n = unit === 'bb' ? h.net_bb : h.net_cash;
      net += n;
      ev += unit === 'bb' ? h.ev_bb : h.ev_cash;
      if (h.went_to_sd) sd += n;
      else nsd += n;
      out.push({ i: k + 1, ts: h.timestamp_utc, net, ev, sd, nsd, marked: h.marks.length > 0 });
    });
    return out;
  }, [hands, unit]);

  const PAD_L = 64;
  const PAD_R = 24;
  const PAD_T = 16;
  const PAD_B = 30;
  const plotW = Math.max(200, W - PAD_L - PAD_R);
  const plotH = H - PAD_T - PAD_B;

  const chart = useMemo(() => {
    const maxHand = Math.max(1, pts.length - 1);
    let yMin = 0;
    let yMax = 0;
    for (const p of pts) {
      for (const k of ['net', 'ev', 'sd', 'nsd'] as SeriesKey[]) {
        if (!show[k]) continue;
        if (p[k] < yMin) yMin = p[k];
        if (p[k] > yMax) yMax = p[k];
      }
    }
    const rawSpan = Math.max(unit === 'bb' ? 10 : 1, yMax - yMin);
    const rawStep = rawSpan / 5;
    const pow10 = Math.pow(10, Math.floor(Math.log10(rawStep)));
    const norm = rawStep / pow10;
    const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10) * pow10;
    const lo = Math.floor((yMin - rawSpan * 0.04) / step) * step;
    const hi = Math.ceil((yMax + rawSpan * 0.04) / step) * step;
    const xOf = (i: number) => PAD_L + (i / maxHand) * plotW;
    const yOf = (v: number) => PAD_T + ((hi - v) / Math.max(1e-6, hi - lo)) * plotH;
    const path = (k: SeriesKey) => pts.map((p, idx) => `${idx ? 'L' : 'M'}${xOf(p.i).toFixed(1)},${yOf(p[k]).toFixed(1)}`).join(' ');
    const yTicks: number[] = [];
    for (let v = lo; v <= hi + step * 0.01; v += step) yTicks.push(Math.abs(v) < step * 1e-4 ? 0 : Math.round(v * 100) / 100);
    const xTicks: number[] = [];
    const xCount = Math.min(5, maxHand);
    for (let i = 0; i <= xCount; i++) xTicks.push(Math.round((maxHand * i) / xCount));
    return {
      maxHand,
      xOf,
      yOf,
      yTicks,
      xTicks,
      zeroY: yOf(0),
      paths: { net: path('net'), ev: path('ev'), sd: path('sd'), nsd: path('nsd') },
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pts, show, W, unit]);

  const fmtVal = (v: number) => {
    const abs = Math.abs(v);
    if (unit === 'bb') return `${fmtSigned(v, abs >= 100 ? 0 : 1)} bb`;
    const sign = v > 0 ? '+' : v < 0 ? '−' : '';
    return `${sign}${sym}${abs >= 1000 ? fmtInt(abs) : abs.toFixed(2)}`;
  };
  const fmtTick = (v: number) =>
    unit === 'bb'
      ? fmtSigned(v, Math.abs(v) >= 100 || Number.isInteger(v) ? 0 : 1)
      : `${v < 0 ? '−' : ''}${sym}${Math.abs(v).toFixed(Number.isInteger(v) ? 0 : 2)}`;

  const series: Array<{ key: SeriesKey; label: string; short: string; color: string; width: number }> = [
    { key: 'sd', label: tr('Шоудаун', 'Showdown'), short: 'SD', color: C.sd, width: 1.7 },
    { key: 'nsd', label: tr('Без шоудауна', 'Non-SD'), short: 'nSD', color: C.nsd, width: 1.7 },
    { key: 'ev', label: 'All-in EV', short: 'EV', color: C.ev, width: 2 },
    { key: 'net', label: 'Net Won', short: 'Net', color: C.net, width: 2.3 },
  ];
  const legend = [series[3], series[2], series[0], series[1]];

  const hovered = hoverIdx != null && hoverIdx >= 0 && hoverIdx < pts.length ? pts[hoverIdx] : null;

  const onMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const svg = svgRef.current;
    const ctm = svg?.getScreenCTM();
    if (!svg || !ctm) return;
    const p = svg.createSVGPoint();
    p.x = e.clientX;
    p.y = e.clientY;
    const s = p.matrixTransform(ctm.inverse());
    if (s.x < PAD_L - 4 || s.x > W - PAD_R + 4 || s.y < PAD_T - 4 || s.y > H - PAD_B + 4) {
      setHoverIdx(null);
      return;
    }
    const x = Math.max(PAD_L, Math.min(W - PAD_R, s.x));
    setHoverIdx(Math.round(((x - PAD_L) / plotW) * chart.maxHand));
  };

  const hoveredHand = hovered && hovered.i > 0 ? hands[hovered.i - 1] : null;

  return (
    <div className="pd-sess-graph">
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <div style={{ display: 'inline-flex', flexWrap: 'wrap', gap: 6 }}>
          {legend.map((s) => (
            <button
              key={s.key}
              type="button"
              className="pd-series-btn"
              aria-pressed={show[s.key]}
              onClick={() => setShow((v) => ({ ...v, [s.key]: !v[s.key] }))}
              style={{ opacity: show[s.key] ? 1 : 0.45, borderColor: show[s.key] ? s.color : 'var(--line)' }}
            >
              <span style={{ width: 10, height: 3, borderRadius: 2, background: s.color, display: 'inline-block' }} />
              {s.label}
            </button>
          ))}
        </div>
        {hovered ? (
          <div style={{ display: 'inline-flex', flexWrap: 'wrap', gap: 10, fontSize: 12, fontVariantNumeric: 'tabular-nums' }}>
            <span className="dim">
              {tr('Рука', 'Hand')} <b style={{ color: 'var(--text)' }}>#{fmtInt(hovered.i)}</b>
              {hovered.i > 0 ? ` · ${hm(hovered.ts)}` : ''}
            </span>
            {legend.filter((s) => show[s.key]).map((s) => (
              <b key={s.key} style={{ color: s.color }}>
                {s.short} {fmtVal(hovered[s.key])}
              </b>
            ))}
          </div>
        ) : (
          <span className="faint" style={{ fontSize: 11.5 }}>
            {onOpenHand
              ? tr('Наведите курсор на график, клик откроет раздачу', 'Hover the graph; click opens the hand')
              : tr('Наведите курсор на график', 'Hover the graph')}
          </span>
        )}
      </div>

      <div
        ref={boxRef}
        style={{ background: C.bg, border: '1px solid var(--line)', borderRadius: 10, padding: 8, overflow: 'hidden' }}
      >
        <svg
          ref={svgRef}
          width={W}
          height={H}
          viewBox={`0 0 ${W} ${H}`}
          style={{ width: '100%', height: H, display: 'block', userSelect: 'none', cursor: hoveredHand && onOpenHand ? 'pointer' : undefined }}
          onPointerMove={onMove}
          onPointerLeave={() => setHoverIdx(null)}
          onClick={() => {
            if (hoveredHand && onOpenHand) onOpenHand(hoveredHand.hand_uid);
          }}
          role="img"
          aria-label={tr('График сессии', 'Session graph')}
        >
          <rect x={PAD_L} y={PAD_T} width={plotW} height={plotH} fill="transparent" style={{ cursor: 'crosshair' }} />
          {chart.yTicks.map((tv, idx) => {
            const y = chart.yOf(tv);
            return (
              <g key={idx}>
                <line x1={PAD_L} x2={W - PAD_R} y1={y} y2={y} stroke={C.gridH} strokeWidth="1" />
                <text x={PAD_L - 8} y={y + 4} textAnchor="end" fill={C.tick} fontSize="11" fontFamily="var(--font-mono)">
                  {fmtTick(tv)}
                </text>
              </g>
            );
          })}
          <line x1={PAD_L} x2={W - PAD_R} y1={chart.zeroY} y2={chart.zeroY} stroke={C.zero} strokeDasharray="4 4" strokeWidth="1.2" />
          {chart.xTicks.map((hv, idx) => {
            const x = chart.xOf(hv);
            return (
              <g key={idx}>
                <line x1={x} x2={x} y1={PAD_T} y2={H - PAD_B} stroke={C.gridV} strokeWidth="1" />
                <text
                  x={x}
                  y={H - 10}
                  textAnchor={idx === chart.xTicks.length - 1 ? 'end' : idx === 0 ? 'start' : 'middle'}
                  fill={C.tick}
                  fontSize="11"
                  fontFamily="var(--font-mono)"
                >
                  {fmtInt(hv)}
                </text>
              </g>
            );
          })}
          {series.map((s) =>
            show[s.key] ? (
              <path key={s.key} d={chart.paths[s.key]} fill="none" stroke={s.color} strokeWidth={s.width} strokeLinejoin="round" />
            ) : null
          )}
          {/* Marked hands on the net curve. */}
          {show.net
            ? pts
                .filter((p) => p.marked)
                .map((p) => (
                  <circle
                    key={p.i}
                    cx={chart.xOf(p.i)}
                    cy={chart.yOf(p.net)}
                    r={3}
                    fill={C.bg}
                    stroke={hands[p.i - 1].net_bb >= 0 ? C.net : C.nsd}
                    strokeWidth={1.6}
                  />
                ))
            : null}
          {hovered
            ? (() => {
                const hx = chart.xOf(hovered.i);
                const rows = legend.filter((s) => show[s.key]);
                const tipW = 200;
                const tipH = 26 + rows.length * 16 + 8;
                const tipX = Math.max(PAD_L + 4, Math.min(W - PAD_R - tipW - 4, hx + 12 + tipW <= W - PAD_R - 4 ? hx + 12 : hx - tipW - 12));
                const anchorY = show.net ? chart.yOf(hovered.net) : PAD_T + plotH * 0.35;
                const tipY = Math.max(PAD_T + 4, Math.min(H - PAD_B - tipH - 4, anchorY - tipH * 0.5));
                return (
                  <g style={{ pointerEvents: 'none' }}>
                    <line x1={hx} x2={hx} y1={PAD_T} y2={H - PAD_B} stroke={C.crosshair} strokeWidth="1" />
                    {series.map((s) =>
                      show[s.key] ? (
                        <circle
                          key={s.key}
                          cx={hx}
                          cy={chart.yOf(hovered[s.key])}
                          r={s.key === 'net' ? 4.5 : 3.5}
                          fill={s.color}
                          stroke={s.key === 'net' ? C.bg : undefined}
                          strokeWidth={s.key === 'net' ? 1.5 : undefined}
                        />
                      ) : null
                    )}
                    <g transform={`translate(${tipX}, ${tipY})`}>
                      <rect width={tipW} height={tipH} rx={7} fill={C.tipBg} stroke={C.tipStroke} strokeWidth={1} />
                      <text x={10} y={17} fill={C.tipText} fontSize="11" fontWeight="700" style={{ fontFamily: 'var(--font-mono)' }}>
                        #{fmtInt(hovered.i)}
                        {hovered.i > 0 ? ` · ${hm(hovered.ts)}` : ''}
                        {hoveredHand ? ` · ${hoveredHand.position}` : ''}
                      </text>
                      {rows.map((r, k) => (
                        <g key={r.key} transform={`translate(10, ${34 + k * 16})`}>
                          <text fill={r.color} fontSize="11" fontWeight="600">
                            {r.short}
                          </text>
                          <text x={tipW - 20} textAnchor="end" fill={r.color} fontSize="11" fontWeight="700" style={{ fontFamily: 'var(--font-mono)' }}>
                            {fmtVal(hovered[r.key])}
                          </text>
                        </g>
                      ))}
                    </g>
                  </g>
                );
              })()
            : null}
        </svg>
      </div>
    </div>
  );
};
