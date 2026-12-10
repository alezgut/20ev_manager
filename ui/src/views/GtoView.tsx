import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw, Trash2, Upload } from 'lucide-react';
import {
  api,
  type GtoChartSpot,
  type GtoChartStage,
  type GtoChartFormats,
  type GtoChartVillain,
  type GtoNodeData,
  type GtoNodeReport,
  type GtoReport,
  type GtoStyle,
  type GtoTemplateData,
  type GtoTemplatesResponse,
} from '../api/client';
import type { FilterSpec, SubjectSpec } from '../api/types';
import { CardRow } from '../components/CardTile';
import { useTheme } from '../theme';
import { useI18n } from '../i18n';
import {
  GTO_GROUP_EN,
  GTO_GROUP_RU,
  GTO_OTHER_COLOR,
  GTO_STYLE,
  gtoActionColor,
  gtoHandAt,
  gtoHandCards,
} from '../utils/gtoStyle';
import { describeChartSpot, describeGtoSpot, gtoSpotChainText } from '../utils/gtoSpot';

interface GtoViewProps {
  visible: boolean;
  dbLoaded: boolean;
  dbKey: string;
  subject: SubjectSpec;
  subjectLabel: string;
  filter: FilterSpec | null;
}

const SKIP_LABEL: Record<string, [string, string]> = {
  players: ['меньше 5 игроков в раздаче', 'fewer than 5 players in the hand'],
  special: ['стрэддл / анте / мёртвый блайнд / доп. блайнды', 'straddle / ante / dead blind / extra blinds'],
  positions: ['не удалось определить позиции', 'positions could not be determined'],
};

/** Right column width (px, with padding) from which two 13x13 matrices fit with cells of >= 34 px. */
const GTO_TWO_MATS_MIN_W = 960;

const GROUPS = ['all', 'open', 'vs_open', 'vs_3bet', 'other'] as const;

function pct(v: number | null | undefined, d = 0): string {
  return v == null || !Number.isFinite(v) ? '--' : `${v.toFixed(d)}%`;
}

/** Colour of each action of a node (template kinds + sizes). */
function nodeColors(kinds: string[], sizes: (number | null)[]): string[] {
  return kinds.map((k, i) => gtoActionColor(k, sizes[i]));
}

/** Horizontal stacked bar of action frequencies (%); `other` (outside the template) last. */
function MixBar({ mix, colors, other }: { mix: number[]; colors: string[]; other?: number }) {
  return (
    <span className="gto-bar">
      {mix.map((m, i) => (m > 0.05 ? <span key={i} style={{ width: `${m}%`, background: colors[i] }} /> : null))}
      {other && other > 0.05 ? <span style={{ width: `${other}%`, background: GTO_OTHER_COLOR }} /> : null}
    </span>
  );
}

/** `chart`: the template is a chart pack, so "GTO" in the label and the hint would be wrong. */
function StyleBadge({ style, chart }: { style: GtoStyle; chart?: boolean }) {
  const { tr } = useI18n();
  const st = GTO_STYLE[style];
  const ru = chart && style === 'gto' ? 'По чарту' : st.ru;
  const en = chart && style === 'gto' ? 'By chart' : st.en;
  const hint = chart ? st.hint.replace(/GTO/g, 'чарт').replace('к шаблону', 'к чарту') : st.hint;
  const hintEn = chart ? st.hint_en.replace(/GTO/g, 'the chart').replace('the template', 'the chart') : st.hint_en;
  return (
    <span className={`pd-badge ${st.badge}`} title={tr(hint, hintEn)} style={{ fontSize: 10.5 }}>
      {tr(ru, en)}
    </span>
  );
}

function PosBadge({ pos }: { pos: string }) {
  return (
    <span className="pd-badge gto-posb" style={{ fontSize: 10 }}>
      {pos}
    </span>
  );
}

/** Spot caption: situation name, then the raise chain (hero's raises accented). Falls back to the pack name. */
function SpotLabel({ hero, node, fallback, inline }: { hero: string; node: GtoNodeData | undefined; fallback: string; inline?: boolean }) {
  const { tr, isEn } = useI18n();
  if (!node) return <span className="gto-spot-title">{fallback}</span>;
  const d = describeGtoSpot(hero, node.line);
  const chain =
    d.chain.length === 0 ? (
      <span className="gto-spot-note">{tr(d.note.ru, d.note.en)}</span>
    ) : (
      <>
        {d.chain.map((st, i) => (
          <React.Fragment key={i}>
            {i > 0 ? <span className="gto-arrow"> → </span> : null}
            <span className={st.hero ? 'gto-hero' : undefined}>{tr(st.text.ru, st.text.en)}</span>
          </React.Fragment>
        ))}
        {tr(d.tail.ru, d.tail.en)}
      </>
    );
  const tip = `${tr(d.title.ru, d.title.en)}
${gtoSpotChainText(d, isEn)}
${node.path} / ${node.name}`;
  if (inline) {
    return (
      <span className="gto-spot-inline" title={tip}>
        <span className="gto-spot-title">{tr(d.title.ru, d.title.en)}</span>
        <span className="dim">·</span>
        <span className="gto-spot-chain">{chain}</span>
      </span>
    );
  }
  return (
    <span className="gto-spot-stack" title={tip}>
      <span className="gto-spot-title">{tr(d.title.ru, d.title.en)}</span>
      <span className="gto-spot-chain">{chain}</span>
    </span>
  );
}

/** Horizontal stripes of the played actions over the fill (fold is the unfilled part above). */
function playGradient(
  shares: number[],
  colors: string[],
  kinds: string[],
  other = 0,
  idle: (i: number) => boolean = (i) => kinds[i] === 'F'
): string | null {
  const idx = shares.map((_, i) => i).filter((i) => !idle(i) && shares[i] > 0.001);
  // All-ins and raises first (left), then calls, then actions outside the template.
  const rank = (k: string) => (k === 'A' ? 2 : k === 'R' ? 1 : 0);
  idx.sort((a, b) => rank(kinds[b]) - rank(kinds[a]));
  const total = idx.reduce((a, i) => a + shares[i], 0) + other;
  if (total <= 0.001) return null;
  const parts: string[] = [];
  let single = '';
  let acc = 0;
  const push = (share: number, color: string) => {
    if (share <= 0.001) return;
    const from = (acc / total) * 100;
    acc += share;
    single = color;
    parts.push(`${color} ${from.toFixed(2)}% ${((acc / total) * 100).toFixed(2)}%`);
  };
  idx.forEach((i) => push(shares[i], colors[i]));
  push(other, GTO_OTHER_COLOR);
  // One action: the colour itself (it can be a `color-mix(...)` with spaces inside).
  return parts.length === 1 ? single : `linear-gradient(90deg, ${parts.join(', ')})`;
}

/** Cell palette of the popup range matrix (RangeMatrix13x13), per theme. */
export function cellPalette(theme: string, filled: boolean, h: number) {
  if (theme === 'light') {
    if (!filled) return { bg: '#eceae3', fg: '#989da6', sub: '#a6abb3', shadow: undefined };
    return h >= 0.6
      ? { bg: '#f5ebd8', fg: '#ffffff', sub: 'rgba(255, 250, 240, 0.92)', shadow: '0 1px 2px rgba(40, 25, 0, 0.6)' }
      : { bg: '#f3efe6', fg: '#25282e', sub: '#555b65', shadow: undefined };
  }
  if (theme === 'neon') {
    if (!filled) return { bg: '#0b1022', fg: '#3d4c73', sub: '#344166', shadow: undefined };
    if (h >= 0.85) return { bg: '#0b2538', fg: '#031520', sub: 'rgba(3, 21, 32, 0.84)', shadow: undefined };
    return { bg: '#101a38', fg: '#f0f9ff', sub: '#cdefff', shadow: '0 1px 2px rgba(2, 6, 18, 0.85)' };
  }
  if (theme === 'aqua') {
    if (!filled) return { bg: '#111c20', fg: '#4d6f74', sub: '#416065', shadow: undefined };
    if (h >= 0.85) return { bg: '#19323a', fg: '#071e22', sub: 'rgba(7, 30, 34, 0.84)', shadow: undefined };
    return { bg: '#15252b', fg: '#eefafa', sub: '#cbeceb', shadow: '0 1px 2px rgba(4, 16, 18, 0.85)' };
  }
  if (!filled) return { bg: '#15181c', fg: '#4c525b', sub: '#454b54', shadow: undefined };
  // A full bright fill reads better with dark text, as in the popup matrix.
  if (h >= 0.85) return { bg: '#241e15', fg: '#151007', sub: 'rgba(21, 16, 7, 0.82)', shadow: undefined };
  return { bg: '#1b1f25', fg: '#f6f2ea', sub: '#e8dec9', shadow: '0 1px 2px rgba(0, 0, 0, 0.9)' };
}

/** A mean result below this (bb) is shown as `0.0`, in the neutral colour. */
const EV_ZERO_BB = 0.05;

/**
 * EV cell colours of the popup matrix: green for a won result, red for a lost one, alpha by size.
 * A zero result (hands folded outside the blinds) is neutral, the popup's "no EV" cell: here half
 * of the matrix can be such folds, and a green tint would read as a win.
 */
function evCellStyle(theme: string, mean: number, scale: number) {
  if (Math.abs(mean) < EV_ZERO_BB) {
    if (theme === 'light') return { bg: '#e5e2da', fg: '#565c66', sub: '#747a84' };
    if (theme === 'neon') return { bg: '#111936', fg: '#8b9cc4', sub: '#63739c' };
    if (theme === 'aqua') return { bg: '#162429', fg: '#9ab9bc', sub: '#67878b' };
    return { bg: '#1b1f24', fg: '#9aa0a8', sub: '#767c85' };
  }
  const norm = Math.min(1, Math.abs(mean) / scale);
  const alpha = 0.14 + norm * 0.74;
  if (theme === 'light') {
    const bg = mean >= 0 ? `rgba(21, 128, 82, ${alpha.toFixed(2)})` : `rgba(207, 52, 62, ${alpha.toFixed(2)})`;
    return alpha >= 0.5
      ? { bg, fg: '#ffffff', sub: 'rgba(255, 255, 255, 0.88)' }
      : { bg, fg: '#17191c', sub: 'rgba(23, 25, 28, 0.75)' };
  }
  if (theme === 'neon') {
    const bg = mean >= 0 ? `rgba(0, 245, 160, ${alpha.toFixed(2)})` : `rgba(255, 61, 129, ${alpha.toFixed(2)})`;
    return alpha >= 0.58
      ? { bg, fg: '#041218', sub: 'rgba(4, 18, 24, 0.86)' }
      : { bg, fg: '#edf3ff', sub: 'rgba(237, 243, 255, 0.84)' };
  }
  if (theme === 'aqua') {
    const bg = mean >= 0 ? `rgba(76, 224, 166, ${alpha.toFixed(2)})` : `rgba(242, 109, 125, ${alpha.toFixed(2)})`;
    return alpha >= 0.6
      ? { bg, fg: '#071e22', sub: 'rgba(7, 30, 34, 0.86)' }
      : { bg, fg: '#eaf6f6', sub: 'rgba(234, 246, 246, 0.84)' };
  }
  const bg = mean >= 0 ? `rgba(47, 174, 122, ${alpha.toFixed(2)})` : `rgba(242, 119, 122, ${alpha.toFixed(2)})`;
  return alpha >= 0.64
    ? { bg, fg: '#0d1512', sub: 'rgba(13, 21, 18, 0.85)' }
    : { bg, fg: '#f4f1ea', sub: 'rgba(244, 241, 234, 0.84)' };
}

