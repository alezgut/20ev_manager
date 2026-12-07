import React, { useEffect, useMemo, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { api } from '../../api/client';
import type { PlayerGraphPointDto, PlayerGraphResponse, SubjectSpec } from '../../api/types';
import { useI18n } from '../../i18n';
import { fmtInt } from '../../utils/format';

// Validated pair for the dark popup surface (#2c2c2c): blue = won, orange = all-in EV.
const C_NET = '#338ced';
const C_EV = '#e76624';

function fmtBb(v: number): string {
  const sign = v > 0 ? '+' : v < 0 ? '−' : '';
  return `${sign}${fmtInt(Math.round(Math.abs(v)))}`;
}

function fmtRate(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return '—';
  const sign = v > 0 ? '+' : v < 0 ? '−' : '';
  return `${sign}${Math.abs(v).toFixed(1)}`;
}

function fmtDate(ts: number): string {
  if (!ts) return '';
  const d = new Date(ts > 1e12 ? ts : ts * 1000);
  return `${String(d.getDate()).padStart(2, '0')}.${String(d.getMonth() + 1).padStart(2, '0')}.${String(
    d.getFullYear()
  ).slice(2)}`;
}

function niceStep(range: number, ticks: number): number {
  const raw = range / Math.max(1, ticks);
  const mag = 10 ** Math.floor(Math.log10(raw || 1));
  const n = raw / mag;
  return (n >= 5 ? 10 : n >= 2 ? 5 : n >= 1 ? 2 : 1) * mag;
}

interface Scale {
  x: (i: number) => number;
  y: (v: number) => number;
  lo: number;
  hi: number;
  maxHand: number;
}

function makeScale(points: PlayerGraphPointDto[], w: number, h: number, pad: [number, number, number, number]): Scale {
  const [pt, pr, pb, pl] = pad;
  let lo = 0;
  let hi = 0;
  for (const p of points) {
    lo = Math.min(lo, p.net_bb, p.ev_bb);
    hi = Math.max(hi, p.net_bb, p.ev_bb);
  }
  if (hi - lo < 1) hi = lo + 1;
  const maxHand = Math.max(1, points[points.length - 1]?.hand_index ?? 1);
  return {
    x: (i) => pl + (i / maxHand) * (w - pl - pr),
    y: (v) => pt + (1 - (v - lo) / (hi - lo)) * (h - pt - pb),
    lo,
    hi,
    maxHand,
  };
}

function linePath(points: PlayerGraphPointDto[], s: Scale, key: 'net_bb' | 'ev_bb'): string {
  return points
    .map((p, i) => `${i === 0 ? 'M' : 'L'}${s.x(p.hand_index).toFixed(1)},${s.y(p[key]).toFixed(1)}`)
    .join('');
}

/** Won / all-in EV curve for the popup's subject: a sparkline that opens a small chart window. */
export const PopupWinGraph: React.FC<{
  subject: SubjectSpec;
  dbPath?: string | null;
  refreshKey?: string | number;
}> = ({ subject, dbPath = null, refreshKey }) => {
  const { tr } = useI18n();
  const [graph, setGraph] = useState<PlayerGraphResponse | null>(null);
  const [open, setOpen] = useState(false);
  const subjectKey = JSON.stringify(subject);

  useEffect(() => {
    const ac = new AbortController();
    setGraph(null);
    api
      .getPlayerGraph({ subject, max_points: 600, db_path: dbPath }, ac.signal)
      .then((res) => {
        if (!ac.signal.aborted) setGraph(res);
      })
      .catch(() => {
        if (!ac.signal.aborted) setGraph(null);
      });
    return () => ac.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [subjectKey, dbPath, refreshKey]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  const points = graph?.points ?? [];
  if (points.length < 2) return null;

  const sw = 132;
  const sh = 26;
  const ss = makeScale(points, sw, sh, [3, 2, 3, 2]);

  return (
    <>
      <button
        type="button"
        className="pop-graph-spark"
        onClick={() => setOpen(true)}
        title={tr('График выигрыша и EV — открыть', 'Won and EV graph — open')}
        aria-label={tr('Открыть график выигрыша и EV', 'Open won and EV graph')}
      >
        <svg width={sw} height={sh} viewBox={`0 0 ${sw} ${sh}`} aria-hidden="true">
          <line x1={2} x2={sw - 2} y1={ss.y(0)} y2={ss.y(0)} stroke="#4a4f4a" strokeWidth={1} />
          <path d={linePath(points, ss, 'ev_bb')} fill="none" stroke={C_EV} strokeWidth={1.25} />
          <path d={linePath(points, ss, 'net_bb')} fill="none" stroke={C_NET} strokeWidth={1.5} />
        </svg>
        <span className="pop-graph-spark-val" style={{ color: '#d4d4d4' }}>
          {fmtBb(graph!.net_bb)} bb
        </span>
      </button>
      {open && graph ? <GraphWindow graph={graph} onClose={() => setOpen(false)} /> : null}
    </>
  );
};

const GraphWindow: React.FC<{ graph: PlayerGraphResponse; onClose: () => void }> = ({ graph, onClose }) => {
  const { tr } = useI18n();
  const points = graph.points;
  const w = 760;
  const h = 300;
  const pad: [number, number, number, number] = [12, 16, 26, 56];
  const s = useMemo(() => makeScale(points, w, h, pad), [points]); // eslint-disable-line react-hooks/exhaustive-deps
  const [hover, setHover] = useState<number | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);

  const yStep = niceStep(s.hi - s.lo, 4);
  const yTicks: number[] = [];
  for (let v = Math.ceil(s.lo / yStep) * yStep; v <= s.hi + 1e-9; v += yStep) yTicks.push(v);
  const xStep = niceStep(s.maxHand, 5);
  const xTicks: number[] = [];
  for (let v = 0; v <= s.maxHand; v += xStep) xTicks.push(v);

  const onMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const rect = svgRef.current?.getBoundingClientRect();
    if (!rect) return;
    const px = ((e.clientX - rect.left) / rect.width) * w;
    let best = 0;
    let bestD = Infinity;
    for (let i = 0; i < points.length; i++) {
      const d = Math.abs(s.x(points[i].hand_index) - px);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    setHover(best);
  };

  const hp = hover != null ? points[hover] : null;
  const last = points[points.length - 1];
  const tipLeft = hp ? Math.min(s.x(hp.hand_index) + 10, w - 170) : 0;

  return (
    <div className="pop-graph-backdrop" onPointerDown={onClose}>
      <section
        className="pop-graph-window"
        role="dialog"
        aria-label={tr('Выигрыш и EV', 'Won and EV')}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <header className="pop-graph-head">
          <span className="pop-graph-title">{tr('Выигрыш и EV, bb', 'Won and EV, bb')}</span>
          <span className="pop-graph-legend">
            <span>
              <i style={{ background: C_NET }} /> {tr('Выигрыш', 'Won')} <b>{fmtBb(graph.net_bb)}</b>
              <small> · {fmtRate(graph.bb_per_100)} bb/100</small>
            </span>
            <span>
              <i style={{ background: C_EV }} /> {tr('EV олл-инов', 'All-in EV')} <b>{fmtBb(graph.ev_bb)}</b>
              <small> · {fmtRate(graph.ev_bb_per_100)} bb/100</small>
            </span>
          </span>
          <button type="button" className="pop-graph-close" onClick={onClose} aria-label={tr('Закрыть', 'Close')}>
            <X size={14} />
          </button>
        </header>
        <div className="pop-graph-plot">
          <svg
            ref={svgRef}
            viewBox={`0 0 ${w} ${h}`}
            width="100%"
            role="img"
            aria-label={tr(
              `Выигрыш ${fmtBb(graph.net_bb)} bb, EV ${fmtBb(graph.ev_bb)} bb за ${fmtInt(graph.total_hands)} рук`,
              `Won ${fmtBb(graph.net_bb)} bb, EV ${fmtBb(graph.ev_bb)} bb over ${fmtInt(graph.total_hands)} hands`
            )}
            onPointerMove={onMove}
            onPointerLeave={() => setHover(null)}
          >
            {yTicks.map((v) => (
              <g key={`y${v}`}>
                <line
                  x1={pad[3]}
                  x2={w - pad[1]}
                  y1={s.y(v)}
                  y2={s.y(v)}
                  stroke={Math.abs(v) < 1e-9 ? '#5c625c' : '#393d39'}
                  strokeWidth={1}
                />
                <text x={pad[3] - 8} y={s.y(v) + 4} textAnchor="end" className="pop-graph-axis">
                  {fmtBb(v)}
                </text>
              </g>
            ))}
            {xTicks.map((v) => (
              <text key={`x${v}`} x={s.x(v)} y={h - 8} textAnchor="middle" className="pop-graph-axis">
                {v >= 1000 ? `${fmtInt(Math.round(v / 1000))}k` : fmtInt(v)}
              </text>
            ))}
            <path d={linePath(points, s, 'ev_bb')} fill="none" stroke={C_EV} strokeWidth={2} strokeLinejoin="round" />
            <path d={linePath(points, s, 'net_bb')} fill="none" stroke={C_NET} strokeWidth={2} strokeLinejoin="round" />
            {hp ? (
              <g pointerEvents="none">
                <line
                  x1={s.x(hp.hand_index)}
                  x2={s.x(hp.hand_index)}
                  y1={pad[0]}
                  y2={h - pad[2]}
                  stroke="#8d948d"
                  strokeWidth={1}
                />
                <circle cx={s.x(hp.hand_index)} cy={s.y(hp.ev_bb)} r={4} fill={C_EV} stroke="#2c2c2c" strokeWidth={2} />
                <circle cx={s.x(hp.hand_index)} cy={s.y(hp.net_bb)} r={4} fill={C_NET} stroke="#2c2c2c" strokeWidth={2} />
              </g>
            ) : (
              <g pointerEvents="none">
                <circle cx={s.x(last.hand_index)} cy={s.y(last.ev_bb)} r={4} fill={C_EV} stroke="#2c2c2c" strokeWidth={2} />
                <circle cx={s.x(last.hand_index)} cy={s.y(last.net_bb)} r={4} fill={C_NET} stroke="#2c2c2c" strokeWidth={2} />
              </g>
            )}
          </svg>
          {hp ? (
            <div className="pop-graph-tip" style={{ left: `${(tipLeft / w) * 100}%` }}>
              <div className="pop-graph-tip-head">
                {tr('рука', 'hand')} {fmtInt(hp.hand_index)} · {fmtDate(hp.timestamp_utc)}
              </div>
              <div>
                <i style={{ background: C_NET }} /> {tr('Выигрыш', 'Won')} <b>{fmtBb(hp.net_bb)}</b>
              </div>
              <div>
                <i style={{ background: C_EV }} /> EV <b>{fmtBb(hp.ev_bb)}</b>
              </div>
            </div>
          ) : null}
        </div>
        <footer className="pop-graph-foot">
          {fmtInt(graph.total_hands)} {tr('рук', 'hands')}
          {graph.tournaments_count ? ` · ${fmtInt(graph.tournaments_count)} ${tr('турниров', 'tournaments')}` : ''}
          {' · '}
          {fmtDate(points[0].timestamp_utc)} – {fmtDate(last.timestamp_utc)}
        </footer>
      </section>
    </div>
  );
};