type MatrixMode = 'gto' | 'player' | 'all' | 'ev';

function GtoMatrix({
  node,
  report,
  mode,
  selectedHand,
  hoverHand,
  onHover,
  onSelect,
  chart = false,
}: {
  node: GtoNodeData | undefined;
  report: GtoNodeReport | undefined;
  mode: MatrixMode;
  selectedHand: string | null;
  hoverHand: string | null;
  onHover: (h: string | null) => void;
  onSelect: (h: string) => void;
  /** Chart template: the left matrix is the chart; the unpainted rest (fold / check) is not filled. */
  chart?: boolean;
}) {
  const { theme } = useTheme();
  const { tr } = useI18n();
  const kinds = node?.kinds ?? report?.kinds ?? [];
  const colors = chart
    ? chartColors(kinds, node?.chart ?? report?.spot)
    : nodeColors(kinds, node?.sizes ?? report?.gto_sizes ?? []);
  const foldIdx = kinds.indexOf('F');
  // Chart templates: actions of the same type as the rest (fold, or check in the BB facing a limp)
  // are not "playing".
  const idle = (i: number) => (chart ? kinds[i] === kinds[0] : kinds[i] === 'F');
  const idleShare = (arr: number[]) =>
    chart ? arr.reduce((a, x, i) => (idle(i) ? a + x : a), 0) : foldIdx >= 0 ? arr[foldIdx] : 0;
  // EV colour scale: the 90th percentile of |mean result| over played hands. The popup matrix
  // scales to the largest cell; here one lucky all-in (+47 bb in a hand played once) would take
  // all the colour and leave the rest of the matrix pale.
  const evScale = useMemo(() => {
    const vals = Object.values(report?.hands ?? {})
      .map((r) => {
        const n = r.cnt.reduce((x, y) => x + y, 0);
        return n > 0 ? Math.abs(r.ev_bb / n) : 0;
      })
      .filter((v) => v > 0)
      .sort((x, y) => x - y);
    return vals.length ? Math.max(1, vals[Math.floor(vals.length * 0.9)] ?? vals[vals.length - 1]) : 1;
  }, [report]);
  const cells = [];
  for (let r = 0; r < 13; r++) {
    for (let c = 0; c < 13; c++) {
      const h = gtoHandAt(r, c);
      // GTO side
      const g = node?.hands[h];
      const gPresent = !!g && g.w > 0.002;
      const gPlay = gPresent ? 1 - idleShare(g!.f) : 0;
      const gFill = gPresent ? playGradient(g!.f, colors, kinds, 0, idle) : null;
      // Played side
      const row = report?.hands[h];
      const n = row ? row.cnt.reduce((x, y) => x + y, 0) : 0;
      const pPresent = !!row && n > 0;
      let pPlay = 0;
      let pFill: string | null = null;
      if (pPresent) {
        const shares = row!.cnt.slice(0, kinds.length).map((x) => x / n);
        pPlay = 1 - idleShare(shares);
        pFill = playGradient(shares, colors, kinds, row!.cnt[kinds.length] / n, idle);
      }
      const offN = row?.off_chart ?? 0;
      let gTitle: string;
      let pTitle: string;
      if (chart) {
        gTitle = `${tr('Чарт', 'Chart')}: ${
          gPresent
            ? kinds
                .map((k, i) => (g!.f[i] > 0.001 ? `${chartActionLabel(node!.actions[i], k, tr, i === 0)} ${Math.round(g!.f[i] * 100)}%` : ''))
                .filter(Boolean)
                .join(' · ')
            : '--'
        }`;
        pTitle = pPresent
          ? tr(
              `сыграно ${n} раз · игра ${Math.round(pPlay * 100)}% · не по чарту ${offN}`,
              `played ${n} times · play ${Math.round(pPlay * 100)}% · not by the chart ${offN}`
            )
          : tr('не сыграно', 'not played');
      } else {
        gTitle = gPresent
          ? `GTO: ${kinds.map((_, i) => `${node!.actions[i]} ${Math.round(g!.f[i] * 100)}%`).join(' · ')} · ${tr('в диапазоне', 'in range')} ${Math.round(g!.w * 100)}%`
          : tr('GTO: нет в диапазоне', 'GTO: not in range');
        pTitle = pPresent
          ? tr(
              `сыграно ${n} раз · игра ${Math.round(pPlay * 100)}% · потери EV ${row!.ev_loss.toFixed(2)} bb`,
              `played ${n} times · play ${Math.round(pPlay * 100)}% · EV loss ${row!.ev_loss.toFixed(2)} bb`
            )
          : tr('не сыграно', 'not played');
      }

      let present: boolean;
      let height: number;
      let sub = '';
      let subCnt = '';
      let extraCls = '';
      let fills: React.ReactNode = null;
      let title: string;
      let evCell: { bg: string; fg: string; sub: string } | null = null;
      if (mode === 'gto') {
        present = gPresent;
        height = gPlay * 100;
        if (gPresent) sub = `${Math.round(gPlay * 100)}%`;
        if (gFill && height > 0.5) fills = <span className="m-cell-fill" aria-hidden="true" style={{ height: `${height.toFixed(1)}%`, background: gFill }} />;
        title = `${h} · ${gTitle}`;
      } else if (mode === 'player') {
        present = pPresent;
        height = pPlay * 100;
        if (pPresent) {
          sub = `${Math.round(pPlay * 100)}%`;
          subCnt = ` ×${n}`;
        }
        if (pFill && height > 0.5) fills = <span className="m-cell-fill" aria-hidden="true" style={{ height: `${height.toFixed(1)}%`, background: pFill }} />;
        if (pPresent && (chart ? offN > 0 && offN * 2 >= n : row!.ev_loss >= 0.5)) extraCls = ' gto-leak';
        title = `${h} · ${pTitle}`;
      } else if (mode === 'ev') {
        present = pPresent;
        height = 0;
        extraCls = '';
        if (pPresent) {
          const mean = row!.ev_bb / n;
          sub =
            Math.abs(mean) < EV_ZERO_BB
              ? '0.0'
              : `${mean > 0 ? '+' : '−'}${Math.abs(mean) >= 10 ? Math.abs(mean).toFixed(0) : Math.abs(mean).toFixed(1)}`;
          evCell = evCellStyle(theme, mean, evScale);
        }
        title = `${h} · ${pTitle}${pPresent ? ` · ${tr('средний результат', 'mean result')} ${(row!.ev_bb / n).toFixed(2)} bb (${tr('EV олл-инов', 'all-in EV')})` : ''}`;
      } else {
        // Both: left half GTO, right half played; outline = played clearly more (red) or less (blue).
        present = gPresent || pPresent;
        height = Math.max(gPlay, pPlay) * 100;
        sub = pPresent ? `${Math.round(gPlay * 100)}→${Math.round(pPlay * 100)}` : gPresent ? `${Math.round(gPlay * 100)}` : '';
        fills = (
          <>
            {gFill && gPlay > 0.005 ? (
              <span className="m-cell-fill gto-half is-gto" aria-hidden="true" style={{ height: `${(gPlay * 100).toFixed(1)}%`, background: gFill }} />
            ) : null}
            {pFill && pPlay > 0.005 ? (
              <span className="m-cell-fill gto-half is-played" aria-hidden="true" style={{ height: `${(pPlay * 100).toFixed(1)}%`, background: pFill }} />
            ) : null}
            {pPresent ? <span className="gto-half-split" aria-hidden="true" /> : null}
          </>
        );
        if (pPresent && n >= 2) {
          const d = pPlay - gPlay;
          if (d >= 0.4) extraCls = ' gto-more';
          else if (d <= -0.4) extraCls = ' gto-less';
        }
        title = `${h} · ${gTitle}
${pTitle}`;
      }
      let pal = cellPalette(theme, present && height >= 25, mode === 'all' ? Math.min(height, 84) / 100 : height / 100);
      let base = cellPalette(theme, present, 0);
      if (evCell) {
        pal = { bg: evCell.bg, fg: evCell.fg, sub: evCell.sub, shadow: undefined };
        base = pal;
      }
      cells.push(
        <button
          key={h}
          type="button"
          title={title}
          className={`m-cell${present ? '' : ' empty'}${selectedHand === h ? ' active' : ''}${hoverHand === h ? ' gto-hov' : ''}${extraCls}`}
          style={{ background: present ? base.bg : pal.bg, color: pal.fg }}
          onMouseEnter={() => onHover(h)}
          onMouseLeave={() => onHover(null)}
          onClick={() => onSelect(h)}
        >
          {fills}
          <span className="m-cell-lbl" style={pal.shadow ? { textShadow: pal.shadow } : undefined}>
            {h}
          </span>
          {sub ? (
            <span className="m-cell-sub" style={{ color: pal.sub, ...(pal.shadow ? { textShadow: pal.shadow } : {}) }}>
              {sub}
              {subCnt ? <span className="gto-cnt">{subCnt}</span> : null}
            </span>
          ) : null}
        </button>
      );
    }
  }
  return <div className="matrix-grid">{cells}</div>;
}

function HandInfo({
  hand,
  node,
  report,
}: {
  hand: string | null;
  node: GtoNodeData | undefined;
  report: GtoNodeReport | undefined;
}) {
  const { tr } = useI18n();
  if (!hand || !node) {
    return (
      <div className="gto-handinfo faint">
        {tr('Наведите на руку в матрице — частоты, EV и сколько раз сыграно', 'Hover a hand in the matrix: frequencies, EV and how often it was played')}
      </div>
    );
  }
  const g = node.hands[hand];
  const row = report?.hands[hand];
  const n = row ? row.cnt.reduce((a, b) => a + b, 0) : 0;
  const colors = nodeColors(node.kinds, node.sizes);
  const bestEv = g ? Math.max(...g.ev) : 0;
  return (
    <div className="gto-handinfo">
      <div className="gto-handinfo-head">
        <CardRow cards={gtoHandCards(hand)} width={24} flat tight />
        <b>{hand}</b>
        <span className="dim gto-handinfo-text">
          {g
            ? tr(`доходит до спота ${(g.w * 100).toFixed(0)}% комбо`, `${(g.w * 100).toFixed(0)}% of combos reach the spot`)
            : tr('нет в диапазоне шаблона', 'not in the template range')}
          {n > 0
            ? tr(
                ` · сыграно ${n} раз · результат ${(row!.ev_bb / n >= 0 ? '+' : '')}${(row!.ev_bb / n).toFixed(2)} bb/раздачу · потери EV по солверу ${row!.ev_loss.toFixed(2)} bb`,
                ` · played ${n} times · result ${(row!.ev_bb / n >= 0 ? '+' : '')}${(row!.ev_bb / n).toFixed(2)} bb/hand · solver EV loss ${row!.ev_loss.toFixed(2)} bb`
              )
            : ''}
        </span>
      </div>
      <table className="pd-table gto-mini">
        <thead>
          <tr>
            <th>{tr('Действие', 'Action')}</th>
            <th className="num">GTO</th>
            <th className="num">EV, bb</th>
            <th className="num">{tr('Сыграно', 'Played')}</th>
          </tr>
        </thead>
        <tbody>
          {node.actions.map((a, i) => (
            <tr key={a}>
              <td>
                <span className="gto-dot" style={{ background: colors[i] }} />
                {a}
              </td>
              <td className="num">{g ? pct(g.f[i] * 100) : '--'}</td>
              <td className="num" style={g && g.ev[i] === bestEv ? { color: 'var(--good)', fontWeight: 700 } : undefined}>
                {g ? g.ev[i].toFixed(2) : '--'}
              </td>
              <td className="num">{row && row.cnt[i] > 0 ? row.cnt[i] : <span className="faint">--</span>}</td>
            </tr>
          ))}
          {row && row.cnt[node.actions.length] > 0 ? (
            <tr>
              <td>
                <span className="gto-dot" style={{ background: GTO_OTHER_COLOR }} />
                {tr('Вне шаблона', 'Off template')}
              </td>
              <td className="num faint">--</td>
              <td className="num faint">--</td>
              <td className="num">{row.cnt[node.actions.length]}</td>
            </tr>
          ) : null}
        </tbody>
      </table>
    </div>
  );
}

type Tr = (ru: string, en: string) => string;

function matrixTitle(mode: MatrixMode, tr: Tr, chart = false): string {
  if (mode === 'gto') return chart ? tr('Чарт', 'Chart') : 'GTO';
  return mode === 'player' ? tr('Сыграно', 'Played') : mode === 'all' ? tr('Наложение', 'Overlay') : 'EV';
}

/** Short caption of a matrix: what the cell height / colour means. */
function matrixCaption(mode: MatrixMode, r: GtoNodeReport, tr: Tr, chart = false): string {
  if (mode === 'gto') return tr('· высота — частота игры', '· height: play frequency');
  if (chart && mode === 'all')
    return tr('· слева чарт, справа сыграно · подпись — % игры чарт→сыграно', '· left chart, right played · label: play % chart→played');
  if (mode === 'player')
    return tr(
      `· ${r.known} рук с картами из ${r.n} · высота — как часто играл`,
      `· ${r.known} hands with cards of ${r.n} · height: how often played`
    );
  if (mode === 'all') return tr('· слева GTO, справа сыграно · подпись — % игры GTO→сыграно', '· left GTO, right played · label: play % GTO→played');
  return tr('· средний результат сыгранных рук, bb (олл-ины по EV)', '· mean result of played hands, bb (all-ins at EV)');
}

/** Legend row under the played / overlay / EV matrix. */
function matrixFooter(mode: MatrixMode, tr: Tr, chart = false): React.ReactNode {
  if (mode === 'player')
    return (
      <div className="matrix-footer gto-mfoot">
        <span>
          <span className="gto-leak-key" />{' '}
          {chart ? tr('не по чарту в половине раз и чаще', 'not by the chart half the time or more') : tr('потери EV ≥ 0.5 bb', 'EV loss ≥ 0.5 bb')}
        </span>
        <span className="faint">{tr('клик по руке — закрепить', 'click a hand to pin it')}</span>
      </div>
    );
  if (mode === 'ev')
    return (
      <div className="matrix-footer gto-mfoot">
        <span className="gto-legend-row">
          {tr('Результат:', 'Result:')} <span className="matrix-scale-bar ev" /> <span className="faint">− / +</span>
        </span>
        <span className="faint">{tr('мало рук — результат шумный', 'few hands: the result is noisy')}</span>
      </div>
    );
  if (mode === 'all')
    return (
      <div className="matrix-footer gto-mfoot">
        <span className="gto-legend-row">
          <span className="gto-key is-more" />{' '}
          {chart ? tr('играл заметно чаще чарта', 'played clearly more than the chart') : tr('играл заметно чаще GTO', 'played clearly more than GTO')}
          <span className="gto-key is-less" /> {tr('заметно реже', 'clearly less')}
          <span className="faint">{tr('(разница ≥ 40 п.п., от 2 раз)', '(difference ≥ 40 pp, from 2 times)')}</span>
        </span>
        <span className="faint">{tr('клик по руке — закрепить', 'click a hand to pin it')}</span>
      </div>
    );
  return <div className="matrix-footer gto-mfoot" />;
}

/* ---------------------------------------------------------------------------------------------
 * Chart templates (hand-drawn charts, e.g. a fund's MTT charts): the same report, compared with
 * the chart instead of the solver. Matched by the first action only (fold / call / raise / all-in).
 * ------------------------------------------------------------------------------------------- */

const CHART_GROUPS = ['all', 'rfi', 'iso', 'bb_def', 'bvb', 'vs_open', 'squeeze', 'vs_3bet'] as const;
type ChartGroupFilter = (typeof CHART_GROUPS)[number];

const CHART_GROUP_LABEL: Record<string, [string, string]> = {
  rfi: ['Опен', 'Open'],
  iso: ['Изолейт', 'Isolation'],
  bb_def: ['Защита BB', 'BB defence'],
  bvb: ['BvB', 'BvB'],
  vs_open: ['Против опена', 'Vs open'],
  squeeze: ['Сквиз', 'Squeeze'],
  vs_3bet: ['Против 3-бета', 'Vs 3-bet'],
};

/** Why a hand or a decision is outside a chart template. */
const CHART_SKIP_LABEL: Record<string, [string, string]> = {
  special: ['стрэддл / мёртвый блайнд / бомб-пот / нет SB', 'straddle / dead blind / bomb pot / no SB'],
  allin_post: ['олл-ин на блайнде или анте', 'all-in on a blind or ante'],
  players_9: ['больше 9 игроков', 'more than 9 players'],
  positions: ['не удалось определить позиции', 'positions could not be determined'],
  not_nlh: ['не NL холдем', "not NL hold'em"],
  limp_raise: ['лимп и рейз до героя', 'limp and raise before the hero'],
  format: ['спины, all-in-or-fold и флипауты', 'spins, all-in-or-fold and flipouts'],
  cold_3bet: ['3-бет до героя', '3-bet before the hero'],
  open_shove: ['опен олл-ином до героя', 'open shove before the hero'],
  '3bet_shove': ['3-бет олл-ином', '3-bet shove'],
  no_chart: ['нет чарта на эту позицию / ситуацию', 'no chart for this seat / situation'],
  no_chart_stack: ['нет чарта на этот стек', 'no chart for this stack'],
  stack_lt_7: ['стек < 7 bb', 'stack < 7 bb'],
};

const CHART_STAGES: [GtoChartStage, string, string][] = [
  ['early', 'Ранняя', 'Early'],
  ['late', 'Поздняя', 'Late'],
  ['prebubble', 'Пребабл', 'Pre-bubble'],
];

const CHART_FORMATS: [GtoChartFormats, string, string][] = [
  ['all', 'Все', 'All'],
  ['mtt', 'МТТ', 'MTT'],
  ['bounty', 'Баунти', 'Bounty'],
];

const CHART_VILLAINS: [GtoChartVillain, string, string][] = [
  ['reg', 'Рег', 'Reg'],
  ['fish', 'Фиш', 'Fish'],
];

/** Report colours by action type; the all-in has its own colour (`--a-allin`, every theme). */
const CHART_KIND_COLOR: Record<string, string> = {
  F: 'var(--a-fold)',
  X: 'var(--a-check)',
  C: 'var(--a-call)',
  R: 'var(--a-raise)',
  A: 'var(--a-allin)',
};

/** Colour of each chart action: by type; a second action of the same type in a shade of it;
 * unnamed actions (`?`) in the pack's own colour. */
function chartColors(kinds: string[], spot?: GtoChartSpot): string[] {
  const seen: Record<string, number> = {};
  return kinds.map((k, i) => {
    if (k === '?') return spot?.colors[i] || 'var(--info)';
    const base = CHART_KIND_COLOR[k] ?? 'var(--a-raise)';
    const nth = seen[k] ?? 0;
    seen[k] = nth + 1;
    if (nth === 0) return base;
    return nth % 2 === 1 ? `color-mix(in srgb, ${base} 62%, #000)` : `color-mix(in srgb, ${base} 62%, #fff)`;
  });
}

/** The pack's label of an action; the unpainted rest and unnamed actions translated. */
function chartActionLabel(label: string, kind: string, tr: Tr, rest = false): string {
  if (rest) return label === 'Check' ? tr('Чек', 'Check') : tr('Фолд', 'Fold');
  if (kind === '?') {
    const m = /(\d+)\s*$/.exec(label);
    return m ? tr(`Действие ${m[1]}`, `Action ${m[1]}`) : label;
  }
  return label;
}

/** The chart allows this action type with this hand (as the server judges "by the chart"). */
function chartAllows(kinds: string[], f: number[], kind: string): boolean {
  const sum = (pred: (k: string) => boolean) => kinds.reduce((a, k, i) => (pred(k) ? a + (f[i] ?? 0) : a), 0);
  if (sum((k) => k === kind) > 1e-6) return true;
  return kind !== 'F' && kind !== 'X' && sum((k) => k === '?') > 1e-6;
}

/** "call 50% · Фолд 50%": what the chart plays with a hand. */
function chartHandText(node: GtoNodeData | undefined, hand: string, tr: Tr): string {
  const g = node?.hands[hand];
  if (!node || !g) return '--';
  return node.kinds
    .map((k, i) => (g.f[i] > 0.001 ? `${chartActionLabel(node.actions[i], k, tr, i === 0)} ${Math.round(g.f[i] * 100)}%` : ''))
    .filter(Boolean)
    .join(' · ');
}

/** `via`: the seat the chart is drawn for, when the row is another seat judged by that chart. */
function ChartSpotLabel({
  spot,
  fallback,
  path,
  inline,
  via,
}: {
  spot?: GtoChartSpot;
  fallback: string;
  path?: string;
  inline?: boolean;
  via?: string;
}) {
  const { tr } = useI18n();
  if (!spot) return <span className="gto-spot-title">{fallback}</span>;
  const d = describeChartSpot(spot);
  const title = tr(d.title.ru, d.title.en);
  const sub = tr(d.sub.ru, d.sub.en) + (via ? tr(` · по чарту ${via}`, ` · by the ${via} chart`) : '');
  const tip = `${title}\n${sub}${path ? `\n${path}` : ''}`;
  if (inline) {
    return (
      <span className="gto-spot-inline" title={tip}>
        <span className="gto-spot-title">{title}</span>
        <span className="dim">·</span>
        <span className="gto-spot-chain">{sub}</span>
      </span>
    );
  }
  return (
    <span className="gto-spot-stack" title={tip}>
      <span className="gto-spot-title">{title}</span>
      <span className="gto-spot-chain">{sub}</span>
    </span>
  );
}

/** Off-chart share of a spot or a group, %. */
function offPct(off: number | undefined, judged: number | undefined): number | null {
  return judged && judged > 0 ? ((off ?? 0) * 100) / judged : null;
}

function ChartHandInfo({ hand, node, report }: { hand: string | null; node: GtoNodeData | undefined; report: GtoNodeReport | undefined }) {
  const { tr } = useI18n();
  if (!hand || !node) {
    return (
      <div className="gto-handinfo faint">
        {tr(
          'Наведите на руку в матрице — действия чарта, сколько раз как сыграно и сколько не по чарту',
          'Hover a hand in the matrix: the chart actions, how it was played and how often not by the chart'
        )}
      </div>
    );
  }
  const g = node.hands[hand];
  const row = report?.hands[hand];
  const n = row ? row.cnt.reduce((a, b) => a + b, 0) : 0;
  const off = row?.off_chart ?? 0;
  const colors = chartColors(node.kinds, node.chart);
  const na = node.actions.length;
  return (
    <div className="gto-handinfo">
      <div className="gto-handinfo-head">
        <CardRow cards={gtoHandCards(hand)} width={24} flat tight />
        <b>{hand}</b>
        <span className="dim gto-handinfo-text">
          {tr('Чарт: ', 'Chart: ')}
          {chartHandText(node, hand, tr)}
          {n > 0
            ? tr(
                ` · сыграно ${n} раз · не по чарту ${off} · результат ${row!.ev_bb / n >= 0 ? '+' : ''}${(row!.ev_bb / n).toFixed(2)} bb/раздачу`,
                ` · played ${n} times · not by the chart ${off} · result ${row!.ev_bb / n >= 0 ? '+' : ''}${(row!.ev_bb / n).toFixed(2)} bb/hand`
              )
            : tr(' · не сыграно', ' · not played')}
        </span>
      </div>
      <table className="pd-table gto-mini">
        <thead>
          <tr>
            <th>{tr('Действие', 'Action')}</th>
            <th className="num">{tr('Чарт', 'Chart')}</th>
            <th className="num">{tr('Сыграно', 'Played')}</th>
          </tr>
        </thead>
        <tbody>
          {node.actions.map((a, i) => {
            const k = node.kinds[i] === '?' ? 'R' : node.kinds[i];
            const cnt = row?.cnt[i] ?? 0;
            const bad = cnt > 0 && !!g && !chartAllows(node.kinds, g.f, k);
            return (
              <tr key={`${i}-${a}`}>
                <td>
                  <span className="gto-dot" style={{ background: colors[i] }} />
                  {chartActionLabel(a, node.kinds[i], tr, i === 0)}
                </td>
                <td className="num">{g ? pct(g.f[i] * 100) : '--'}</td>
                <td className="num" style={bad ? { color: 'var(--bad)', fontWeight: 700 } : undefined} title={bad ? tr('не по чарту', 'not by the chart') : undefined}>
                  {cnt > 0 ? cnt : <span className="faint">--</span>}
                </td>
              </tr>
            );
          })}
          {row && row.cnt[na] > 0 ? (
            <tr>
              <td>
                <span className="gto-dot" style={{ background: GTO_OTHER_COLOR }} />
                {tr('Нет в чарте', 'Not in the chart')}
              </td>
              <td className="num faint">--</td>
              <td className="num" style={{ color: 'var(--bad)', fontWeight: 700 }}>
                {row.cnt[na]}
              </td>
            </tr>
          ) : null}
        </tbody>
      </table>
    </div>
  );
}

function ChartReportBody({ report, template, numLocale }: { report: GtoReport; template: GtoTemplateData | null; numLocale: string }) {
  const { tr } = useI18n();
  const [selKey, setSelKey] = useState<string | null>(null);
  const [hoverHand, setHoverHand] = useState<string | null>(null);
  const [selHand, setSelHand] = useState<string | null>(null);
  const [groupFilter, setGroupFilter] = useState<ChartGroupFilter>('all');
  const [minN, setMinN] = useState(0);
  const [matrixMode, setMatrixMode] = useState<MatrixMode>('player');
  const spotsScrollRef = useRef<HTMLDivElement>(null);
  const [detailEl, setDetailEl] = useState<HTMLDivElement | null>(null);
  const [twoMats, setTwoMats] = useState(true);

  const nodeByKey = useMemo(() => {
    const m = new Map<string, GtoNodeData>();
    template?.nodes.forEach((n) => m.set(n.key, n));
    return m;
  }, [template]);

  const groupsPresent = useMemo(() => {
    const have = new Set(report.nodes.map((n) => n.group as string));
    return CHART_GROUPS.filter((g) => g === 'all' || have.has(g));
  }, [report]);

  const rows = useMemo(
    () => report.nodes.filter((n) => (groupFilter === 'all' || (n.group as string) === groupFilter) && n.n >= minN),
    [report, groupFilter, minN]
  );

  useEffect(() => {
    if ((!selKey || !report.nodes.some((n) => n.key === selKey)) && rows.length > 0) setSelKey(rows[0].key);
  }, [rows, selKey, report]);

  useEffect(() => {
    if (!detailEl) return;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width ?? 0;
      if (w > 0) setTwoMats(w >= GTO_TWO_MATS_MIN_W);
    });
    ro.observe(detailEl);
    return () => ro.disconnect();
  }, [detailEl]);

  useEffect(() => {
    spotsScrollRef.current?.querySelector('tr.gto-row-sel')?.scrollIntoView({ block: 'nearest' });
  }, [selKey, rows]);

  const selReport = report.nodes.find((n) => n.key === selKey);
  // A row can be a seat judged by another seat's chart (`chart_key` names the template node).
  const selNode = selReport ? nodeByKey.get(selReport.chart_key ?? selReport.key) : undefined;
  const shownHand = hoverHand ?? selHand;
  const rightMode: MatrixMode = matrixMode === 'gto' ? 'player' : matrixMode;
  const selColors = selReport ? chartColors(selReport.kinds, selNode?.chart ?? selReport.spot) : [];
  // Hands of another format are the user's own choice (the Format switch), not "outside the template".
  const switchedOff = report.skipped.format_switch ?? 0;
  const handsInFormat = report.hands_scanned - switchedOff;
  const skippedTotal = Object.values(report.skipped).reduce((a, b) => a + b, 0) - switchedOff;
  const reasons = [...Object.entries(report.skipped), ...Object.entries(report.off_reasons ?? {})]
    .filter(([k]) => k !== 'format_switch')
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `${CHART_SKIP_LABEL[k] ? tr(CHART_SKIP_LABEL[k][0], CHART_SKIP_LABEL[k][1]) : k}: ${v.toLocaleString(numLocale)}`)
    .join('\n');
  const totalOff = offPct(report.off_chart_total, report.judged_total);
  const stageTxt = CHART_STAGES.find((s) => s[0] === report.stage);
  const villainTxt = CHART_VILLAINS.find((s) => s[0] === report.villain);
  const groupName = (g: string) => (CHART_GROUP_LABEL[g] ? tr(CHART_GROUP_LABEL[g][0], CHART_GROUP_LABEL[g][1]) : g);
  const actionTxt = (n: GtoNodeReport, i: number) => chartActionLabel(n.actions[i], n.kinds[i], tr, i === 0);

  const pickLeak = (key: string, hand: string) => {
    setSelKey(key);
    setSelHand(hand);
    const target = report.nodes.find((x) => x.key === key);
    if (target && !((groupFilter === 'all' || (target.group as string) === groupFilter) && target.n >= minN)) {
      setGroupFilter('all');
      setMinN(0);
    }
  };

  return (
    <>
      <div className="pd-sess-kpis">
        <div className="kpi">
          <span>{tr('Решений в шаблоне', 'Decisions in the template')}</span>
          <b>{(report.decisions - report.off_template).toLocaleString(numLocale)}</b>
          <i>
            {tr(
              `в ${report.hands_matched.toLocaleString(numLocale)} из ${handsInFormat.toLocaleString(numLocale)} раздач`,
              `in ${report.hands_matched.toLocaleString(numLocale)} of ${handsInFormat.toLocaleString(numLocale)} hands`
            )}
          </i>
        </div>
        <div className="kpi" title={reasons}>
          <span>{tr('Вне шаблона', 'Off template')}</span>
          <b>{(report.off_template + skippedTotal).toLocaleString(numLocale)}</b>
          <i>{tr('нет чарта, стек < 7 bb, 3-бет до героя… (наведите)', 'no chart, stack < 7 bb, 3-bet before… (hover)')}</i>
        </div>
        <div className="kpi">
          <span>{tr('Не по чарту', 'Not by the chart')}</span>
          <b className={totalOff && totalOff > 0 ? 'neg-val' : undefined}>{pct(totalOff, 1)}</b>
          <i>
            {tr(
              `${(report.off_chart_total ?? 0).toLocaleString(numLocale)} решений из ${(report.judged_total ?? 0).toLocaleString(numLocale)} с картами`,
              `${(report.off_chart_total ?? 0).toLocaleString(numLocale)} of ${(report.judged_total ?? 0).toLocaleString(numLocale)} decisions with cards`
            )}
          </i>
        </div>
        {report.groups.map((g) => {
          const gp = offPct(g.off_chart, g.judged);
          return (
            <div key={g.group} className="kpi" title={tr(`чарт: агрессия ${g.gto_raise_pct.toFixed(1)}%, игрок ${g.raise_pct.toFixed(1)}%`, `chart: aggression ${g.gto_raise_pct.toFixed(1)}%, player ${g.raise_pct.toFixed(1)}%`)}>
              <span>
                {groupName(g.group)} · {tr('не по чарту', 'not by chart')}
              </span>
              <b className={gp && gp > 0 ? 'neg-val' : undefined}>{pct(gp, 1)}</b>
              <i>
                {(g.off_chart ?? 0).toLocaleString(numLocale)} / {g.n.toLocaleString(numLocale)} {tr('решений', 'decisions')}
              </i>
            </div>
          );
        })}
      </div>

      <div className="gto-main">
        <div className="gto-left">
          <div className="pd-panel gto-panel gto-panel-spots">
            <div className="gto-panel-head">
              <span className="ins-sec-title">{tr('Споты', 'Spots')}</span>
              <div className="pd-seg" role="group" aria-label={tr('Сценарий', 'Scenario')}>
                {groupsPresent.map((g) => (
                  <button key={g} type="button" aria-pressed={groupFilter === g} onClick={() => setGroupFilter(g)}>
                    {g === 'all' ? tr('Все', 'All') : groupName(g)}
                  </button>
                ))}
              </div>
              <label className="gto-minn">
                {tr('от', 'from')}
                <select className="pd-select" value={minN} onChange={(e) => setMinN(Number(e.target.value))}>
                  {[0, 5, 15, 50].map((v) => (
                    <option key={v} value={v}>
                      {v}
                    </option>
                  ))}
                </select>
                {tr('решений', 'decisions')}
              </label>
            </div>
            <div className="gto-table-scroll" ref={spotsScrollRef}>
              <table className="pd-table gto-table">
                <thead>
                  <tr>
                    <th>{tr('Поз.', 'Pos.')}</th>
                    <th>{tr('Спот', 'Spot')}</th>
                    <th className="num">{tr('Раз', 'Times')}</th>
                    <th>{tr('Частоты', 'Frequencies')}</th>
                    <th>{tr('Стиль', 'Style')}</th>
                    <th className="num" title={tr('Решений не по чарту: доля от решений с картами и число', 'Decisions not by the chart: share of decisions with cards and count')}>
                      {tr('Не по чарту', 'Not by chart')}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((n) => {
                    const colors = chartColors(n.kinds, nodeByKey.get(n.chart_key ?? n.key)?.chart ?? n.spot);
                    const na = n.actions.length;
                    const chartTip = n.actions.map((_, i) => `${actionTxt(n, i)} ${pct(n.gto_mix[i], 1)}`).join(' · ');
                    const playerTip =
                      n.actions.map((_, i) => `${actionTxt(n, i)} ${pct(n.player_mix[i], 1)}`).join(' · ') +
                      (n.player_mix[na] > 0 ? ` · ${tr('нет в чарте', 'not in the chart')} ${pct(n.player_mix[na], 1)}` : '');
                    const p = offPct(n.off_chart, n.judged);
                    return (
                      <tr
                        key={n.key}
                        className={`clickable${n.key === selKey ? ' gto-row-sel' : ''}`}
                        onClick={() => {
                          setSelKey(n.key);
                          setSelHand(null);
                        }}
                      >
                        <td>
                          <PosBadge pos={n.hero} />
                        </td>
                        <td className="gto-spot">
                          <ChartSpotLabel
                            spot={nodeByKey.get(n.chart_key ?? n.key)?.chart ?? n.spot}
                            fallback={n.name}
                            path={`${n.path} / ${n.name}`}
                            via={n.chart_hero}
                          />
                        </td>
                        <td className="num">{n.n}</td>
                        <td title={`${tr('Чарт', 'Chart')}: ${chartTip}\n${tr('Игрок', 'Player')}: ${playerTip}`}>
                          <span className="gto-freq">
                            <span className="gto-flbl">{tr('чарт', 'chart')}</span>
                            <MixBar mix={n.gto_mix} colors={colors} />
                            <span className="gto-flbl">{tr('игрок', 'player')}</span>
                            <MixBar mix={n.player_mix.slice(0, na)} colors={colors} other={n.player_mix[na]} />
                          </span>
                        </td>
                        <td>
                          <StyleBadge style={n.style} chart />
                        </td>
                        <td className="num">
                          {(n.off_chart ?? 0) > 0 ? (
                            <span className="neg-val">
                              {pct(p, 0)} <small className="faint">· {n.off_chart}</small>
                            </span>
                          ) : (
                            <span className="faint">{n.judged ? '0%' : '--'}</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>

          {report.leaks.length > 0 ? (
            <div className="pd-panel gto-panel gto-panel-leaks">
              <div className="gto-panel-head">
                <span className="ins-sec-title">{tr('Самые частые отклонения', 'Most frequent deviations')}</span>
                <span className="faint gto-panel-hint">{tr('по числу решений не по чарту · клик — открыть спот', 'by decisions not by the chart · click opens the spot')}</span>
              </div>
              <div className="gto-table-scroll">
                <table className="pd-table gto-table">
                  <thead>
                    <tr>
                      <th>{tr('Поз.', 'Pos.')}</th>
                      <th>{tr('Спот', 'Spot')}</th>
                      <th>{tr('Рука', 'Hand')}</th>
                      <th className="num">{tr('Раз', 'Times')}</th>
                      <th>{tr('Сыграно', 'Played')}</th>
                      <th>{tr('По чарту', 'Chart')}</th>
                      <th className="num">{tr('Не по чарту', 'Not by chart')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {report.leaks.map((l) => {
                      const nd = nodeByKey.get(l.chart_key ?? l.key);
                      const nr = report.nodes.find((x) => x.key === l.key);
                      const pi = nd ? nd.actions.indexOf(l.played) : -1;
                      return (
                        <tr
                          key={`${l.key}|${l.hand}`}
                          className={`clickable${l.key === selKey && l.hand === selHand ? ' gto-row-sel' : ''}`}
                          onClick={() => pickLeak(l.key, l.hand)}
                        >
                          <td>
                            <PosBadge pos={nr?.hero ?? l.spot.split(' / ')[0]} />
                          </td>
                          <td className="gto-spot">
                            <ChartSpotLabel
                              spot={nd?.chart ?? nr?.spot}
                              fallback={l.spot}
                              path={nr ? `${nr.path} / ${nr.name}` : undefined}
                              via={nr?.chart_hero}
                            />
                          </td>
                          <td>
                            <span className="gto-hand">
                              <CardRow cards={gtoHandCards(l.hand)} width={19} flat tight />
                              <b>{l.hand}</b>
                            </span>
                          </td>
                          <td className="num">{l.n}</td>
                          <td>{nd && pi >= 0 ? chartActionLabel(l.played, nd.kinds[pi], tr, pi === 0) : tr('нет в чарте', 'not in the chart')}</td>
                          <td className="gto-chart-hand">{chartHandText(nd, l.hand, tr)}</td>
                          <td className="num neg-val" style={{ fontWeight: 700 }}>
                            {l.off_chart ?? 0}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          ) : null}
        </div>

        <div className="pd-panel gto-panel gto-detail" ref={setDetailEl}>
          {selReport ? (
            <>
              <div className="ins-sec-head gto-detail-head">
                <span className="ins-sec-title gto-detail-title">
                  <PosBadge pos={selReport.hero} />
                  <ChartSpotLabel
                    spot={selNode?.chart ?? selReport.spot}
                    fallback={selReport.name}
                    path={`${selReport.path} / ${selReport.name}`}
                    via={selReport.chart_hero}
                    inline
                  />
                  <span className="dim" style={{ fontWeight: 500 }}>
                    · {selReport.n} {tr('решений', 'decisions')}
                    {(selReport.off_chart ?? 0) > 0
                      ? tr(` · не по чарту ${selReport.off_chart}`, ` · not by the chart ${selReport.off_chart}`)
                      : ''}
                  </span>
                </span>
                <StyleBadge style={selReport.style} chart />
              </div>
              <div className="gto-legend">
                {selReport.actions.map((a, i) => (
                  <span key={`${i}-${a}`}>
                    <span className="gto-dot" style={{ background: selColors[i] }} />
                    {actionTxt(selReport, i)} <b>{pct(selReport.player_mix[i], 1)}</b>
                    <small className="faint">
                      {' '}
                      {tr('чарт', 'chart')} {pct(selReport.gto_mix[i], 1)}
                    </small>
                  </span>
                ))}
                {selReport.player_mix[selReport.actions.length] > 0 ? (
                  <span>
                    <span className="gto-dot" style={{ background: GTO_OTHER_COLOR }} />
                    {tr('Нет в чарте', 'Not in the chart')} <b>{pct(selReport.player_mix[selReport.actions.length], 1)}</b>
                  </span>
                ) : null}
              </div>
              <div className={`gto-mats${twoMats ? '' : ' is-single'}`}>
                <div className="gto-mats-row">
                  {twoMats ? (
                    <div className="gto-mcol">
                      <div className="gto-mhead">
                        <span className="gto-mtitle">{tr('Чарт', 'Chart')}</span>
                        <span className="dim gto-msub">{matrixCaption('gto', selReport, tr, true)}</span>
                      </div>
                      <div className="gto-mgrid">
                        <GtoMatrix
                          node={selNode}
                          report={selReport}
                          mode="gto"
                          selectedHand={selHand}
                          hoverHand={hoverHand}
                          onHover={setHoverHand}
                          onSelect={setSelHand}
                          chart
                        />
                      </div>
                      <ChartKindLegend />
                    </div>
                  ) : null}
                  <div className="gto-mcol">
                    <div className="gto-mhead">
                      {twoMats ? <span className="gto-mtitle">{matrixTitle(rightMode, tr, true)}</span> : null}
                      <span className="dim gto-msub">{matrixCaption(twoMats ? rightMode : matrixMode, selReport, tr, true)}</span>
                      <div className="pd-seg gto-mseg" role="group" aria-label={tr('Матрица', 'Matrix')}>
                        {!twoMats ? (
                          <button type="button" aria-pressed={matrixMode === 'gto'} onClick={() => setMatrixMode('gto')}>
                            {tr('Чарт', 'Chart')}
                          </button>
                        ) : null}
                        <button type="button" aria-pressed={(twoMats ? rightMode : matrixMode) === 'player'} onClick={() => setMatrixMode('player')}>
                          {tr('Сыграно', 'Played')}
                        </button>
                        <button
                          type="button"
                          aria-pressed={(twoMats ? rightMode : matrixMode) === 'all'}
                          onClick={() => setMatrixMode('all')}
                          title={tr('В каждой ячейке: слева чарт, справа сыграно', 'Each cell: the chart on the left, played on the right')}
                        >
                          {twoMats ? tr('Наложение', 'Overlay') : tr('Все', 'All')}
                        </button>
                        <button
                          type="button"
                          aria-pressed={(twoMats ? rightMode : matrixMode) === 'ev'}
                          onClick={() => setMatrixMode('ev')}
                          title={tr('Средний результат сыгранных рук в bb (олл-ины по EV)', 'Mean result of played hands in bb (all-ins at EV)')}
                        >
                          EV
                        </button>
                      </div>
                    </div>
                    <div className="gto-mgrid">
                      <GtoMatrix
                        node={selNode}
                        report={selReport}
                        mode={twoMats ? rightMode : matrixMode}
                        selectedHand={selHand}
                        hoverHand={hoverHand}
                        onHover={setHoverHand}
                        onSelect={setSelHand}
                        chart
                      />
                    </div>
                    <div className="gto-mfoot-wrap">
                      {!twoMats && matrixMode === 'gto' ? <ChartKindLegend /> : matrixFooter(twoMats ? rightMode : matrixMode, tr, true)}
                    </div>
                  </div>
                </div>
              </div>
              <ChartHandInfo hand={shownHand} node={selNode} report={selReport} />
            </>
          ) : (
            <div className="gto-empty">{tr('Выберите спот в таблице.', 'Pick a spot in the table.')}</div>
          )}
        </div>
      </div>

      <div
        className="gto-foot"
        title={tr(
          `Чарты: ${report.template_name} · ${Math.round(report.eval_ms)} мс. Стадия: ${stageTxt ? stageTxt[1] : '--'}, оппонент: ${villainTxt ? villainTxt[1] : '--'}. Сравнивается только первое действие (фолд / колл / рейз / олл-ин — рейз от половины стека); подписи пака вроде «R-4BET» или «3 bet-fold» — инструкция на дальнейшую игру, она не проверяется. «Не по чарту» — действие, которого в ячейке чарта нет (в смешанной ячейке подходит любое из её действий, фолд — если сумма частот < 100%). Стек — эффективный, в bb. Стиль: синий — нит/пассив, жёлтый — около чарта, красный — агро, зелёный — супер-агро, серый — меньше 15 решений.`,
          `Charts: ${report.template_name} · ${Math.round(report.eval_ms)} ms. Stage: ${stageTxt ? stageTxt[2] : '--'}, villain: ${villainTxt ? villainTxt[2] : '--'}. Only the first action is compared (fold / call / raise / all-in, a raise of half the stack or more); pack labels like "R-4BET" or "3 bet-fold" are instructions for later play and are not checked. "Not by the chart": an action the chart cell does not have (in a mixed cell any of its actions fits, a fold when the frequencies add up to less than 100%). Stack: effective, in bb. Style: blue nit/passive, yellow near the chart, red aggro, green super aggro, grey fewer than 15 decisions.`
        )}
      >
        {tr(
          `Чарты: ${report.template_name} · ${Math.round(report.eval_ms)} мс · стадия ${stageTxt ? stageTxt[1].toLowerCase() : '--'} · против ${villainTxt?.[0] === 'fish' ? 'фиша' : 'рега'} · сравнивается первое действие · пояснения — при наведении`,
          `Charts: ${report.template_name} · ${Math.round(report.eval_ms)} ms · ${stageTxt ? stageTxt[2].toLowerCase() : '--'} stage · vs ${villainTxt?.[0] ?? 'reg'} · the first action is compared · hover for details`
        )}
      </div>
    </>
  );
}

/** Colours of the chart matrix by action type. */
function ChartKindLegend() {
  const { tr } = useI18n();
  const items: [string, string, string][] = [
    ['C', 'колл / лимп', 'call / limp'],
    ['R', 'рейз', 'raise'],
    ['A', 'олл-ин', 'all-in'],
    ['X', 'чек', 'check'],
  ];
  return (
    <div className="matrix-footer gto-mfoot">
      <span className="gto-legend-row">
        {items.map(([k, ru, en]) => (
          <span key={k} className="gto-kind-key">
            <span className="gto-dot" style={{ background: CHART_KIND_COLOR[k] }} />
            {tr(ru, en)}
          </span>
        ))}
        <span className="faint">{tr('пусто — фолд', 'empty: fold')}</span>
      </span>
    </div>
  );
}

export function GtoView({ visible, dbLoaded, dbKey, subject, subjectLabel, filter }: GtoViewProps) {
  const { tr, isEn } = useI18n();
  const numLocale = isEn ? 'en-US' : 'ru-RU';
  const [templates, setTemplates] = useState<GtoTemplatesResponse | null>(null);
  const [template, setTemplate] = useState<GtoTemplateData | null>(null);
  const [report, setReport] = useState<GtoReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selKey, setSelKey] = useState<string | null>(null);
  const [hoverHand, setHoverHand] = useState<string | null>(null);
  const [selHand, setSelHand] = useState<string | null>(null);
  const [groupFilter, setGroupFilter] = useState<(typeof GROUPS)[number]>('all');
  const [minN, setMinN] = useState(0);
  const [matrixMode, setMatrixMode] = useState<MatrixMode>('player');
  const fileRef = useRef<HTMLInputElement>(null);
  const spotsScrollRef = useRef<HTMLDivElement>(null);
  const [detailEl, setDetailEl] = useState<HTMLDivElement | null>(null);
  // Two matrices side by side only when the right column is wide enough for cells of >= 34 px.
  const [twoMats, setTwoMats] = useState(true);
  const reqRef = useRef<AbortController | null>(null);
  // Chart templates: stage and villain type of the report; charts the last import could not read.
  const [chartStage, setChartStage] = useState<GtoChartStage>('early');
  const [chartVillain, setChartVillain] = useState<GtoChartVillain>('reg');
  const [chartFormats, setChartFormats] = useState<GtoChartFormats>('all');
  const [importNote, setImportNote] = useState<string[] | null>(null);

  const loadTemplates = useCallback(async () => {
    try {
      setTemplates(await api.gtoTemplates());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    if (visible && !templates) void loadTemplates();
  }, [visible, templates, loadTemplates]);

  const activeId = templates?.active ?? null;
  const activeKind = templates?.templates.find((t) => t.id === activeId)?.kind ?? 'gto';
  const isChartTpl = activeKind === 'chart';
  useEffect(() => {
    if (!activeId) {
      setTemplate(null);
      return;
    }
    if (template?.id === activeId) return;
    let alive = true;
    api
      .gtoTemplate(activeId)
      .then((t) => alive && setTemplate(t))
      .catch((e) => alive && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      alive = false;
    };
  }, [activeId, template?.id]);

  const subjectKey = JSON.stringify(subject);
  const filterKey = JSON.stringify(filter);
  const runReport = useCallback(async () => {
    if (!dbLoaded || !activeId) return;
    if (subject.kind !== 'player' && subject.kind !== 'alias') {
      setReport(null);
      setError(tr('Выберите игрока или алиас (вверху), а не пул.', 'Pick a player or an alias (at the top), not the pool.'));
      return;
    }
    reqRef.current?.abort();
    const ac = new AbortController();
    reqRef.current = ac;
    setLoading(true);
    setError(null);
    try {
      const r = await api.gtoReport(
        subject,
        filter,
        ac.signal,
        isChartTpl ? { stage: chartStage, villain: chartVillain, formats: chartFormats } : undefined
      );
      if (!ac.signal.aborted) setReport(r);
    } catch (e) {
      if (!ac.signal.aborted) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (!ac.signal.aborted) setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dbLoaded, activeId, subjectKey, filterKey, dbKey, isChartTpl, chartStage, chartVillain, chartFormats]);

  useEffect(() => {
    if (visible) void runReport();
  }, [visible, runReport]);

  const onFile = async (ev: React.ChangeEvent<HTMLInputElement>) => {
    const f = ev.target.files?.[0];
    ev.target.value = '';
    if (!f) return;
    setError(null);
    try {
      const buf = new Uint8Array(await f.arrayBuffer());
      let bin = '';
      for (let i = 0; i < buf.length; i += 0x8000) {
        bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
      }
      const res = await api.gtoImportTemplate(f.name, btoa(bin));
      setImportNote(res.imported && res.imported.unrecognized.length > 0 ? res.imported.unrecognized : null);
      if ((res.imported?.kind ?? 'gto') !== activeKind) setReport(null);
      setTemplates(res);
      setTemplate(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const onActivate = async (id: string) => {
    try {
      const res = await api.gtoActivateTemplate(id);
      // The other kind of template: the old report would be drawn with the wrong layout.
      if ((res.templates.find((t) => t.id === id)?.kind ?? 'gto') !== activeKind) setReport(null);
      setImportNote(null);
      setTemplates(res);
      setTemplate(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const onDelete = async () => {
    if (!activeId) return;
    const meta = templates?.templates.find((t) => t.id === activeId);
    const tplName = meta?.name ?? activeId;
    if (
      !window.confirm(
        tr(
          `Удалить шаблон «${tplName}» из трекера? Сам файл .fbrange2 останется.`,
          `Remove the template "${tplName}" from the tracker? The .fbrange2 file itself stays.`
        )
      )
    )
      return;
    try {
      setTemplates(await api.gtoDeleteTemplate(activeId));
      setTemplate(null);
      setReport(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const nodeByKey = useMemo(() => {
    const m = new Map<string, GtoNodeData>();
    template?.nodes.forEach((n) => m.set(n.key, n));
    return m;
  }, [template]);

  const rows = useMemo(() => {
    const list = report?.nodes ?? [];
    return list.filter((n) => (groupFilter === 'all' || n.group === groupFilter) && n.n >= minN);
  }, [report, groupFilter, minN]);

  useEffect(() => {
    if (!selKey && rows.length > 0) setSelKey(rows[0].key);
  }, [rows, selKey]);

  const selReport = report?.nodes.find((n) => n.key === selKey);
  const selNode = selKey ? nodeByKey.get(selKey) : undefined;
  const shownHand = hoverHand ?? selHand;
  const rightMode: MatrixMode = matrixMode === 'gto' ? 'player' : matrixMode;

  useEffect(() => {
    if (!detailEl) return;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width ?? 0;
      if (w > 0) setTwoMats(w >= GTO_TWO_MATS_MIN_W);
    });
    ro.observe(detailEl);
    return () => ro.disconnect();
  }, [detailEl]);

  // Keep the selected spot row visible (selection from the deviations table or the keyboard).
  useEffect(() => {
    spotsScrollRef.current?.querySelector('tr.gto-row-sel')?.scrollIntoView({ block: 'nearest' });
  }, [selKey, rows]);
  const selColors = selReport ? nodeColors(selReport.kinds, selReport.gto_sizes) : [];
  const skippedTotal = report ? Object.values(report.skipped).reduce((a, b) => a + b, 0) : 0;

  if (!dbLoaded) {
    return <div className="gto-view gto-empty">{tr('Откройте базу.', 'Open a database.')}</div>;
  }

  return (
    <div className="gto-view">
      <div className="gto-toolbar">
        <span className="gto-title">{tr('GTO префлоп', 'GTO preflop')}</span>
        <select
          className="pd-select"
          value={activeId ?? ''}
          onChange={(e) => void onActivate(e.target.value)}
          disabled={!templates || templates.templates.length === 0}
        >
          {templates?.templates.length ? null : <option value="">{tr('Шаблонов нет', 'No templates')}</option>}
          {templates?.templates.map((t) => (
            <option key={t.id} value={t.id}>
              {t.kind === 'chart'
                ? `${tr('Чарты', 'Charts')} · ${t.name} (${t.nodes} ${tr('чартов', 'charts')})`
                : `GTO · ${t.name} (${t.nodes} ${tr('спотов', 'spots')})`}
            </option>
          ))}
        </select>
        <button type="button" className="pd-btn" onClick={() => fileRef.current?.click()}>
          <Upload size={14} /> {tr('Загрузить .fbrange2', 'Load .fbrange2')}
        </button>
        <input ref={fileRef} type="file" accept=".fbrange2,.fbrange" hidden onChange={onFile} />
        {activeId ? (
          <button type="button" className="pd-btn icon-only" onClick={() => void onDelete()} title={tr('Удалить шаблон', 'Remove template')}>
            <Trash2 size={14} />
          </button>
        ) : null}
        {isChartTpl && template?.kind === 'chart' && (template.stages?.length ?? 0) > 0 ? (
          <span className="gto-chart-param">
            {tr('Стадия:', 'Stage:')}
            <span className="pd-seg" role="group" aria-label={tr('Стадия турнира', 'Tournament stage')}>
              {CHART_STAGES.filter(([k]) => template.stages!.includes(k)).map(([k, ru, en]) => (
                <button key={k} type="button" aria-pressed={chartStage === k} onClick={() => setChartStage(k)}>
                  {tr(ru, en)}
                </button>
              ))}
            </span>
          </span>
        ) : null}
        {isChartTpl && template?.kind === 'chart' && (template.villains?.length ?? 0) > 0 ? (
          <span className="gto-chart-param">
            {tr('Оппонент:', 'Villain:')}
            <span className="pd-seg" role="group" aria-label={tr('Тип оппонента', 'Villain type')}>
              {CHART_VILLAINS.filter(([k]) => template.villains!.includes(k)).map(([k, ru, en]) => (
                <button key={k} type="button" aria-pressed={chartVillain === k} onClick={() => setChartVillain(k)}>
                  {tr(ru, en)}
                </button>
              ))}
            </span>
          </span>
        ) : null}
        {isChartTpl && template?.kind === 'chart' ? (
          <span className="gto-chart-param">
            {tr('Формат:', 'Format:')}
            <span className="pd-seg" role="group" aria-label={tr('Формат турниров', 'Tournament format')}>
              {CHART_FORMATS.map(([k, ru, en]) => {
                const fn = report?.template_kind === 'chart' ? report.formats_n : undefined;
                const cnt = fn ? (k === 'all' ? Object.values(fn).reduce((a, b) => a + b, 0) : (fn[k] ?? 0)) : null;
                const what =
                  k === 'all'
                    ? tr('Все форматы, кроме спинов', 'Every format but spins')
                    : k === 'mtt'
                      ? tr('Обычные турниры', 'Regular tournaments')
                      : tr('PKO и mystery bounty', 'PKO and mystery bounty');
                return (
                  <button
                    key={k}
                    type="button"
                    aria-pressed={chartFormats === k}
                    onClick={() => setChartFormats(k)}
                    title={cnt != null ? `${what} · ${cnt.toLocaleString(numLocale)} ${tr('раздач', 'hands')}` : what}
                  >
                    {tr(ru, en)}
                  </button>
                );
              })}
            </span>
          </span>
        ) : null}
        <span className="gto-subject">{subjectLabel}</span>
        <button type="button" className="pd-btn" onClick={() => void runReport()} disabled={loading}>
          <RefreshCw size={14} className={loading ? 'spin' : undefined} /> {loading ? tr('Считаю…', 'Computing…') : tr('Обновить', 'Refresh')}
        </button>
      </div>

      {error ? <div className="gto-error">{error}</div> : null}
      {importNote ? (
        <div className="gto-import-note">
          <div className="gto-import-note-head">
            <b>
              {tr(
                `Не распознано чартов: ${importNote.length} — в отчёт они не попадут`,
                `Charts not recognised: ${importNote.length}; they are left out of the report`
              )}
            </b>
            <button type="button" className="pd-btn" onClick={() => setImportNote(null)}>
              {tr('Скрыть', 'Hide')}
            </button>
          </div>
          <ul>
            {importNote.map((u) => (
              <li key={u}>{u}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {!activeId ? (
        <div className="gto-empty">
          {tr(
            'Загрузите шаблон FreeBetRange (.fbrange2): GTO-пак (6-max кэш, с данными солвера) или пак рисованных чартов (например, МТТ-чарты фонда). Раздачи сопоставляются со спотами шаблона по типу действия (фолд / колл / рейз), размер ставки показывается отдельно.',
            'Load a FreeBetRange template (.fbrange2): a GTO pack (6-max cash, with solver data) or a pack of hand-drawn charts (e.g. MTT charts). Hands are matched to the template spots by action type (fold / call / raise); the bet size is shown separately.'
          )}
        </div>
      ) : null}

      {report && report.template_kind === 'chart' ? (
        <ChartReportBody key={report.template_id} report={report} template={template?.id === report.template_id ? template : null} numLocale={numLocale} />
      ) : report ? (
        <>
          <div className="pd-sess-kpis">
            <div className="kpi">
              <span>{tr('Решений в шаблоне', 'Decisions in the template')}</span>
              <b>{(report.decisions - report.off_template).toLocaleString(numLocale)}</b>
              <i>
                {tr(
                  `в ${report.hands_matched.toLocaleString(numLocale)} из ${report.hands_scanned.toLocaleString(numLocale)} раздач`,
                  `in ${report.hands_matched.toLocaleString(numLocale)} of ${report.hands_scanned.toLocaleString(numLocale)} hands`
                )}
              </i>
            </div>
            <div
              className="kpi"
              title={Object.entries(report.skipped)
                .map(([k, v]) => `${SKIP_LABEL[k] ? tr(SKIP_LABEL[k][0], SKIP_LABEL[k][1]) : k}: ${v}`)
                .join('\n')}
            >
              <span>{tr('Вне шаблона', 'Off template')}</span>
              <b>{(report.off_template + skippedTotal).toLocaleString(numLocale)}</b>
              <i>{tr('лимпы, коллы, мало игроков…', 'limps, calls, few players…')}</i>
            </div>
            <div className="kpi">
              <span>{tr('Потери EV', 'EV loss')}</span>
              <b className="neg-val">−{report.ev_loss_total.toFixed(1)} bb</b>
              <i>
                {report.hands_matched > 0 ? ((report.ev_loss_total * 100) / report.hands_matched).toFixed(2) : '--'} bb/100
              </i>
            </div>
            {report.groups.map((g) => (
              <div key={g.group} className="kpi" style={{ borderColor: GTO_STYLE[g.style].color }}>
                <span>
                  {tr(GTO_GROUP_RU[g.group], GTO_GROUP_EN[g.group])} · {tr('рейз', 'raise')}
                </span>
                <b style={{ color: GTO_STYLE[g.style].color }}>
                  {g.raise_pct.toFixed(1)}% <small className="faint">/ {g.gto_raise_pct.toFixed(1)}%</small>
                </b>
                <i>
                  {tr(GTO_STYLE[g.style].ru, GTO_STYLE[g.style].en)} · {g.n} {tr('решений', 'decisions')}
                </i>
              </div>
            ))}
          </div>

          <div className="gto-main">
            <div className="gto-left">
              <div className="pd-panel gto-panel gto-panel-spots">
                <div className="gto-panel-head">
                  <span className="ins-sec-title">{tr('Споты', 'Spots')}</span>
                  <div className="pd-seg" role="group" aria-label={tr('Группа спотов', 'Spot group')}>
                    {GROUPS.map((g) => (
                      <button key={g} type="button" aria-pressed={groupFilter === g} onClick={() => setGroupFilter(g)}>
                        {g === 'all' ? tr('Все', 'All') : tr(GTO_GROUP_RU[g], GTO_GROUP_EN[g])}
                      </button>
                    ))}
                  </div>
                  <label className="gto-minn">
                    {tr('от', 'from')}
                    <select className="pd-select" value={minN} onChange={(e) => setMinN(Number(e.target.value))}>
                      {[0, 5, 15, 50].map((v) => (
                        <option key={v} value={v}>
                          {v}
                        </option>
                      ))}
                    </select>
                    {tr('решений', 'decisions')}
                  </label>
                </div>
                <div className="gto-table-scroll" ref={spotsScrollRef}>
                  <table className="pd-table gto-table">
                    <thead>
                      <tr>
                        <th>{tr('Поз.', 'Pos.')}</th>
                        <th>{tr('Спот', 'Spot')}</th>
                        <th className="num">{tr('Раз', 'Times')}</th>
                        <th>{tr('Частоты', 'Frequencies')}</th>
                        <th>{tr('Стиль', 'Style')}</th>
                        <th className="num">{tr('Размер', 'Size')}</th>
                        <th className="num">EV −bb</th>
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((n) => {
                        const colors = nodeColors(n.kinds, n.gto_sizes);
                        const ri = n.kinds.indexOf('R');
                        const gSize = ri >= 0 ? n.gto_sizes[ri] : null;
                        const sizeOff =
                          n.avg_size_bb != null && gSize ? Math.abs(n.avg_size_bb / gSize - 1) > 0.2 : false;
                        const gtoTip = n.actions.map((a, i) => `${a} ${pct(n.gto_mix[i], 1)}`).join(' · ');
                        const playerTip =
                          n.actions.map((a, i) => `${a} ${pct(n.player_mix[i], 1)}`).join(' · ') +
                          (n.player_mix[n.actions.length] > 0
                            ? ` · ${tr('вне шаблона', 'off template')} ${pct(n.player_mix[n.actions.length], 1)}`
                            : '');
                        return (
                          <tr
                            key={n.key}
                            className={`clickable${n.key === selKey ? ' gto-row-sel' : ''}`}
                            onClick={() => {
                              setSelKey(n.key);
                              setSelHand(null);
                            }}
                          >
                            <td>
                              <PosBadge pos={n.hero} />
                            </td>
                            <td className="gto-spot">
                              <SpotLabel hero={n.hero} node={nodeByKey.get(n.key)} fallback={n.name} />
                            </td>
                            <td className="num">{n.n}</td>
                            <td title={`GTO: ${gtoTip}\n${tr('Игрок', 'Player')}: ${playerTip}`}>
                              <span className="gto-freq">
                                <span className="gto-flbl">GTO</span>
                                <MixBar mix={n.gto_mix} colors={colors} />
                                <span className="gto-flbl">{tr('игрок', 'player')}</span>
                                <MixBar
                                  mix={n.player_mix.slice(0, n.actions.length)}
                                  colors={colors}
                                  other={n.player_mix[n.actions.length]}
                                />
                              </span>
                            </td>
                            <td>
                              <StyleBadge style={n.style} />
                            </td>
                            <td
                              className="num"
                              style={sizeOff ? { color: 'var(--warn)', fontWeight: 700 } : undefined}
                              title={gSize ? `${tr('в шаблоне', 'in the template')} ${gSize} bb` : undefined}
                            >
                              {n.avg_size_bb != null ? n.avg_size_bb.toFixed(1) : <span className="faint">--</span>}
                              {gSize ? <small className="faint"> /{gSize}</small> : null}
                            </td>
                            <td className="num">
                              {n.ev_loss > 0.005 ? (
                                <span className="neg-val">{n.ev_loss.toFixed(1)}</span>
                              ) : (
                                <span className="faint">--</span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>

              {report.leaks.length > 0 ? (
                <div className="pd-panel gto-panel gto-panel-leaks">
                  <div className="gto-panel-head">
                    <span className="ins-sec-title">{tr('Самые дорогие отклонения', 'Costliest deviations')}</span>
                    <span className="faint gto-panel-hint">
                      {tr('по EV солвера, bb · клик — открыть спот', 'by solver EV, bb · click opens the spot')}
                    </span>
                  </div>
                  <div className="gto-table-scroll">
                    <table className="pd-table gto-table">
                      <thead>
                        <tr>
                          <th>{tr('Поз.', 'Pos.')}</th>
                          <th>{tr('Спот', 'Spot')}</th>
                          <th>{tr('Рука', 'Hand')}</th>
                          <th className="num">{tr('Раз', 'Times')}</th>
                          <th>{tr('Сыграно', 'Played')}</th>
                          <th className="num">{tr('GTO частота', 'GTO freq.')}</th>
                          <th className="num">EV −bb</th>
                        </tr>
                      </thead>
                      <tbody>
                        {report.leaks.map((l) => {
                          const [pos, ...rest] = l.spot.split(' / ');
                          return (
                            <tr
                              key={`${l.key}|${l.hand}`}
                              className={`clickable${l.key === selKey && l.hand === selHand ? ' gto-row-sel' : ''}`}
                              onClick={() => {
                                setSelKey(l.key);
                                setSelHand(l.hand);
                                // Filters are reset only when they hide the chosen spot.
                                const target = report.nodes.find((x) => x.key === l.key);
                                if (target && !((groupFilter === 'all' || target.group === groupFilter) && target.n >= minN)) {
                                  setGroupFilter('all');
                                  setMinN(0);
                                }
                              }}
                            >
                              <td>
                                <PosBadge pos={pos} />
                              </td>
                              <td className="gto-spot">
                                <SpotLabel hero={pos} node={nodeByKey.get(l.key)} fallback={rest.join(' / ')} />
                              </td>
                              <td>
                                <span className="gto-hand">
                                  <CardRow cards={gtoHandCards(l.hand)} width={19} flat tight />
                                  <b>{l.hand}</b>
                                </span>
                              </td>
                              <td className="num">{l.n}</td>
                              <td>{l.played}</td>
                              <td className="num">{pct(l.gto_freq, 0)}</td>
                              <td className="num neg-val" style={{ fontWeight: 700 }}>
                                {l.ev_loss.toFixed(2)}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              ) : null}
            </div>

            <div className="pd-panel gto-panel gto-detail" ref={setDetailEl}>
              {selReport ? (
                <>
                  <div className="ins-sec-head gto-detail-head">
                    <span className="ins-sec-title gto-detail-title">
                      <PosBadge pos={selReport.hero} />
                      <SpotLabel hero={selReport.hero} node={selNode} fallback={selReport.name} inline />
                      <span className="dim" style={{ fontWeight: 500 }}>
                        · {selReport.n} {tr('решений', 'decisions')}
                      </span>
                    </span>
                    <StyleBadge style={selReport.style} />
                  </div>
                  <div className="gto-legend">
                    {selReport.actions.map((a, i) => (
                      <span key={a}>
                        <span className="gto-dot" style={{ background: selColors[i] }} />
                        {a} <b>{pct(selReport.player_mix[i], 1)}</b>
                        <small className="faint"> GTO {pct(selReport.gto_mix[i], 1)}</small>
                      </span>
                    ))}
                    {selReport.player_mix[selReport.actions.length] > 0 ? (
                      <span>
                        <span className="gto-dot" style={{ background: GTO_OTHER_COLOR }} />
                        {tr('Вне шаблона', 'Off template')} <b>{pct(selReport.player_mix[selReport.actions.length], 1)}</b>
                      </span>
                    ) : null}
                  </div>
                  <div className={`gto-mats${twoMats ? '' : ' is-single'}`}>
                    <div className="gto-mats-row">
                      {twoMats ? (
                        <div className="gto-mcol">
                          <div className="gto-mhead">
                            <span className="gto-mtitle">GTO</span>
                            <span className="dim gto-msub">{matrixCaption('gto', selReport, tr)}</span>
                          </div>
                          <div className="gto-mgrid">
                            <GtoMatrix
                              node={selNode}
                              report={selReport}
                              mode="gto"
                              selectedHand={selHand}
                              hoverHand={hoverHand}
                              onHover={setHoverHand}
                              onSelect={setSelHand}
                            />
                          </div>
                          <div className="matrix-footer gto-mfoot">
                            <span className="faint">{tr('клик по руке — закрепить', 'click a hand to pin it')}</span>
                          </div>
                        </div>
                      ) : null}
                      <div className="gto-mcol">
                        <div className="gto-mhead">
                          {twoMats ? <span className="gto-mtitle">{matrixTitle(rightMode, tr)}</span> : null}
                          <span className="dim gto-msub">{matrixCaption(twoMats ? rightMode : matrixMode, selReport, tr)}</span>
                          <div className="pd-seg gto-mseg" role="group" aria-label={tr('Матрица', 'Matrix')}>
                            {!twoMats ? (
                              <button type="button" aria-pressed={matrixMode === 'gto'} onClick={() => setMatrixMode('gto')}>
                                GTO
                              </button>
                            ) : null}
                            <button
                              type="button"
                              aria-pressed={(twoMats ? rightMode : matrixMode) === 'player'}
                              onClick={() => setMatrixMode('player')}
                            >
                              {tr('Сыграно', 'Played')}
                            </button>
                            <button
                              type="button"
                              aria-pressed={(twoMats ? rightMode : matrixMode) === 'all'}
                              onClick={() => setMatrixMode('all')}
                              title={tr('В каждой ячейке: слева GTO, справа сыграно', 'Each cell: GTO on the left, played on the right')}
                            >
                              {twoMats ? tr('Наложение', 'Overlay') : tr('Все', 'All')}
                            </button>
                            <button
                              type="button"
                              aria-pressed={(twoMats ? rightMode : matrixMode) === 'ev'}
                              onClick={() => setMatrixMode('ev')}
                              title={tr('Средний результат сыгранных рук в bb (олл-ины по EV)', 'Mean result of played hands in bb (all-ins at EV)')}
                            >
                              EV
                            </button>
                          </div>
                        </div>
                        <div className="gto-mgrid">
                          <GtoMatrix
                            node={selNode}
                            report={selReport}
                            mode={twoMats ? rightMode : matrixMode}
                            selectedHand={selHand}
                            hoverHand={hoverHand}
                            onHover={setHoverHand}
                            onSelect={setSelHand}
                          />
                        </div>
                        <div className="gto-mfoot-wrap">{matrixFooter(twoMats ? rightMode : matrixMode, tr)}</div>
                      </div>
                    </div>
                  </div>
                  <HandInfo hand={shownHand} node={selNode} report={selReport} />
                </>
              ) : (
                <div className="gto-empty">{tr('Выберите спот в таблице.', 'Pick a spot in the table.')}</div>
              )}
            </div>
          </div>

          <div className="gto-foot" title={tr(
              `Шаблон: ${report.template_name} · ${Math.round(report.eval_ms)} мс. Сопоставление по типу действия, 5-max раздачи — как будто LJ сфолдил. Стиль: синий — нит/пассив, жёлтый — около GTO, красный — агро, зелёный — супер-агро, серый — меньше 15 решений. EV — из данных солвера (рейк и сайзинги PokerStars, 100bb).`,
              `Template: ${report.template_name} · ${Math.round(report.eval_ms)} ms. Matched by action type; 5-max hands as if LJ folded. Style: blue nit/passive, yellow near GTO, red aggro, green super aggro, grey fewer than 15 decisions. EV from the solver data (PokerStars rake and sizings, 100bb).`
            )}>
            {tr(
              `Шаблон: ${report.template_name} · ${Math.round(report.eval_ms)} мс · сопоставление по типу действия, 5-max как будто LJ сфолдил · пояснения — при наведении`,
              `Template: ${report.template_name} · ${Math.round(report.eval_ms)} ms · matched by action type, 5-max as if LJ folded · hover for details`
            )}
          </div>
        </>
      ) : loading ? (
        <div className="gto-empty">{tr('Считаю отклонения…', 'Computing deviations…')}</div>
      ) : null}
    </div>
  );
}
