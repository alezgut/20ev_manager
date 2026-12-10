import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUpLeft, Check, ChevronDown, ChevronRight, Columns2, Copy, Database, PenLine, Search, Trash2, Upload, X } from 'lucide-react';
import { api, type GtoTemplateMeta } from '../api/client';
import {
  mdaApi,
  type MdaAction,
  type MdaGtoAnswer,
  type MdaGtoDiff,
  type MdaGtoMiss,
  type MdaGtoSide,
  type MdaIssue,
  type MdaKind,
  type MdaManualBroken,
  type MdaManualMeta,
  type MdaManualNode,
  type MdaSetMeta,
  type MdaSpot,
  type MdaSpotHead,
  type MdaStep,
  type MdaTree,
} from '../api/mda';
import { CardRow } from '../components/CardTile';
import { useI18n } from '../i18n';
import { useTheme } from '../theme';
import { getUiPref, setUiPref } from '../utils/uiPrefs';
import { gtoHandCards } from '../utils/gtoStyle';
import { actionWeights, formatRange, handCombos, mdaHandAt, PLAIN_MIN_WEIGHT, type RangeFormat } from '../utils/mdaRange';
import { DIFF_MIN_REACH, DIFF_NOTABLE_PP, handDiff, num1, ppText, ppText1, spotDiffs, type DiffMeasure, type HandDiff } from '../utils/mdaGto';
import { buildManualNode, classCombos, type ManualField, type ManualTexts } from '../utils/mdaRangeText';
import { cellPalette } from './GtoView';
import '../styles/mda.css';

/** Hands in a spot below which its chart is marked as a small sample. */
export const MDA_LOW_SAMPLE = 500;
/** Times a hand was seen in a spot below which its frequencies are marked as a small sample. */
export const MDA_LOW_HAND_SAMPLE = 10;

const POS_ORDER = ['LJ', 'HJ', 'CO', 'BU', 'SB', 'BB'];
const PREF_SET = 'mda_set';
const PREF_COMPARE = 'mda_compare';
const PREF_SELECTED = 'mda_selected';
const PREF_EXPANDED = 'mda_expanded';
const PREF_FORMAT = 'mda_copy_format';
const PREF_GTO_TEMPLATE = 'mda_gto_template';
const PREF_GTO_ONLY = 'mda_gto_only';
const PREF_GTO_DIFF = 'mda_gto_diff';
/** The last source note of a manual GTO node (offered for the next one). */
const PREF_MANUAL_NOTE = 'mda_manual_note';
/** `mda_compare` value of "compare with GTO" (otherwise a set id). */
const COMPARE_GTO = '@gto';
/** A summary difference below this (p.p.) reads "as in GTO". */
const SAME_PP = 1;

type DiffMode = 'off' | DiffMeasure;

function readDiffMode(): DiffMode {
  const v = getUiPref<string>(PREF_GTO_DIFF, 'off');
  return v === 'continue' || v === 'raise' ? v : 'off';
}

type Tr = (ru: string, en: string) => string;

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Colours of the app's action palette (the GTO tab's). */
const KIND_COLOR: Record<MdaKind, string> = {
  F: 'var(--a-fold)',
  X: 'var(--a-check)',
  C: 'var(--a-call)',
  R: 'var(--a-raise)',
  A: 'var(--a-allin)',
};
/** Stripes in a cell from the left: all-in, raise, call, check; the unfilled rest is fold. */
const STRIPE_ORDER: MdaKind[] = ['A', 'R', 'C', 'X'];
/** Index of a hand's raw counter (`n`) per action kind: check, call, raise, all-in, fold. */
const COUNT_IDX: Record<MdaKind, number> = { X: 0, C: 1, R: 2, A: 3, F: 4 };

/** What the chart and the legend draw: an MDA spot, or a GTO node in its shape. */
interface ChartSpot {
  actions: MdaAction[];
  reach: number;
  hands: Record<string, { w: number; f: number[] }>;
  tree_sizes?: number[];
}

/** Where the chart comes from: the field (MDA) or a solver template. */
type ChartSource = 'mda' | 'gto';

function fmtBb(v: number | undefined): string {
  if (v == null) return '';
  return v >= 10 ? String(Math.round(v * 10) / 10) : String(Math.round(v * 100) / 100);
}

function compact(n: number): string {
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M`;
  if (n >= 1e4) return `${Math.round(n / 1e3)}k`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return String(n);
}

async function copyText(text: string): Promise<boolean> {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // WebView2 can refuse without focus: the textarea way below.
    }
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    ta.style.top = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

async function fileB64(f: File): Promise<string> {
  const buf = new Uint8Array(await f.arrayBuffer());
  let bin = '';
  for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return btoa(bin);
}

// ---------------------------------------------------------------------------------------------
// Spot description
// ---------------------------------------------------------------------------------------------

/** What the hero faces, from the line: open, vs limp, vs open, vs 3-bet... */
function spotTitle(line: MdaStep[], tr: Tr): string {
  const raises = line.filter((s) => s.act === 'R' || s.act === 'A');
  const heroRaised = line.some((s) => s.hero && s.act === 'R');
  const heroLimped = line.some((s) => s.hero && s.act === 'C');
  const last = [...line].reverse().find((s) => !s.hero && s.act !== 'F');
  if (raises.length === 0) {
    const limps = line.filter((s) => !s.hero && s.act === 'C').length;
    if (limps === 0) {
      // LJ acts first at a 6-max table: nobody folded before it.
      return line.length === 0 ? tr('Опен — первое слово', 'Open: first to act') : tr('Опен — все сфолдили до героя', 'Open: folded to the hero');
    }
    return limps === 1 ? tr('Против лимпа', 'Vs a limp') : tr(`Против ${limps} лимпов`, `Vs ${limps} limps`);
  }
  if (last?.act === 'A') return tr('Против олл-ина', 'Vs an all-in');
  const n = raises.length;
  const callers = line.filter((s) => !s.hero && s.act === 'C').length;
  if (n === 1) {
    if (heroLimped) return tr('Лимпнул — против рейза', 'Limped: vs a raise');
    return callers > 0 ? tr('Против опена и колла (сквиз)', 'Vs an open and a call (squeeze)') : tr('Против опена', 'Vs an open');
  }
  const what = n === 2 ? '3-бета' : n === 3 ? '4-бета' : n === 4 ? '5-бета' : `${n + 1}-бета`;
  const whatEn = n === 2 ? '3-bet' : n === 3 ? '4-bet' : n === 4 ? '5-bet' : `${n + 1}-bet`;
  const cold = !heroRaised && !heroLimped ? tr(' (холодный)', ' (cold)') : '';
  return tr(`Против ${what}${cold}`, `Vs a ${whatEn}${cold}`);
}

function stepText(s: MdaStep, tr: Tr): string {
  if (s.act === 'A') return `${s.pos} ${tr('олл-ин', 'all-in')}`;
  if (s.act === 'R') return `${s.pos} ${fmtBb(s.bb)}`;
  if (s.act === 'X') return `${s.pos} ${tr('чек', 'check')}`;
  if (s.act === 'C') return (s.bb ?? 1) <= 1.01 ? `${s.pos} ${tr('лимп', 'limp')}` : `${s.pos} ${tr('колл', 'call')} ${fmtBb(s.bb)}`;
  return `${s.pos} ${tr('фолд', 'fold')}`;
}

/** The line as chips: who opened, who 3-bet, sizes in bb; the hero accented. The hero who acts
 *  first (LJ) has no line: only the hero is shown. */
function LineChain({ line, hero }: { line: MdaStep[]; hero: string }) {
  const { tr } = useI18n();
  const acts = line.filter((s) => s.act !== 'F');
  const folds = line.filter((s) => s.act === 'F').map((s) => s.pos);
  return (
    <span className="mda-chain" title={folds.length ? `${tr('Сфолдили', 'Folded')}: ${folds.join(', ')}` : undefined}>
      {line.length > 0 && acts.length === 0 ? <span className="mda-chip dim">{tr('все фолд', 'all fold')}</span> : null}
      {acts.map((s, i) => (
        <React.Fragment key={i}>
          {i > 0 ? <span className="mda-arrow">→</span> : null}
          <span className={`mda-chip${s.hero ? ' is-hero' : ''}${s.act === 'A' ? ' is-allin' : ''}`}>{stepText(s, tr)}</span>
        </React.Fragment>
      ))}
      {line.length > 0 ? <span className="mda-arrow">→</span> : null}
      <span className="mda-chip is-hero is-now">{hero} ?</span>
    </span>
  );
}

// ---------------------------------------------------------------------------------------------
// Tree
// ---------------------------------------------------------------------------------------------

interface TNode {
  path: string;
  name: string;
  level: number;
  parent: string | null;
  children: TNode[];
  spot?: MdaSpotHead;
}

function buildTree(spots: MdaSpotHead[]): { roots: TNode[]; byPath: Map<string, TNode> } {
  const byPath = new Map<string, TNode>();
  const roots: TNode[] = [];
  const ensure = (segs: string[]): TNode => {
    const path = segs.join(' / ');
    let n = byPath.get(path);
    if (n) return n;
    const parent = segs.length > 1 ? ensure(segs.slice(0, -1)) : null;
    n = { path, name: segs[segs.length - 1], level: segs.length, parent: parent?.path ?? null, children: [] };
    byPath.set(path, n);
    if (parent) parent.children.push(n);
    else roots.push(n);
    return n;
  };
  for (const s of spots) ensure(s.path.split(' / ')).spot = s;
  roots.sort((a, b) => POS_ORDER.indexOf(a.name) - POS_ORDER.indexOf(b.name));
  return { roots, byPath };
}

function ancestors(path: string): string[] {
  const segs = path.split(' / ');
  const out: string[] = [];
  for (let i = 1; i < segs.length; i++) out.push(segs.slice(0, i).join(' / '));
  return out;
}

function SpotTree({
  tree,
  selected,
  expanded,
  revealKey,
  query,
  gtoPaths,
  manualPaths,
  gtoOnly,
  onSelect,
  onToggle,
  onQuery,
  onGtoOnly,
}: {
  tree: { roots: TNode[]; byPath: Map<string, TNode> };
  selected: string | null;
  expanded: Set<string>;
  /** Changes when the parent opened the selected spot's branch: the list scrolls to it. */
  revealKey: number;
  query: string;
  /** Compare with GTO: the spots that have a node of the template (`null` when off or loading). */
  gtoPaths: Set<string> | null;
  /** Of `gtoPaths`, the spots whose GTO is entered by hand. */
  manualPaths: Set<string> | null;
  gtoOnly: boolean;
  onSelect: (path: string) => void;
  onToggle: (path: string, open?: boolean) => void;
  onQuery: (q: string) => void;
  onGtoOnly: (on: boolean) => void;
}) {
  const { tr } = useI18n();
  const listRef = useRef<HTMLDivElement>(null);
  const q = query.trim().toLowerCase();
  const onlyGto = gtoOnly && !!gtoPaths;
  // With a query: matching nodes, their ancestors (opened) and nothing else. "Only with GTO": spots
  // with a node and their ancestors; the branches open as before.
  const visible = useMemo(() => {
    const out: TNode[] = [];
    const memo = new Map<string, boolean>();
    const own = (n: TNode) => (!q || n.path.toLowerCase().includes(q)) && (!onlyGto || gtoPaths!.has(n.path));
    const hit = (n: TNode): boolean => {
      let v = memo.get(n.path);
      if (v == null) {
        v = own(n) || n.children.some(hit);
        memo.set(n.path, v);
      }
      return v;
    };
    const walk = (n: TNode) => {
      if ((q || onlyGto) && !hit(n)) return;
      out.push(n);
      if (q || expanded.has(n.path)) n.children.forEach(walk);
    };
    tree.roots.forEach(walk);
    return out;
  }, [tree, expanded, q, onlyGto, gtoPaths]);

  // To the selected spot when it changes or its branch was opened for it; not when another branch
  // is opened or closed by hand (the list would jump away from it).
  useEffect(() => {
    if (!selected) return;
    const el = listRef.current?.querySelector<HTMLElement>(`[data-path="${CSS.escape(selected)}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [selected, revealKey]);

  const onKey = (e: React.KeyboardEvent) => {
    if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'Enter'].includes(e.key)) return;
    e.preventDefault();
    const i = visible.findIndex((n) => n.path === selected);
    const cur = i >= 0 ? visible[i] : null;
    if (e.key === 'ArrowDown') onSelect(visible[Math.min(visible.length - 1, i + 1)]?.path ?? visible[0]?.path);
    else if (e.key === 'ArrowUp') onSelect(visible[Math.max(0, i - 1)]?.path ?? visible[0]?.path);
    else if (e.key === 'Home') onSelect(visible[0]?.path);
    else if (e.key === 'End') onSelect(visible[visible.length - 1]?.path);
    else if (!cur) return;
    else if (e.key === 'ArrowRight') {
      if (cur.children.length && !expanded.has(cur.path) && !q) onToggle(cur.path, true);
      else if (cur.children.length) onSelect(cur.children[0].path);
    } else if (e.key === 'ArrowLeft') {
      if (cur.children.length && expanded.has(cur.path) && !q) onToggle(cur.path, false);
      else if (cur.parent) onSelect(cur.parent);
    } else if (e.key === 'Enter' && cur.children.length) onToggle(cur.path);
  };

  return (
    <div className="pd-panel mda-tree">
      <div className="mda-search">
        <Search size={13} className="faint" />
        <input
          className="pd-input xs"
          value={query}
          placeholder={tr('Поиск: CO 2.5, vs BB, AI…', 'Search: CO 2.5, vs BB, AI…')}
          onChange={(e) => onQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') onQuery('');
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              listRef.current?.focus();
            }
          }}
        />
        {query ? (
          <button type="button" className="pd-btn icon-only xs ghost" onClick={() => onQuery('')} title={tr('Сбросить поиск', 'Clear search')}>
            <X size={12} />
          </button>
        ) : null}
        {gtoPaths ? (
          <button
            type="button"
            className="pd-btn xs mda-gto-only"
            aria-pressed={gtoOnly}
            onClick={() => onGtoOnly(!gtoOnly)}
            title={tr(
              `Только споты, для которых есть GTO (${gtoPaths.size}): точка — узел шаблона, ромб — задан вручную${manualPaths?.size ? ` (${manualPaths.size})` : ''}`,
              `Only spots that have GTO (${gtoPaths.size}): a dot is a template node, a diamond is entered by hand${manualPaths?.size ? ` (${manualPaths.size})` : ''}`
            )}
          >
            <span className="mda-gto-dot" aria-hidden="true" />
            {tr('только с GTO', 'GTO only')}
          </button>
        ) : null}
      </div>
      <div
        className="mda-tree-list"
        ref={listRef}
        tabIndex={0}
        role="tree"
        aria-label={tr('Споты MDA', 'MDA spots')}
        onKeyDown={onKey}
      >
        {visible.length === 0 ? <div className="faint mda-tree-empty">{tr('Ничего не найдено', 'Nothing found')}</div> : null}
        {visible.map((n) => {
          const open = q ? true : expanded.has(n.path);
          const s = n.spot;
          const low = s ? s.sample < MDA_LOW_SAMPLE : false;
          const hasGto = !!s && !!gtoPaths?.has(n.path);
          const manual = hasGto && !!manualPaths?.has(n.path);
          return (
            <div
              key={n.path}
              data-path={n.path}
              role="treeitem"
              aria-selected={selected === n.path}
              aria-expanded={n.children.length ? open : undefined}
              className={`mda-row${selected === n.path ? ' is-sel' : ''}${s ? '' : ' is-folder'}${n.level === 1 ? ' is-pos' : ''}${onlyGto && s && !hasGto ? ' is-nogto' : ''}`}
              style={{ paddingLeft: 4 + (n.level - 1) * 14 }}
              onClick={() => {
                onSelect(n.path);
                listRef.current?.focus();
              }}
              title={
                s
                  ? `${n.path}\n${tr('Рук в выборке', 'Hands in the sample')}: ${s.sample.toLocaleString()}${hasGto ? `\n${manual ? tr('GTO задан вручную', 'GTO entered by hand') : tr('Есть узел в GTO-шаблоне', 'Has a node in the GTO template')}` : ''}`
                  : n.path
              }
            >
              <span
                className="mda-twist"
                onClick={(e) => {
                  if (!n.children.length) return;
                  e.stopPropagation();
                  onToggle(n.path);
                }}
              >
                {n.children.length ? open ? <ChevronDown size={13} /> : <ChevronRight size={13} /> : null}
              </span>
              <span className="mda-row-name">{n.name}</span>
              {hasGto ? (
                <span
                  className={`mda-gto-dot${manual ? ' is-manual' : ''}`}
                  aria-label={manual ? tr('GTO вручную', 'GTO by hand') : tr('есть GTO', 'has GTO')}
                />
              ) : null}
              {s ? <span className={`mda-row-n${low ? ' is-low' : ''}`}>{compact(s.sample)}</span> : null}
            </div>
          );
        })}
      </div>
      <div className="mda-tree-foot faint">{tr('↑↓ — споты, ←→ — свернуть/развернуть', '↑↓ spots, ←→ collapse/expand')}</div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// Matrix, legend, hand
// ---------------------------------------------------------------------------------------------

/** A cell of the difference map: who does the measure more often, painted by how much. */
function DiffCell({
  h,
  d,
  theme,
  hover,
  pinned,
  onHover,
  onPin,
}: {
  h: string;
  d: HandDiff | undefined;
  theme: string;
  hover: string | null;
  pinned: string | null;
  onHover: (h: string | null) => void;
  onPin: (h: string) => void;
}) {
  const present = !!d && (d.field != null || d.gto != null);
  const a = Math.abs(d?.level ?? 0);
  const base = cellPalette(theme, present, 0);
  const pal = cellPalette(theme, present, a >= 0.55 ? 0.7 : 0.3);
  const color = (d?.level ?? 0) > 0 ? 'var(--mda-more)' : 'var(--mda-less)';
  const sub = d?.diff != null && Math.abs(d.diff) >= 0.5 ? ppText(d.diff) : '';
  return (
    <button
      type="button"
      className={`m-cell${present ? '' : ' empty'}${pinned === h ? ' active' : ''}${hover === h ? ' mda-hov' : ''}${present && d?.diff == null ? ' mda-nocmp' : ''}`}
      style={{ background: base.bg, color: a > 0 ? pal.fg : undefined }}
      onMouseEnter={() => onHover(h)}
      onMouseLeave={() => onHover(null)}
      onClick={() => onPin(h)}
    >
      {a > 0 ? (
        <span
          className="m-cell-fill mda-diff-fill"
          aria-hidden="true"
          style={{ height: '100%', background: `color-mix(in srgb, ${color} ${Math.round(25 + a * 75)}%, transparent)` }}
        />
      ) : null}
      <span className="m-cell-lbl" style={a > 0 && pal.shadow ? { textShadow: pal.shadow } : undefined}>
        {h}
      </span>
      {sub ? (
        <span className={`m-cell-sub${a > 0 ? '' : ' mda-diff-quiet'}`} style={a > 0 ? { color: pal.sub, ...(pal.shadow ? { textShadow: pal.shadow } : {}) } : undefined}>
          {sub}
        </span>
      ) : null}
    </button>
  );
}

function MdaMatrix({
  spot,
  diff,
  hover,
  pinned,
  onHover,
  onPin,
}: {
  spot: ChartSpot;
  /** The difference map against GTO instead of the actions (for the field's chart). */
  diff?: Record<string, HandDiff> | null;
  hover: string | null;
  pinned: string | null;
  onHover: (h: string | null) => void;
  onPin: (h: string) => void;
}) {
  const { theme } = useTheme();
  const fold = spot.actions.length - 1;
  const cells = [];
  for (let r = 0; r < 13; r++) {
    for (let c = 0; c < 13; c++) {
      const h = mdaHandAt(r, c);
      if (diff) {
        cells.push(<DiffCell key={h} h={h} d={diff[h]} theme={theme} hover={hover} pinned={pinned} onHover={onHover} onPin={onPin} />);
        continue;
      }
      const d = spot.hands[h];
      const w = d?.w ?? 0;
      const present = w > 0.0005;
      const played = present ? d!.f.reduce((a, x, i) => (i === fold ? a : a + x), 0) : 0;
      // Fill: height = share reaching the spot; stripes = frequencies, the unfilled rest folds.
      let fill: React.ReactNode = null;
      if (present && played > 0.001) {
        const parts: string[] = [];
        let acc = 0;
        for (const k of STRIPE_ORDER) {
          spot.actions.forEach((a, i) => {
            if (a.kind !== k || i === fold) return;
            const f = d!.f[i];
            if (f <= 0.001) return;
            parts.push(`${KIND_COLOR[k]} ${(acc * 100).toFixed(2)}% ${((acc + f) * 100).toFixed(2)}%`);
            acc += f;
          });
        }
        if (acc < 0.999) parts.push(`transparent ${(acc * 100).toFixed(2)}% 100%`);
        fill = (
          <span
            className="m-cell-fill"
            aria-hidden="true"
            style={{ height: `${(w * 100).toFixed(1)}%`, background: `linear-gradient(90deg, ${parts.join(', ')})` }}
          />
        );
      }
      // Site frequencies sometimes add up to 101%: the weight is capped like in the copied range.
      const weight = Math.min(1, w * played);
      const pal = cellPalette(theme, present && weight >= 0.25, weight);
      const base = cellPalette(theme, present, 0);
      const sub = present && weight >= 0.005 ? `${Math.round(weight * 100)}` : '';
      cells.push(
        <button
          key={h}
          type="button"
          className={`m-cell${present ? '' : ' empty'}${pinned === h ? ' active' : ''}${hover === h ? ' mda-hov' : ''}`}
          style={{ background: base.bg, color: pal.fg }}
          onMouseEnter={() => onHover(h)}
          onMouseLeave={() => onHover(null)}
          onClick={() => onPin(h)}
        >
          {fill}
          <span className="m-cell-lbl" style={pal.shadow ? { textShadow: pal.shadow } : undefined}>
            {h}
          </span>
          {sub ? (
            <span className="m-cell-sub" style={{ color: pal.sub, ...(pal.shadow ? { textShadow: pal.shadow } : {}) }}>
              {sub}
            </span>
          ) : null}
        </button>
      );
    }
  }
  return <div className="matrix-grid">{cells}</div>;
}

function useCopied(): [string | null, (key: string) => void] {
  const [copied, setCopied] = useState<string | null>(null);
  const t = useRef<number | null>(null);
  const mark = useCallback((key: string) => {
    setCopied(key);
    if (t.current) window.clearTimeout(t.current);
    t.current = window.setTimeout(() => setCopied(null), 1600);
  }, []);
  return [copied, mark];
}

function actionTitle(a: MdaAction, spot: ChartSpot, tr: Tr, source: ChartSource): string | undefined {
  if (source === 'gto') {
    if (a.kind === 'A' && a.size == null) return undefined;
    if (a.kind === 'A') return tr(`Рейз на весь стек (${fmtBb(a.size)} bb) — олл-ин`, `A raise of the whole stack (${fmtBb(a.size)} bb): all-in`);
    return a.kind === 'R' ? tr('Размер рейза в шаблоне, bb', 'Raise size in the template, bb') : undefined;
  }
  if (a.kind !== 'R') return undefined;
  const tree = spot.tree_sizes?.length ? spot.tree_sizes.map(fmtBb).join(', ') : null;
  return tr(
    `Размер — как на сайте: средний рейз этого типа игроков, bb.${tree ? `\nВ дереве дальше: ${tree} bb.` : ''}`,
    `Size as on the site: the mean raise of this player type, bb.${tree ? `\nThe tree goes on with: ${tree} bb.` : ''}`
  );
}

function Legend({
  spot,
  source = 'mda',
  format,
  onFormat,
  onNotice,
}: {
  spot: ChartSpot;
  source?: ChartSource;
  format: RangeFormat;
  onFormat: (f: RangeFormat) => void;
  onNotice: (msg: string) => void;
}) {
  const { tr, isEn } = useI18n();
  const [copied, markCopied] = useCopied();
  const fold = spot.actions.length - 1;
  const loc = isEn ? 'en-US' : 'ru-RU';
  const played = spot.actions.filter((_, i) => i !== fold);
  const playedCombos = played.reduce((a, x) => a + x.combos, 0);
  const deep = spot.reach < 1325.5;
  const doCopy = async (key: string, idx: number[], what: string) => {
    const text = formatRange(actionWeights(spot.hands, idx), format);
    if (!text) {
      onNotice(tr(`В «${what}» нет рук`, `“${what}” has no hands`));
      return;
    }
    if (await copyText(text)) markCopied(key);
    else onNotice(tr('Не удалось скопировать в буфер обмена', 'Failed to copy to the clipboard'));
  };
  const fmtC = (v: number) => v.toLocaleString(loc, { maximumFractionDigits: 2 });
  const fmtP = (v: number) => `${v.toLocaleString(loc, { maximumFractionDigits: 1, minimumFractionDigits: 1 })}%`;
  return (
    <div className="mda-legend">
      <div className="mda-legend-rows">
        <div className={`mda-lrow is-head${deep ? '' : ' no-share'}`}>
          <span />
          <span>{tr('Действие', 'Action')}</span>
          <span
            className="num"
            title={source === 'gto' ? tr('Доля от всех 1326 комбо', 'Share of all 1326 combos') : tr('Доля от всех 1326 комбо, как на сайте', 'Share of all 1326 combos, as on the site')}
          >
            {tr('из 1326', 'of 1326')}
          </span>
          <span className="num">{tr('комбо', 'combos')}</span>
          {deep ? (
            <span className="num" title={tr('Доля от рук, дошедших до спота', 'Share of the hands reaching the spot')}>
              {tr('от спота', 'of spot')}
            </span>
          ) : null}
          <span />
        </div>
        {spot.actions.map((a, i) => {
          const zero = a.combos <= 0.001;
          const key = `a${i}`;
          return (
            <div key={i} className={`mda-lrow${zero ? ' is-zero' : ''}${deep ? '' : ' no-share'}`}>
              <span className="mda-swatch" style={{ background: KIND_COLOR[a.kind] }} />
              <span className="mda-lname" title={actionTitle(a, spot, tr, source)}>
                {a.label}
                {source === 'mda' && a.kind === 'R' && spot.tree_sizes?.length ? <span className="faint mda-lnote">*</span> : null}
              </span>
              <span className="mda-lpct num">{fmtP(a.pct)}</span>
              <span className="mda-lcombos num">{fmtC(a.combos)}</span>
              {deep ? (
                <span className="mda-lshare num" title={tr('Доля от рук, дошедших до спота', 'Share of the hands reaching the spot')}>
                  {fmtP(a.share)}
                </span>
              ) : null}
              <button
                type="button"
                className={`pd-btn xs mda-copy${copied === key ? ' is-done' : ''}`}
                disabled={zero}
                onClick={() => void doCopy(key, [i], a.label)}
                title={tr(`Копировать ренж «${a.label}» (формат GTO+ / PioSolver)`, `Copy the “${a.label}” range (GTO+ / PioSolver format)`)}
                aria-label={tr(`Копировать ренж «${a.label}»`, `Copy the “${a.label}” range`)}
              >
                {copied === key ? <Check size={12} /> : <Copy size={12} />}
                {copied === key ? tr('Скопировано', 'Copied') : tr('Копировать', 'Copy')}
              </button>
            </div>
          );
        })}
      </div>
      <div className="mda-legend-total">
        <span>
          {tr('Играет', 'Plays')} <b className="num">{fmtP((100 * playedCombos) / 1326)}</b> ·{' '}
          <span className="num">{fmtC(playedCombos)}</span> {tr('комбо из 1326', 'of 1326 combos')}
          {deep ? (
            <span className="faint">
              {' '}
              · {tr('до спота доходит', 'reaching the spot')} <span className="num">{fmtC(spot.reach)}</span>
            </span>
          ) : null}
        </span>
      </div>
      <div className="mda-legend-actions">
        <button
          type="button"
          className={`pd-btn sm mda-copy-all${copied === 'all' ? ' is-done' : ''}`}
          disabled={playedCombos <= 0.001}
          onClick={() => void doCopy('all', played.map((_, i) => i), tr('всё, кроме фолда', 'everything but fold'))}
          title={tr('Ренж всех действий, кроме фолда: вес руки = доля, которая продолжает', 'Range of every action but fold: weight = share of the hand that goes on')}
        >
          {copied === 'all' ? <Check size={13} /> : <Copy size={13} />}
          {copied === 'all' ? tr('Скопировано', 'Copied') : tr('Копировать всё, кроме фолда', 'Copy all but fold')}
        </button>
        <span className="pd-seg mda-format" role="group" aria-label={tr('Формат копирования', 'Copy format')}>
          <button
            type="button"
            aria-pressed={format === 'weighted'}
            onClick={() => onFormat('weighted')}
            title={tr('AA,KK,AKs:0.75,… — веса до 2 знаков (GTO+, PioSolver)', 'AA,KK,AKs:0.75,…: weights with 2 decimals (GTO+, PioSolver)')}
          >
            {tr('С весами', 'Weighted')}
          </button>
          <button
            type="button"
            aria-pressed={format === 'plain'}
            onClick={() => onFormat('plain')}
            title={tr(
              `Без весов: руки с весом не меньше ${PLAIN_MIN_WEIGHT * 100}%`,
              `No weights: hands with a weight of at least ${PLAIN_MIN_WEIGHT * 100}%`
            )}
          >
            {tr('Без весов', 'Plain')}
          </button>
        </span>
      </div>
    </div>
  );
}

function HandPanel({ spot, hand }: { spot: MdaSpot; hand: string | null }) {
  const { tr, isEn } = useI18n();
  if (!hand) {
    return (
      <div className="mda-hand faint">
        {tr(
          'Наведите на руку — частоты по чарту и сколько раз её сыграли в выборке. Клик закрепляет руку.',
          'Hover a hand: chart frequencies and how often it was played in the sample. A click pins it.'
        )}
      </div>
    );
  }
  const d = spot.hands[hand];
  const w = d?.w ?? 0;
  const n = d?.n;
  const total = n?.[5] ?? 0;
  const loc = isEn ? 'en-US' : 'ru-RU';
  return (
    <div className="mda-hand">
      <div className="mda-hand-head">
        <CardRow cards={gtoHandCards(hand)} width={24} flat tight />
        <b>{hand}</b>
        <span className="dim">
          {handCombos(hand)} {tr('комбо', 'combos')} ·{' '}
          {w > 0
            ? tr(`доходит до спота ${Math.round(w * 100)}%`, `${Math.round(w * 100)}% reaches the spot`)
            : tr('не доходит до спота', 'does not reach the spot')}
        </span>
      </div>
      <table className="pd-table mda-hand-table">
        <thead>
          <tr>
            <th>{tr('Действие', 'Action')}</th>
            <th className="num" title={tr('Частота среди рук, дошедших до спота (чарт)', 'Frequency among hands reaching the spot (chart)')}>
              {tr('Частота', 'Freq')}
            </th>
            <th className="num" title={tr('Вес в копируемом ренже: доля руки × частота', 'Weight in the copied range: share x frequency')}>
              {tr('Вес', 'Weight')}
            </th>
            <th className="num" title={tr('Сколько раз рука так сыграна в выборке', 'Times the hand was played so in the sample')}>
              {tr('Сыграно', 'Played')}
            </th>
          </tr>
        </thead>
        <tbody>
          {spot.actions.map((a, i) => {
            const f = d && w > 0 ? d.f[i] : 0;
            const cnt = n ? n[COUNT_IDX[a.kind]] : 0;
            return (
              <tr key={i} className={f <= 0.0005 && !cnt ? 'faint' : undefined}>
                <td>
                  <span className="mda-swatch sm" style={{ background: KIND_COLOR[a.kind] }} />
                  {a.label}
                </td>
                <td className="num">{w > 0 ? `${Math.round(f * 100)}%` : '--'}</td>
                <td className="num">{w * f >= 0.005 ? (Math.round(w * f * 100) / 100).toFixed(2) : '--'}</td>
                <td className="num">{cnt ? cnt.toLocaleString(loc) : <span className="faint">--</span>}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <div className={`mda-hand-foot${total < MDA_LOW_HAND_SAMPLE ? ' is-low' : ''}`}>
        {total > 0
          ? tr(`В выборке ${total.toLocaleString(loc)} раз`, `${total.toLocaleString(loc)} times in the sample`)
          : tr('В выборке рук нет', 'No hands in the sample')}
        {total > 0 && total < MDA_LOW_HAND_SAMPLE ? tr(' — мало, частоты неточные', ': few, the frequencies are rough') : ''}
      </div>
    </div>
  );
}

/** One spot of one set: header, matrix, legend, hand info. */
function SpotPanel({
  spot,
  setName,
  note,
  compact: narrow,
  diff,
  format,
  onFormat,
  hover,
  pinned,
  onHover,
  onPin,
  onNotice,
}: {
  spot: MdaSpot;
  setName: string;
  note?: string | null;
  compact?: boolean;
  diff?: Record<string, HandDiff> | null;
  format: RangeFormat;
  onFormat: (f: RangeFormat) => void;
  hover: string | null;
  pinned: string | null;
  onHover: (h: string | null) => void;
  onPin: (h: string) => void;
  onNotice: (msg: string) => void;
}) {
  const { tr, isEn } = useI18n();
  const low = spot.sample.overall < MDA_LOW_SAMPLE;
  return (
    <div className={`mda-spot${narrow ? ' is-narrow' : ''}`}>
      <div className="mda-spot-head">
        <div className="mda-spot-title">
          <span className="pd-badge gold mda-set-badge">{setName}</span>
          <span className="pd-badge mda-hero">{spot.hero}</span>
          <span className="mda-spot-what">{spotTitle(spot.line, tr)}</span>
          <span className="faint mda-spot-path" title={spot.path}>
            {spot.path}
          </span>
        </div>
        <LineChain line={spot.line} hero={spot.hero} />
        <div className={`mda-sample${low ? ' is-low' : ''}`}>
          {tr('Рук в выборке', 'Hands in the sample')}: <b className="num">{spot.sample.overall.toLocaleString(isEn ? 'en-US' : 'ru-RU')}</b>
          {low ? <span className="mda-low-tag">{tr(`мало (< ${MDA_LOW_SAMPLE})`, `small (< ${MDA_LOW_SAMPLE})`)}</span> : null}
          {note ? <span className="mda-note">{note}</span> : null}
        </div>
      </div>
      <div className="mda-body">
        <div className="mda-mgrid" onMouseLeave={() => onHover(null)}>
          <MdaMatrix spot={spot} diff={diff} hover={hover} pinned={pinned} onHover={onHover} onPin={onPin} />
        </div>
        <div className="mda-side">
          <Legend spot={spot} format={format} onFormat={onFormat} onNotice={onNotice} />
          <HandPanel spot={spot} hand={hover ?? pinned} />
        </div>
      </div>
    </div>
  );
}


// ---------------------------------------------------------------------------------------------
// Compare with GTO
// ---------------------------------------------------------------------------------------------

const KIND_ORDER_MDA: MdaKind[] = ['X', 'C', 'R', 'A', 'F'];

function fmtEv(v: number): string {
  const r = Math.round(v * 100) / 100;
  if (Math.abs(r) < 0.005) return '0.00';
  return r > 0 ? `+${r.toFixed(2)}` : `−${(-r).toFixed(2)}`;
}

/** Frequency (0..1) of the actions of one kind in a hand. */
function kindFreq(actions: MdaAction[], hand: { w: number; f: number[] } | undefined, k: MdaKind): number {
  if (!hand || !(hand.w > 0)) return 0;
  return actions.reduce((a, x, i) => (x.kind === k ? a + (hand.f[i] ?? 0) : a), 0);
}

/** The hand on the GTO side: frequencies and EV of the template's actions, the field's frequency of
 *  the same action type and the difference. */
function GtoHandPanel({ gto, field, hand }: { gto: MdaGtoSide; field: MdaSpot | undefined; hand: string | null }) {
  const { tr } = useI18n();
  if (!hand) {
    return (
      <div className="mda-hand faint">
        {gto.manual
          ? tr(
              'Наведите на руку — частоты по GTO (заданному вручную) рядом с тем, как её играет поле. Клик закрепляет руку.',
              'Hover a hand: GTO frequencies (entered by hand) next to how the field plays it. A click pins it.'
            )
          : tr(
              'Наведите на руку — частоты и EV по GTO рядом с тем, как её играет поле. Клик закрепляет руку.',
              'Hover a hand: GTO frequencies and EV next to how the field plays it. A click pins it.'
            )}
      </div>
    );
  }
  const g = gto.hands[hand];
  const f = field?.hands[hand];
  const gw = g?.w ?? 0;
  const fw = f?.w ?? 0;
  // Rows: the template's actions, then action types only the field has (fold last).
  type Row = { label: string; kind: MdaKind; gi: number | null; first: boolean };
  const rows: Row[] = [];
  const seen = new Set<MdaKind>();
  gto.actions.forEach((a, i) => {
    rows.push({ label: a.label, kind: a.kind, gi: i, first: !seen.has(a.kind) });
    seen.add(a.kind);
  });
  for (const a of field?.actions ?? []) {
    if (seen.has(a.kind)) continue;
    seen.add(a.kind);
    rows.push({ label: a.label, kind: a.kind, gi: null, first: true });
  }
  rows.sort((a, b) => KIND_ORDER_MDA.indexOf(a.kind) - KIND_ORDER_MDA.indexOf(b.kind));
  const compared = gw >= DIFF_MIN_REACH && fw >= DIFF_MIN_REACH;
  const measures: { m: DiffMeasure; label: string }[] = [
    { m: 'continue', label: tr('Продолжает (не фолд)', 'Goes on (no fold)') },
    { m: 'raise', label: tr('Рейз и олл-ин', 'Raise and all-in') },
  ];
  const gk = gto.actions.map((a) => a.kind);
  const fk = field?.actions.map((a) => a.kind) ?? [];
  // A node entered by hand has no EV: no column of zeros.
  const hasEv = !gto.manual;
  return (
    <div className="mda-hand">
      <div className="mda-hand-head">
        <CardRow cards={gtoHandCards(hand)} width={24} flat tight />
        <b>{hand}</b>
        <span className="dim">
          {handCombos(hand)} {tr('комбо', 'combos')} · {tr('доходит до спота', 'reaches the spot')}: GTO{' '}
          {gw > 0 ? `${Math.round(gw * 100)}%` : tr('нет', 'no')} · {tr('поле', 'field')} {fw > 0 ? `${Math.round(fw * 100)}%` : tr('нет', 'no')}
        </span>
      </div>
      <table className="pd-table mda-hand-table">
        <thead>
          <tr>
            <th>{tr('Действие', 'Action')}</th>
            <th className="num" title={tr('Частота по GTO среди рук, дошедших до спота', 'GTO frequency among the hands reaching the spot')}>
              GTO
            </th>
            {hasEv ? (
              <th className="num" title={tr('EV действия по солверу, bb', 'EV of the action by the solver, bb')}>
                EV, bb
              </th>
            ) : null}
            <th className="num" title={tr('Частота этого типа действия у поля (MDA)', 'Frequency of this action type in the field (MDA)')}>
              {tr('Поле', 'Field')}
            </th>
            <th className="num" title={tr('Поле минус GTO, процентные пункты', 'Field minus GTO, percentage points')}>
              Δ
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => {
            const gf = r.gi != null && gw > 0 ? (g!.f[r.gi] ?? 0) : null;
            const ev = hasEv && r.gi != null && gw > 0 ? (g!.ev?.[r.gi] ?? null) : null;
            const ff = r.first && fw > 0 && field ? kindFreq(field.actions, f, r.kind) : null;
            const gk2 = r.first && gw > 0 ? kindFreq(gto.actions, g, r.kind) : null;
            const d = r.first && compared && ff != null && gk2 != null ? (ff - gk2) * 100 : null;
            const big = d != null && Math.abs(d) >= DIFF_NOTABLE_PP;
            return (
              <tr key={i} className={(gf ?? 0) <= 0.0005 && (ff ?? 0) <= 0.0005 ? 'faint' : undefined}>
                <td>
                  <span className="mda-swatch sm" style={{ background: KIND_COLOR[r.kind] }} />
                  {r.label}
                </td>
                <td className="num">{gf != null ? `${Math.round(gf * 100)}%` : '--'}</td>
                {hasEv ? <td className={`num${ev != null && ev < -0.005 ? ' mda-ev-neg' : ''}`}>{ev != null ? fmtEv(ev) : '--'}</td> : null}
                <td className="num">{ff != null ? `${Math.round(ff * 100)}%` : r.first ? '--' : ''}</td>
                <td className={`num${big ? ((d ?? 0) > 0 ? ' mda-pp-more' : ' mda-pp-less') : ''}`}>{d != null ? ppText(d) : r.first ? '--' : ''}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <div className="mda-hand-diff">
        {measures.map(({ m, label }) => {
          const x = handDiff(f, fk, g, gk, m);
          return (
            <div key={m} className="mda-hand-diff-row">
              <span className="dim">{label}:</span>{' '}
              {tr('поле', 'field')} <b className="num">{x.field != null ? `${Math.round(x.field)}%` : '--'}</b> · GTO{' '}
              <b className="num">{x.gto != null ? `${Math.round(x.gto)}%` : '--'}</b>
              {x.diff != null ? (
                <span className={`num mda-hand-pp${Math.abs(x.diff) >= DIFF_NOTABLE_PP ? (x.diff > 0 ? ' mda-pp-more' : ' mda-pp-less') : ''}`}>
                  {' '}
                  ({ppText(x.diff)} {tr('п.п.', 'p.p.')})
                </span>
              ) : null}
            </div>
          );
        })}
        {!compared ? (
          <div className="faint mda-hand-foot">
            {gw <= 0 && fw <= 0
              ? tr('Рука не доходит до спота ни у поля, ни в GTO', 'The hand reaches the spot neither in the field nor in GTO')
              : tr(
                  `Рука почти не доходит до спота у ${fw < DIFF_MIN_REACH ? 'поля' : 'GTO'} — частоты не сравниваются`,
                  `The hand hardly reaches the spot in ${fw < DIFF_MIN_REACH ? 'the field' : 'GTO'}: frequencies are not compared`
                )}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function fmtDate(sec: number, isEn: boolean): string {
  return new Date(sec * 1000).toLocaleDateString(isEn ? 'en-US' : 'ru-RU', { day: 'numeric', month: 'short', year: 'numeric' });
}

/** Where a manual node comes from and what can be done with it (the GTO side's header line). */
function ManualHead({
  m,
  spotPath,
  setId,
  templateNode,
  templateName,
  onEdit,
  onDelete,
}: {
  m: MdaManualMeta;
  spotPath: string;
  setId: string;
  templateNode: boolean;
  templateName: string;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const { tr, isEn } = useI18n();
  const [confirm, setConfirm] = useState(false);
  const elsewhere = m.origin_set_id !== setId || m.origin_path !== spotPath;
  return (
    <div className="mda-manual-head">
      <div className="mda-sample">
        <span className="pd-badge mda-manual-badge">{tr('вручную', 'manual')}</span>
        {m.note ? (
          <b className="mda-gto-tname" title={m.note}>
            {m.note}
          </b>
        ) : (
          <span className="faint">{tr('источник не указан', 'no source given')}</span>
        )}
        <span className="faint" title={tr(`Создан ${fmtDate(m.created_at, isEn)}`, `Created ${fmtDate(m.created_at, isEn)}`)}>
          {fmtDate(m.updated_at, isEn)}
        </span>
        <span className="mda-manual-btns">
          <button type="button" className="pd-btn xs" onClick={onEdit} title={tr('Изменить ренжи этого узла', 'Edit the ranges of this node')}>
            <PenLine size={12} /> {tr('Изменить', 'Edit')}
          </button>
          <button
            type="button"
            className={`pd-btn xs ${confirm ? 'danger' : 'ghost-danger'}`}
            onClick={() => (confirm ? onDelete() : setConfirm(true))}
            onMouseLeave={() => setConfirm(false)}
            title={tr('Удалить узел, заданный вручную', 'Delete the node entered by hand')}
          >
            <Trash2 size={12} /> {confirm ? tr('Точно удалить?', 'Delete it?') : tr('Удалить', 'Delete')}
          </button>
        </span>
      </div>
      {elsewhere || templateNode ? (
        <div className="faint mda-manual-sub">
          {elsewhere ? tr(`Задан для ${m.origin_set}: ${m.origin_path}. `, `Entered for ${m.origin_set}: ${m.origin_path}. `) : null}
          {templateNode
            ? tr(`Показан вместо узла шаблона «${templateName}» — удалите, чтобы вернуть шаблонный.`, `Shown instead of the node of “${templateName}”; delete it to get the template's back.`)
            : null}
        </div>
      ) : null}
    </div>
  );
}

/** The GTO node of the spot, drawn as the second chart of a compare. */
function GtoPanel({
  gto,
  field,
  setId,
  templateName,
  templateNode,
  onManualNew,
  onManualEdit,
  onManualDelete,
  format,
  onFormat,
  hover,
  pinned,
  onHover,
  onPin,
  onNotice,
}: {
  gto: MdaGtoSide;
  field: MdaSpot | undefined;
  setId: string;
  templateName: string;
  /** The template has a node for the spot (hidden under a manual one). */
  templateNode: boolean;
  onManualNew: () => void;
  onManualEdit: (id: string) => void;
  onManualDelete: (id: string) => void;
  format: RangeFormat;
  onFormat: (f: RangeFormat) => void;
  hover: string | null;
  pinned: string | null;
  onHover: (h: string | null) => void;
  onPin: (h: string) => void;
  onNotice: (msg: string) => void;
}) {
  const { tr } = useI18n();
  return (
    <div className="mda-spot is-narrow mda-gto-spot">
      <div className="mda-spot-head">
        <div className="mda-spot-title">
          <span className="pd-badge mda-gto-badge">GTO</span>
          <span className="pd-badge mda-hero">{gto.hero}</span>
          <span className="mda-spot-what">{spotTitle(gto.line, tr)}</span>
          <span
            className="faint mda-spot-path"
            title={gto.manual ? `${tr('Задан вручную для', 'Entered by hand for')} ${gto.manual.origin_set}: ${gto.path}` : `${templateName}\n${gto.path}`}
          >
            {gto.path}
          </span>
        </div>
        <LineChain line={gto.line} hero={gto.hero} />
        {gto.manual ? (
          <ManualHead
            m={gto.manual}
            spotPath={field?.path ?? ''}
            setId={setId}
            templateNode={templateNode}
            templateName={templateName}
            onEdit={() => onManualEdit(gto.manual!.id)}
            onDelete={() => onManualDelete(gto.manual!.id)}
          />
        ) : (
          <div className="mda-sample">
            {tr('Шаблон', 'Template')}: <b className="mda-gto-tname" title={templateName}>{templateName}</b>
            <button
              type="button"
              className="pd-btn xs ghost mda-manual-new"
              onClick={onManualNew}
              title={tr(
                'Вставить ренжи этого спота из другого солвера текстом — они встанут вместо узла шаблона',
                'Paste the ranges of this spot from another solver as text; they replace the template node'
              )}
            >
              <PenLine size={12} /> {tr('Задать вручную', 'Enter by hand')}
            </button>
          </div>
        )}
      </div>
      <div className="mda-body">
        <div className="mda-mgrid" onMouseLeave={() => onHover(null)}>
          <MdaMatrix spot={gto} hover={hover} pinned={pinned} onHover={onHover} onPin={onPin} />
        </div>
        <div className="mda-side">
          <Legend spot={gto} source="gto" format={format} onFormat={onFormat} onNotice={onNotice} />
          <GtoHandPanel gto={gto} field={field} hand={hover ?? pinned} />
        </div>
      </div>
    </div>
  );
}

/** Why the GTO side is empty, and where to go instead. */
function GtoMissPanel({
  miss,
  error,
  templateName,
  nearest,
  onGo,
  onManual,
}: {
  miss?: MdaGtoMiss;
  error?: string;
  templateName: string;
  nearest: string | null;
  onGo: (path: string) => void;
  /** Opens the form to enter the GTO of the spot by hand. */
  onManual: () => void;
}) {
  const { tr } = useI18n();
  let title = tr('Загрузка…', 'Loading…');
  let text: string | null = null;
  let go: { path: string; label: string } | null = null;
  if (error) {
    title = tr('GTO для этого спота не загрузился', 'GTO for this spot did not load');
    text = error;
  } else if (miss?.code === 'taken' && miss.other_path) {
    title = tr('Узел GTO отдан соседнему споту', 'The GTO node belongs to a neighbouring spot');
    text = tr(
      `В шаблоне эта линия одна, а у поля таких спотов несколько: узел сопоставлен со спотом с более близкими размерами — ${miss.other_path}.`,
      `The template has this line once and the field several times: the node goes to the spot with the nearest sizes, ${miss.other_path}.`
    );
    go = { path: miss.other_path, label: tr('Открыть этот спот', 'Open that spot') };
  } else if (miss?.code === 'allin') {
    title = tr('В GTO-шаблоне этого спота нет', 'The GTO template has no such spot');
    const pos = miss.pos ?? '';
    text = miss.field_allin
      ? tr(
          `В шаблоне эта линия есть, но ${pos} там рейзит до ${fmtBb(miss.gto_bb)} bb, а в споте поля — олл-ин. Это разные споты, сравнивать их нельзя.`,
          `The template has this line, but there ${pos} raises to ${fmtBb(miss.gto_bb)} bb, while in the field's spot it is an all-in. Different spots: not compared.`
        )
      : tr(
          `В шаблоне эта линия есть, но ${pos} там идёт олл-ин (${fmtBb(miss.gto_bb)} bb), а в споте поля — рейз до ${fmtBb(miss.field_bb)} bb. Это разные споты, сравнивать их нельзя.`,
          `The template has this line, but there ${pos} goes all-in (${fmtBb(miss.gto_bb)} bb), while in the field's spot it raises to ${fmtBb(miss.field_bb)} bb. Different spots: not compared.`
        );
  } else if (miss) {
    title = tr('В GTO-шаблоне этого спота нет', 'The GTO template has no such spot');
    text = tr(
      `В «${templateName}» нет узла с такой линией (в паке обычно нет 5-бетов и большинства мультивеев).`,
      `“${templateName}” has no node with this line (packs usually have no 5-bets and few multiway spots).`
    );
  }
  if (!go && nearest && (miss || error)) go = { path: nearest, label: tr('К ближайшему споту с GTO', 'To the nearest spot with GTO') };
  return (
    <div className="mda-spot mda-gto-miss" role={miss || error ? 'status' : undefined}>
      <b>{title}</b>
      {text ? <p>{text}</p> : null}
      {miss ? (
        <div className="mda-manual-offer">
          <button type="button" className="pd-btn sm gold" onClick={onManual}>
            <PenLine size={13} /> {tr('Задать GTO вручную', 'Enter GTO by hand')}
          </button>
          <span className="faint">
            {tr(
              'Вставьте ренжи действий этого спота из другого солвера (GTO Wizard и т. п.) текстом — сравнение заработает и для других типов игроков.',
              'Paste the action ranges of this spot from another solver (GTO Wizard etc.) as text; the compare then works for the other player types too.'
            )}
          </span>
        </div>
      ) : null}
      {go ? (
        <button type="button" className="pd-btn sm mda-gto-go" onClick={() => onGo(go!.path)} title={go.path}>
          <ArrowUpLeft size={13} /> {go.label}
          <span className="faint mda-gto-go-path">{go.path}</span>
        </button>
      ) : null}
    </div>
  );
}

function diffCaption(kind: 'F' | 'C' | 'R', d: number, tr: Tr, lang: 'ru' | 'en'): string {
  const n = num1(Math.abs(d), lang, true);
  if (Math.abs(d) < SAME_PP) return tr('как в GTO', 'as in GTO');
  const more = d > 0;
  if (kind === 'F') return more ? tr(`поле фолдит на ${n} п.п. чаще GTO`, `the field folds ${n} p.p. more often than GTO`) : tr(`поле фолдит на ${n} п.п. реже GTO`, `the field folds ${n} p.p. less often than GTO`);
  if (kind === 'C') return more ? tr(`поле коллирует на ${n} п.п. чаще GTO`, `the field calls ${n} p.p. more often than GTO`) : tr(`поле коллирует на ${n} п.п. реже GTO`, `the field calls ${n} p.p. less often than GTO`);
  return more ? tr(`поле рейзит на ${n} п.п. чаще GTO`, `the field raises ${n} p.p. more often than GTO`) : tr(`поле рейзит на ${n} п.п. реже GTO`, `the field raises ${n} p.p. less often than GTO`);
}

/** Where the field leaves GTO in the spot: fold / call / raise as shares of the spot, and the
 *  switch of the difference map. */
function DiffBar({ diff, manual, mode, onMode }: { diff: MdaGtoDiff; manual?: boolean; mode: DiffMode; onMode: (m: DiffMode) => void }) {
  const { tr, isEn } = useI18n();
  const loc = isEn ? 'en-US' : 'ru-RU';
  const lang = isEn ? 'en' : 'ru';
  const fmtP = (v: number) => `${v.toLocaleString(loc, { maximumFractionDigits: 1, minimumFractionDigits: 1 })}%`;
  const fmtC = (v: number) => v.toLocaleString(loc, { maximumFractionDigits: 1 });
  const name = { F: tr('Фолд', 'Fold'), C: tr('Колл', 'Call'), R: tr('Рейз + олл-ин', 'Raise + all-in') };
  const color = { F: KIND_COLOR.F, C: KIND_COLOR.C, R: KIND_COLOR.R };
  return (
    <div className="pd-panel mda-diffbar">
      <div className="mda-diffbar-head">
        <b>{tr('Поле против GTO', 'Field vs GTO')}</b>
        {manual ? (
          <span className="pd-badge mda-manual-badge" title={tr('GTO этого спота задан вручную', 'The GTO of this spot is entered by hand')}>
            {tr('вручную', 'manual')}
          </span>
        ) : null}
        <span className="faint" title={tr('Доли считаются от рук, дошедших до спота у каждой стороны', 'Shares are of the hands reaching the spot on each side')}>
          {tr('доли от спота · до спота доходит: поле', 'shares of the spot · reaching it: field')} <span className="num">{fmtC(diff.field_reach)}</span> ·
          GTO <span className="num">{fmtC(diff.gto_reach)}</span> {tr('комбо', 'combos')}
        </span>
        <span className="mda-diffbar-mode">
          <span className="dim">{tr('Отличия на чарте поля', 'Differences on the field chart')}</span>
          <span className="pd-seg" role="group" aria-label={tr('Подсветка отличий', 'Highlight differences')}>
            <button type="button" aria-pressed={mode === 'off'} onClick={() => onMode('off')}>
              {tr('выкл', 'off')}
            </button>
            <button
              type="button"
              aria-pressed={mode === 'continue'}
              onClick={() => onMode('continue')}
              title={tr('Где поле продолжает (не фолдит) заметно чаще или реже GTO', 'Where the field goes on (does not fold) notably more or less often than GTO')}
            >
              {tr('продолжение', 'going on')}
            </button>
            <button
              type="button"
              aria-pressed={mode === 'raise'}
              onClick={() => onMode('raise')}
              title={tr('Где поле рейзит (с олл-инами) заметно чаще или реже GTO', 'Where the field raises (all-ins in) notably more or less often than GTO')}
            >
              {tr('рейз', 'raise')}
            </button>
          </span>
        </span>
      </div>
      <div className="mda-diffbar-rows">
        {diff.rows.map((r) => {
          const big = Math.abs(r.diff) >= SAME_PP;
          return (
            <div key={r.kind} className="mda-diffrow">
              <span className="mda-diffrow-name">
                <span className="mda-swatch sm" style={{ background: color[r.kind] }} />
                {name[r.kind]}
              </span>
              <span className="mda-diffrow-vals num">
                {tr('поле', 'field')} <b>{fmtP(r.field)}</b> · GTO <b>{fmtP(r.gto)}</b>
              </span>
              <span className={`mda-diffrow-pp num${big ? (r.diff > 0 ? ' mda-pp-more' : ' mda-pp-less') : ''}`}>
                {big ? `${ppText1(r.diff, lang)} ${tr('п.п.', 'p.p.')}` : '≈ 0'}
              </span>
              <span className="mda-diffrow-cap dim">{diffCaption(r.kind, r.diff, tr, lang)}</span>
            </div>
          );
        })}
      </div>
      {mode !== 'off' ? (
        <div className="mda-diffbar-legend faint">
          <span className="mda-swatch sm" style={{ background: 'var(--mda-more)' }} />
          {mode === 'continue' ? tr('поле продолжает чаще GTO', 'the field goes on more often') : tr('поле рейзит чаще GTO', 'the field raises more often')}
          <span className="mda-swatch sm" style={{ background: 'var(--mda-less)', marginLeft: 12 }} />
          {tr('реже', 'less often')}
          <span>
            {' '}
            ·{' '}
            {tr(
              `закрашено от ${DIFF_NOTABLE_PP} п.п.; бледнее — рука редко доходит до спота; без цвета и числа — у одной из сторон рука почти не доходит`,
              `painted from ${DIFF_NOTABLE_PP} p.p.; paler: the hand rarely reaches the spot; no colour or number: it hardly reaches it on one side`
            )}
          </span>
        </div>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// GTO entered by hand
// ---------------------------------------------------------------------------------------------

const EMPTY_TEXTS: ManualTexts = { fold: '', pass: '', raise: '', allin: '', range: '' };

function kindLabel(k: MdaKind, size: number | null): string {
  if (k === 'C') return 'Call';
  if (k === 'X') return 'Check';
  if (k === 'R') return size != null ? `Raise ${fmtBb(size)}` : 'Raise';
  if (k === 'A') return 'All-in';
  return 'Fold';
}

/**
 * The form of a GTO node entered by hand: one text per action (the copy format of the tab: the
 * weight of a hand is the share of it that reaches the spot and takes the action), a live preview,
 * save only without errors.
 */
function ManualForm({
  spot,
  setId,
  setName,
  existing,
  templateRaise,
  onClose,
  onSaved,
}: {
  spot: MdaSpot;
  setId: string;
  setName: string;
  existing: MdaManualNode | null;
  /** The raise size of the template's node of the spot, offered for a new node. */
  templateRaise?: number;
  onClose: () => void;
  onSaved: (m: MdaManualMeta) => void;
}) {
  const { tr, isEn } = useI18n();
  const lang = isEn ? 'en' : 'ru';
  const loc = isEn ? 'en-US' : 'ru-RU';
  const passKind: 'C' | 'X' = spot.actions.some((a) => a.kind === 'X') && !spot.actions.some((a) => a.kind === 'C') ? 'X' : 'C';
  /** The hero has not acted yet: every hand reaches the spot. */
  const firstDecision = !spot.line.some((s) => s.hero);
  const [texts, setTexts] = useState<ManualTexts>(() => ({ ...EMPTY_TEXTS, ...(existing?.texts ?? {}) }));
  const [size, setSize] = useState<string>(() => {
    const r = existing ? existing.actions.find((a) => a.kind === 'R')?.size : templateRaise;
    return r != null ? String(r) : '';
  });
  const [note, setNote] = useState<string>(() => existing?.note ?? getUiPref<string>(PREF_MANUAL_NOTE, ''));
  const [allReach, setAllReach] = useState<boolean>(existing?.all_reach ?? false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [hover, setHover] = useState<string | null>(null);
  const [confirmClose, setConfirmClose] = useState(false);
  const useAll = allReach && !texts.range.trim();
  const built = useMemo(() => buildManualNode(texts, { passKind, allReach: useAll, lang }), [texts, passKind, useAll, lang]);
  const sizeText = size.trim().replace(',', '.');
  const sizeNum = sizeText ? Number(sizeText) : null;
  const sizeBad = sizeNum != null && !(Number.isFinite(sizeNum) && sizeNum > 0 && sizeNum <= 1000);
  const dirty = Object.values(texts).some((v) => v.trim()) && JSON.stringify(texts) !== JSON.stringify({ ...EMPTY_TEXTS, ...(existing?.texts ?? {}) });
  const canSave = built.ok && !sizeBad && !saving;
  const fmtC = (v: number) => v.toLocaleString(loc, { maximumFractionDigits: 1 });
  const fmtP = (v: number) => `${num1(v, lang)}%`;

  const chart: ChartSpot = useMemo(() => {
    const actions: MdaAction[] = built.actions.map((a) => ({
      label: kindLabel(a.kind, a.kind === 'R' && !sizeBad ? sizeNum : null),
      kind: a.kind,
      combos: a.combos,
      pct: (100 * a.combos) / 1326,
      share: a.share,
    }));
    const hands: ChartSpot['hands'] = {};
    for (const [h, ws] of Object.entries(built.hands)) {
      const w = ws.reduce((a, x) => a + x, 0);
      hands[h] = { w, f: ws.map((x) => (w > 0 ? x / w : 0)) };
    }
    return { actions, reach: built.reach, hands };
  }, [built, sizeNum, sizeBad]);

  const close = () => {
    if (dirty && !confirmClose) {
      setConfirmClose(true);
      return;
    }
    onClose();
  };

  const save = async () => {
    if (!canSave) return;
    setSaving(true);
    setSaveError(null);
    try {
      const actions = built.actions.map((a) => (a.kind === 'R' && sizeNum != null ? { kind: a.kind, size: sizeNum } : { kind: a.kind }));
      const hands = Object.fromEntries(Object.entries(built.hands).map(([h, ws]) => [h, ws.map((x) => Math.round(x * 1e6) / 1e6)]));
      const meta = await mdaApi.manualSave({
        id: existing?.id,
        set: setId,
        path: spot.path,
        note: note.trim(),
        actions,
        hands,
        texts,
        all_reach: useAll,
      });
      if (note.trim()) setUiPref(PREF_MANUAL_NOTE, note.trim());
      onSaved(meta);
    } catch (e) {
      setSaveError(errText(e));
    } finally {
      setSaving(false);
    }
  };

  const fields: { f: ManualField; label: string; kind: MdaKind | null; hint: string }[] = [
    { f: 'fold', label: 'Fold', kind: 'F', hint: tr('можно не вставлять, если задан весь диапазон', 'may be left out if the whole range is given') },
    { f: 'pass', label: passKind === 'X' ? 'Check' : 'Call', kind: passKind, hint: '' },
    { f: 'raise', label: 'Raise', kind: 'R', hint: '' },
    { f: 'allin', label: 'All-in', kind: 'A', hint: '' },
    {
      f: 'range',
      label: tr('Весь диапазон, дошедший до спота', 'Whole range reaching the spot'),
      kind: null,
      hint: tr('необязательно; без Fold фолд = диапазон − остальные действия', 'optional; without Fold, fold = range − the other actions'),
    },
  ];
  const unparsed = fields.flatMap(({ f, label }) => (built.parsed[f]?.unparsed ?? []).map((u) => ({ label, ...u })));
  const noFold = !texts.fold.trim() && !texts.range.trim() && !useAll;
  const hovered = hover ? built.hands[hover] : undefined;

  return (
    <div className="pd-modal-backdrop" onKeyDown={(e) => e.key === 'Escape' && close()}>
      <div className="pd-modal wide mda-mf" role="dialog" aria-modal="true" aria-label={tr('GTO вручную', 'GTO by hand')}>
        <div className="pd-modal-head">
          <h3>
            {existing ? tr('Изменить GTO, заданный вручную', 'Edit the GTO entered by hand') : tr('Задать GTO вручную', 'Enter GTO by hand')}
          </h3>
          <span className="mda-mf-spot">
            <span className="pd-badge gold mda-set-badge">{setName}</span>
            <span className="pd-badge mda-hero">{spot.hero}</span>
            <span className="mda-spot-what">{spotTitle(spot.line, tr)}</span>
            <span className="faint mda-spot-path">{spot.path}</span>
          </span>
          <button type="button" className="pd-btn icon-only xs ghost" onClick={close} title={tr('Закрыть', 'Close')}>
            <X size={13} />
          </button>
        </div>
        <div className="pd-modal-body mda-mf-body">
          <div className="mda-mf-left">
            <LineChain line={spot.line} hero={spot.hero} />
            <p className="dim mda-mf-intro">
              {tr(
                'Вставьте ренж каждого действия текстом — как его даёт солвер или кнопка «Копировать»: AA,KK,AKs:0.75,A5s:25%. Вес руки — доля руки, которая доходит до спота и делает это действие. Пустое поле — действия нет. Один узел работает для всех типов игроков.',
                'Paste the range of each action as text, as a solver or the “Copy” button gives it: AA,KK,AKs:0.75,A5s:25%. The weight of a hand is the share of it that reaches the spot and takes the action. An empty field means no such action. One node serves every player type.'
              )}
            </p>
            {existing && (existing.origin_set_id !== setId || existing.origin_path !== spot.path) ? (
              <div className="mda-note">
                {tr(
                  `Узел задан для ${existing.origin_set}: ${existing.origin_path} — правка меняет его для всех типов игроков.`,
                  `The node was entered for ${existing.origin_set}: ${existing.origin_path}; editing changes it for every player type.`
                )}
              </div>
            ) : null}
            {fields.map(({ f, label, kind, hint }) => {
              const p = built.parsed[f];
              const act = built.actions.find((a) => a.field === f);
              const bad = (p?.unparsed.length ?? 0) + (p?.errors.length ?? 0);
              const hands = p ? Object.values(p.weights).filter((w) => w > 0).length : 0;
              const combos = p ? Object.entries(p.weights).reduce((a, [h, w]) => a + classCombos(h) * w, 0) : 0;
              const rangeOff = f === 'range' && useAll;
              return (
                <div key={f} className={`mda-mf-field${bad ? ' is-bad' : ''}`}>
                  <div className="mda-mf-label">
                    {kind ? <span className="mda-swatch sm" style={{ background: KIND_COLOR[kind] }} /> : null}
                    <b>{label}</b>
                    {f === 'raise' ? (
                      <label className="mda-mf-size">
                        {tr('размер', 'size')}
                        <input
                          className={`pd-input xs${sizeBad ? ' is-bad' : ''}`}
                          value={size}
                          inputMode="decimal"
                          placeholder="bb"
                          onChange={(e) => setSize(e.target.value)}
                          aria-label={tr('Размер рейза, bb', 'Raise size, bb')}
                        />
                        bb
                      </label>
                    ) : null}
                    <span className="mda-mf-stat">
                      {bad ? (
                        <span className="mda-mf-bad">{tr(`ошибок: ${bad}`, `${bad} issues`)}</span>
                      ) : p ? (
                        <>
                          {tr(`${hands} рук · ${fmtC(combos)} комбо`, `${hands} hands · ${fmtC(combos)} combos`)}
                          {act && act.field !== 'range' ? ` · ${fmtP(act.share)} ${tr('от спота', 'of spot')}` : ''}
                          {p.decimalComma ? <span className="faint"> · {tr('запятые прочитаны как десятичные', 'commas read as decimal')}</span> : null}
                        </>
                      ) : f === 'fold' && built.foldFrom && built.foldFrom !== 'text' ? (
                        (() => {
                          const fa = built.actions.find((a) => a.kind === 'F');
                          return (
                            <span className="faint">
                              {built.foldFrom === 'all' ? tr('= все руки − действия', '= all hands − the actions') : tr('= диапазон − действия', '= range − the actions')}
                              {fa ? ` · ${fmtP(fa.share)} ${tr('от спота', 'of spot')}` : ''}
                            </span>
                          );
                        })()
                      ) : rangeOff ? (
                        <span className="faint">{tr('все руки на 100%', 'all hands at 100%')}</span>
                      ) : hint ? (
                        <span className="faint">{hint}</span>
                      ) : null}
                    </span>
                  </div>
                  <textarea
                    className="pd-input mda-mf-text"
                    rows={f === 'range' ? 2 : 3}
                    spellCheck={false}
                    value={texts[f]}
                    disabled={rangeOff}
                    placeholder={rangeOff ? tr('все руки доходят на 100%', 'every hand reaches fully') : f === 'raise' ? 'AA,KK,AKs:0.75,A5s:0.25' : ''}
                    onChange={(e) => {
                      const v = e.target.value;
                      setConfirmClose(false);
                      setTexts((t) => ({ ...t, [f]: v }));
                    }}
                  />
                </div>
              );
            })}
            {firstDecision ? (
              <label className="mda-mf-check" title={tr('Герой ещё не действовал: до спота доходят все руки', 'The hero has not acted yet: every hand reaches the spot')}>
                <input type="checkbox" checked={allReach} disabled={!!texts.range.trim()} onChange={(e) => setAllReach(e.target.checked)} />
                {tr(
                  'Первое решение героя: все руки доходят до спота на 100% (фолд = всё, что не в других действиях)',
                  'The hero’s first decision: every hand reaches the spot fully (fold = all not in the other actions)'
                )}
              </label>
            ) : null}
          </div>
          <div className="mda-mf-right">
            <div className="mda-mf-matrix" onMouseLeave={() => setHover(null)}>
              <MdaMatrix spot={chart} hover={hover} pinned={null} onHover={setHover} onPin={() => undefined} />
            </div>
            <div className="mda-mf-hand dim">
              {hover ? (
                <>
                  <b>{hover}</b>{' '}
                  {hovered
                    ? `${chart.actions.map((a, i) => `${a.label} ${(Math.round(hovered[i] * 100) / 100).toFixed(2)}`).join(' · ')} · ${tr('до спота', 'reaches')} ${(Math.round(hovered.reduce((a, x) => a + x, 0) * 100) / 100).toFixed(2)}`
                    : tr('не доходит до спота', 'does not reach the spot')}
                </>
              ) : (
                tr('Наведите на руку — её веса по действиям.', 'Hover a hand: its weights per action.')
              )}
            </div>
            <div className="mda-mf-acts">
              {chart.actions.map((a, i) => (
                <div key={i} className="mda-mf-act">
                  <span className="mda-swatch sm" style={{ background: KIND_COLOR[a.kind] }} />
                  <span className="mda-mf-act-name">{a.label}</span>
                  <span className="num">
                    {fmtC(a.combos)} {tr('комбо', 'combos')}
                  </span>
                  <b className="num">{fmtP(a.share)}</b>
                </div>
              ))}
              <div className="mda-mf-act faint">
                <span />
                <span className="mda-mf-act-name">{tr('До спота доходит', 'Reaching the spot')}</span>
                <span className="num">
                  {fmtC(built.reach)} {tr('комбо', 'combos')}
                </span>
                <span className="num">{fmtP((100 * built.reach) / 1326)}</span>
              </div>
            </div>
            {built.errors.length ? (
              <ul className="mda-mf-errors" role="alert">
                {built.errors.slice(0, 8).map((e, i) => (
                  <li key={i}>{e}</li>
                ))}
                {built.errors.length > 8 ? <li>{tr(`… и ещё ${built.errors.length - 8}`, `… and ${built.errors.length - 8} more`)}</li> : null}
              </ul>
            ) : null}
            {noFold && firstDecision ? (
              <button type="button" className="pd-btn sm mda-mf-allin" onClick={() => setAllReach(true)}>
                {tr('Это первое решение героя — все руки доходят на 100%', 'It is the hero’s first decision: every hand reaches fully')}
              </button>
            ) : null}
            {unparsed.length ? (
              <div className="mda-mf-unparsed">
                <b>{tr('Не разобрано', 'Not understood')}</b>
                <ul>
                  {unparsed.slice(0, 12).map((u, i) => (
                    <li key={i}>
                      <span className="dim">{u.label}:</span> <code>{u.text}</code> — {u.reason}
                    </li>
                  ))}
                  {unparsed.length > 12 ? <li>{tr(`… и ещё ${unparsed.length - 12}`, `… and ${unparsed.length - 12} more`)}</li> : null}
                </ul>
              </div>
            ) : null}
            {built.notes.length ? (
              <ul className="mda-mf-notes dim">
                {built.notes.map((n, i) => (
                  <li key={i}>{n}</li>
                ))}
              </ul>
            ) : null}
            {sizeBad ? <div className="mda-mf-errors">{tr('Размер рейза — число bb больше 0.', 'The raise size is a number of bb above 0.')}</div> : null}
          </div>
        </div>
        <div className="pd-modal-foot mda-mf-foot">
          <label className="mda-mf-note">
            {tr('Источник', 'Source')}
            <input
              className="pd-input xs"
              value={note}
              maxLength={200}
              placeholder={tr('например: GTO Wizard, NL50 100bb', 'e.g. GTO Wizard, NL50 100bb')}
              onChange={(e) => setNote(e.target.value)}
            />
          </label>
          {saveError ? <span className="mda-mf-bad">{saveError}</span> : null}
          {confirmClose ? <span className="mda-mf-bad">{tr('Текст не сохранён — закрыть всё равно?', 'The text is not saved: close anyway?')}</span> : null}
          <button type="button" className={`pd-btn${confirmClose ? ' danger' : ' ghost'}`} onClick={close}>
            {confirmClose ? tr('Закрыть без сохранения', 'Close without saving') : tr('Отмена', 'Cancel')}
          </button>
          <button
            type="button"
            className="pd-btn gold"
            disabled={!canSave}
            onClick={() => void save()}
            title={canSave ? undefined : tr('Сохранить можно, когда нет ошибок', 'It can be saved once there are no errors')}
          >
            <Check size={14} /> {saving ? tr('Сохранение…', 'Saving…') : tr('Сохранить', 'Save')}
          </button>
        </div>
      </div>
    </div>
  );
}

/** A manual node record that cannot be read: why, and a delete with a confirmation. */
function BrokenManual({ b, onDelete }: { b: MdaManualBroken; onDelete: () => void }) {
  const { tr } = useI18n();
  const [confirm, setConfirm] = useState(false);
  const where = b.origin_path ? `${b.origin_set ? `${b.origin_set}: ` : ''}${b.origin_path}` : b.id;
  return (
    <div className="mda-manual-broken-row">
      <span>
        <b>{tr('Узел GTO, заданный вручную, не читается', 'A GTO node entered by hand cannot be read')}</b> — {where}: {b.message}.{' '}
        {tr('Удалите его и задайте заново.', 'Delete it and enter it again.')}
      </span>
      <button
        type="button"
        className={`pd-btn xs ${confirm ? 'danger' : 'ghost-danger'}`}
        onClick={() => (confirm ? onDelete() : setConfirm(true))}
        onMouseLeave={() => setConfirm(false)}
      >
        <Trash2 size={12} /> {confirm ? tr('Точно удалить?', 'Delete it?') : tr('Удалить', 'Delete')}
      </button>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// Sets: empty state and management
// ---------------------------------------------------------------------------------------------

interface ImportResult {
  file: string;
  name?: string;
  spots?: number;
  replaced?: boolean;
  issues?: MdaIssue[];
  error?: string;
}

function ImportReport({ results, onClose }: { results: ImportResult[]; onClose: () => void }) {
  const { tr } = useI18n();
  const [open, setOpen] = useState<number | null>(null);
  return (
    <div className="mda-import-report">
      {results.map((r, i) => (
        <div key={i} className={r.error ? 'mda-imp-bad' : undefined}>
          <b>{r.name ?? r.file}</b>{' '}
          {r.error ? (
            <span>— {r.error}</span>
          ) : (
            <span>
              — {tr(`принято спотов: ${r.spots}`, `spots read: ${r.spots}`)}
              {r.replaced ? tr(' (набор заменён)', ' (set replaced)') : ''}
              {r.issues && r.issues.length > 0 ? (
                <>
                  {' · '}
                  <button type="button" className="pd-btn xs ghost" onClick={() => setOpen(open === i ? null : i)}>
                    {tr(`не разобрано: ${r.issues.length}`, `not read: ${r.issues.length}`)}
                  </button>
                </>
              ) : (
                tr(' · всё разобрано', ' · everything read')
              )}
            </span>
          )}
          {open === i && r.issues ? (
            <ul className="mda-issues">
              {r.issues.map((x, j) => (
                <li key={j}>
                  <b>{x.path}</b> — {x.reason}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ))}
      <button type="button" className="pd-btn icon-only xs ghost mda-imp-close" onClick={onClose} title={tr('Закрыть', 'Close')}>
        <X size={12} />
      </button>
    </div>
  );
}

function SetsMenu({
  sets,
  onDelete,
  onImport,
  onClose,
}: {
  sets: MdaSetMeta[];
  onDelete: (id: string) => void;
  onImport: () => void;
  onClose: () => void;
}) {
  const { tr } = useI18n();
  const [confirm, setConfirm] = useState<string | null>(null);
  return (
    <div className="pd-panel mda-sets-menu" onMouseLeave={() => setConfirm(null)}>
      <div className="mda-sets-head">
        <b>{tr('Наборы MDA', 'MDA sets')}</b>
        <button type="button" className="pd-btn icon-only xs ghost" onClick={onClose} title={tr('Закрыть', 'Close')}>
          <X size={12} />
        </button>
      </div>
      <table className="pd-table mda-sets-table">
        <tbody>
          {sets.map((s) => (
            <tr key={s.id}>
              <td>
                <b>{s.name}</b>
                <div className="faint">{s.list_name || `${s.limit} ${s.table_size} ${s.ante}`}</div>
              </td>
              <td className="num">
                {s.spots} {tr('спотов', 'spots')}
                {s.unrecognized ? <div className="mda-warn">{tr(`не разобрано ${s.unrecognized}`, `${s.unrecognized} not read`)}</div> : null}
              </td>
              <td className="faint" title={tr(`Файл: ${s.source_file}`, `File: ${s.source_file}`)}>
                {s.saved_at ? new Date(s.saved_at).toLocaleDateString() : ''}
              </td>
              <td>
                <button
                  type="button"
                  className={`pd-btn xs ${confirm === s.id ? 'danger' : 'ghost-danger'}`}
                  onClick={() => (confirm === s.id ? onDelete(s.id) : setConfirm(s.id))}
                  title={tr('Удалить набор', 'Remove the set')}
                >
                  <Trash2 size={12} />
                  {confirm === s.id ? tr('Удалить?', 'Remove?') : null}
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <button type="button" className="pd-btn sm" onClick={onImport}>
        <Upload size={13} /> {tr('Импортировать файлы…', 'Import files…')}
      </button>
      <div className="faint mda-sets-hint">
        {tr(
          'Повторный импорт выгрузки того же лимита и типа игрока заменяет набор.',
          'Importing an export of the same pool and player type again replaces the set.'
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// View
// ---------------------------------------------------------------------------------------------

export function MdaView({ visible }: { visible: boolean }) {
  const { tr } = useI18n();
  const [sets, setSets] = useState<MdaSetMeta[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [setId, setSetId] = useState<string>(() => getUiPref<string>(PREF_SET, ''));
  const [compareId, setCompareId] = useState<string>(() => getUiPref<string>(PREF_COMPARE, ''));
  const [trees, setTrees] = useState<Record<string, MdaTree>>({});
  const [selected, setSelected] = useState<string | null>(() => getUiPref<string | null>(PREF_SELECTED, null));
  const [spotPath, setSpotPath] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(getUiPref<string[]>(PREF_EXPANDED, [])));
  const [revealKey, setRevealKey] = useState(0);
  /** The set whose tree has had the selected spot's branch opened (once per set shown). */
  const revealedFor = useRef('');
  const [query, setQuery] = useState('');
  const [spots, setSpots] = useState<Record<string, MdaSpot>>({});
  const [compareMatch, setCompareMatch] = useState<{ key: string; path: string | null; exact: boolean; error?: string } | null>(null);
  /** Sets whose tree could not be read (a broken record): the message, shown instead of the tree. */
  const [treeErrors, setTreeErrors] = useState<Record<string, string>>({});
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [switchNote, setSwitchNote] = useState<string | null>(null);
  const [hover, setHover] = useState<string | null>(null);
  const [pinned, setPinned] = useState<string | null>(null);
  const [format, setFormatState] = useState<RangeFormat>(() => (getUiPref<string>(PREF_FORMAT, 'weighted') === 'plain' ? 'plain' : 'weighted'));
  const [importing, setImporting] = useState<string | null>(null);
  const [importResults, setImportResults] = useState<ImportResult[] | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  /** Solver templates of the GTO tab (chart templates are never offered); `null` until read. */
  const [gtoTemplates, setGtoTemplates] = useState<GtoTemplateMeta[] | null>(null);
  /** The GTO tab's template when it is a solver one, else the HUD's. */
  const [gtoDefault, setGtoDefault] = useState<string | null>(null);
  const [gtoTemplateId, setGtoTemplateId] = useState<string>(() => getUiPref<string>(PREF_GTO_TEMPLATE, ''));
  const [gtoOnly, setGtoOnlyState] = useState<boolean>(() => getUiPref<boolean>(PREF_GTO_ONLY, false) === true);
  const [diffMode, setDiffModeState] = useState<DiffMode>(() => readDiffMode());
  /** Spots with a node (all, and those entered by hand), per `set|template@imported_at|m<rev>`. */
  const [coverage, setCoverage] = useState<Record<string, { all: Set<string>; manual: Set<string> }>>({});
  /** Bumped when a manual node is saved or deleted: coverage and answers are read again. */
  const [manualRev, setManualRev] = useState(0);
  const [manualBroken, setManualBroken] = useState<MdaManualBroken[]>([]);
  /** The form of a manual node: a new one, or the node edited. */
  const [manualForm, setManualForm] = useState<{ existing: MdaManualNode | null } | null>(null);
  /** The template's answer per `set|template@imported_at|path`. */
  const [gtoAnswers, setGtoAnswers] = useState<Record<string, MdaGtoAnswer | { error: string }>>({});
  const gtoLoading = useRef(new Set<string>());
  const fileRef = useRef<HTMLInputElement>(null);
  const loadedOnce = useRef(false);
  const expandedTouched = useRef(false);

  const setFormat = (f: RangeFormat) => {
    setFormatState(f);
    setUiPref(PREF_FORMAT, f);
  };
  const flash = useCallback((msg: string) => {
    setNotice(msg);
    window.setTimeout(() => setNotice((m) => (m === msg ? null : m)), 3500);
  }, []);

  const loadSets = useCallback(async () => {
    try {
      const r = await mdaApi.sets();
      setSets(r.sets);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  // Prefs are read again on the first visit: the server's copy may have arrived after mount.
  useEffect(() => {
    if (visible && !loadedOnce.current) {
      loadedOnce.current = true;
      setSetId(getUiPref<string>(PREF_SET, ''));
      setCompareId(getUiPref<string>(PREF_COMPARE, ''));
      setSelected(getUiPref<string | null>(PREF_SELECTED, null));
      setExpanded(new Set(getUiPref<string[]>(PREF_EXPANDED, [])));
      setFormatState(getUiPref<string>(PREF_FORMAT, 'weighted') === 'plain' ? 'plain' : 'weighted');
      setGtoTemplateId(getUiPref<string>(PREF_GTO_TEMPLATE, ''));
      setGtoOnlyState(getUiPref<boolean>(PREF_GTO_ONLY, false) === true);
      setDiffModeState(readDiffMode());
      void loadSets();
    }
  }, [visible, loadSets]);

  // The GTO tab's templates, read again on every visit (one may have been imported there).
  const loadGtoTemplates = useCallback(async () => {
    try {
      const r = await api.gtoTemplates();
      const solver = r.templates.filter((t) => t.kind !== 'chart');
      const isSolver = (id: string | null | undefined): id is string => !!id && solver.some((t) => t.id === id);
      setGtoTemplates(solver);
      setGtoDefault(isSolver(r.active) ? r.active : isSolver(r.hud_active) ? r.hud_active : (solver[0]?.id ?? null));
    } catch {
      setGtoTemplates((t) => t ?? []);
    }
  }, []);
  useEffect(() => {
    if (visible) void loadGtoTemplates();
  }, [visible, loadGtoTemplates]);

  // The set shown: the remembered one if it is still there, else the first.
  const activeId = sets?.some((s) => s.id === setId) ? setId : (sets?.[0]?.id ?? '');
  const activeSet = sets?.find((s) => s.id === activeId) ?? null;
  const compareSet = compareId && compareId !== activeId ? (sets?.find((s) => s.id === compareId) ?? null) : null;
  const gtoTemplate =
    gtoTemplates?.find((t) => t.id === gtoTemplateId) ?? gtoTemplates?.find((t) => t.id === gtoDefault) ?? gtoTemplates?.[0] ?? null;
  const gtoMode = compareId === COMPARE_GTO && !!gtoTemplate && !!activeId;
  const gtoTag = gtoTemplate ? `${gtoTemplate.id}@${gtoTemplate.imported_at}` : '';

  const treeLoading = useRef(new Set<string>());
  const loadTree = useCallback(
    async (id: string) => {
      if (!id || trees[id]) return trees[id];
      const t = await mdaApi.tree(id);
      setTrees((m) => ({ ...m, [id]: t }));
      return t;
    },
    [trees]
  );

  useEffect(() => {
    // One request per set: a failed one is not repeated in a loop (choosing the set again retries).
    if (!activeId || trees[activeId] || treeLoading.current.has(activeId)) return;
    treeLoading.current.add(activeId);
    void loadTree(activeId).catch((e) => setTreeErrors((m) => ({ ...m, [activeId]: errText(e) })));
  }, [activeId, trees, loadTree]);

  const forgetTreeError = (id: string) => {
    treeLoading.current.delete(id);
    setTreeErrors((m) => {
      if (!(id in m)) return m;
      const n = { ...m };
      delete n[id];
      return n;
    });
  };

  const tree = activeId ? trees[activeId] : undefined;
  const built = useMemo(() => buildTree(tree?.spots ?? []), [tree]);

  /** Opens the branch of `path` and scrolls the tree to it. */
  const reveal = useCallback((id: string, path: string) => {
    revealedFor.current = id;
    setExpanded((e) => (ancestors(path).every((a) => e.has(a)) ? e : new Set([...e, ...ancestors(path)])));
    setRevealKey((k) => k + 1);
  }, []);

  // A selection the set does not have (first visit, another set): the first spot. The selected
  // spot's branch is opened once the set's tree is there (the remembered branches may be others).
  useEffect(() => {
    if (!tree) return;
    const node = selected ? built.byPath.get(selected) : undefined;
    if (node) {
      if (node.spot) setSpotPath(node.path);
      else if (!spotPath || !built.byPath.get(spotPath)?.spot) setSpotPath(null);
      if (revealedFor.current !== activeId) reveal(activeId, node.path);
      return;
    }
    const first = tree.spots[0]?.path ?? null;
    setSelected(first);
    setSpotPath(first);
    if (first) reveal(activeId, first);
  }, [tree, built, selected, spotPath, activeId, reveal]);

  useEffect(() => {
    if (selected) setUiPref(PREF_SELECTED, selected);
  }, [selected]);
  useEffect(() => {
    // Not on mount: the stored value is what was just read.
    if (!expandedTouched.current) {
      expandedTouched.current = true;
      return;
    }
    setUiPref(PREF_EXPANDED, [...expanded]);
  }, [expanded]);

  const spotKey = (id: string, path: string) => `${id}|${path}`;
  const fetchSpot = useCallback(
    async (id: string, path: string) => {
      const k = spotKey(id, path);
      if (spots[k]) return;
      try {
        const s = await mdaApi.spot(id, path);
        setSpots((m) => ({ ...m, [k]: s }));
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    },
    [spots]
  );

  useEffect(() => {
    if (activeId && spotPath) void fetchSpot(activeId, spotPath);
  }, [activeId, spotPath, fetchSpot]);

  // Compare: the same spot in the other set.
  const cmpKey = compareSet && spotPath ? `${activeId}>${compareSet.id}|${spotPath}` : null;
  useEffect(() => {
    if (!cmpKey || !compareSet || !spotPath) return;
    if (compareMatch?.key === cmpKey) return;
    let gone = false;
    mdaApi
      .match(activeId, compareSet.id, spotPath)
      .then((m) => {
        if (gone) return;
        setCompareMatch({ key: cmpKey, path: m?.path ?? null, exact: !!m?.exact });
        if (m?.path) void fetchSpot(compareSet.id, m.path);
      })
      .catch((e) => {
        if (!gone) setCompareMatch({ key: cmpKey, path: null, exact: false, error: errText(e) });
      });
    return () => {
      gone = true;
    };
  }, [cmpKey, compareSet, activeId, spotPath, compareMatch, fetchSpot]);

  // Compare with GTO: which spots of the set have a node, and the node of the spot shown.
  const covKey = gtoMode ? `${activeId}|${gtoTag}|m${manualRev}` : null;
  useEffect(() => {
    if (!covKey || !gtoTemplate || coverage[covKey] || gtoLoading.current.has(covKey)) return;
    gtoLoading.current.add(covKey);
    mdaApi
      .gtoCoverage(activeId, gtoTemplate.id)
      .then((c) => setCoverage((m) => ({ ...m, [covKey]: { all: new Set(c.paths), manual: new Set(c.manual_paths ?? []) } })))
      .catch((e) => setError(errText(e)));
  }, [covKey, gtoTemplate, coverage, activeId]);
  const ansKey = gtoMode && spotPath ? `${activeId}|${gtoTag}|m${manualRev}|${spotPath}` : null;
  useEffect(() => {
    if (!ansKey || !gtoTemplate || !spotPath || gtoAnswers[ansKey] || gtoLoading.current.has(ansKey)) return;
    gtoLoading.current.add(ansKey);
    mdaApi
      .gtoSpot(activeId, gtoTemplate.id, spotPath)
      .then((a) => setGtoAnswers((m) => ({ ...m, [ansKey]: a })))
      .catch((e) => setGtoAnswers((m) => ({ ...m, [ansKey]: { error: errText(e) } })))
      .finally(() => gtoLoading.current.delete(ansKey));
  }, [ansKey, gtoTemplate, spotPath, gtoAnswers, activeId]);
  const gtoPaths = covKey ? (coverage[covKey]?.all ?? null) : null;
  const manualPaths = covKey ? (coverage[covKey]?.manual ?? null) : null;
  // Manual node records that cannot be read: listed in the compare with GTO, with a way to delete.
  useEffect(() => {
    if (!gtoMode) return;
    let gone = false;
    mdaApi
      .manualList()
      .then((r) => {
        if (!gone) setManualBroken(r.broken);
      })
      .catch(() => undefined);
    return () => {
      gone = true;
    };
  }, [gtoMode, manualRev]);
  const gtoAnswer = ansKey ? gtoAnswers[ansKey] : undefined;
  const gtoOk = gtoAnswer && !('error' in gtoAnswer) ? gtoAnswer : undefined;
  const gtoErr = gtoAnswer && 'error' in gtoAnswer ? gtoAnswer.error : undefined;
  const gtoSide = gtoOk?.gto;
  const spot = activeId && spotPath ? spots[spotKey(activeId, spotPath)] : undefined;
  const diffMap = useMemo(
    () =>
      gtoMode && diffMode !== 'off' && spot && gtoSide
        ? spotDiffs(
            spot.hands,
            spot.actions.map((a) => a.kind),
            gtoSide.hands,
            gtoSide.actions.map((a) => a.kind),
            diffMode
          )
        : null,
    [gtoMode, diffMode, spot, gtoSide]
  );
  /** The nearest spot above the shown one that has a GTO node. */
  const nearestGto = useMemo(() => {
    if (!gtoPaths || !spotPath) return null;
    return [...ancestors(spotPath)].reverse().find((a) => !!built.byPath.get(a)?.spot && gtoPaths.has(a)) ?? null;
  }, [gtoPaths, spotPath, built]);

  const onSelect = (path: string | undefined) => {
    if (!path) return;
    setSelected(path);
    setSwitchNote(null);
    const n = built.byPath.get(path);
    if (n?.spot) setSpotPath(path);
  };
  const onToggle = (path: string, open?: boolean) => {
    setExpanded((e) => {
      const next = new Set(e);
      const want = open ?? !next.has(path);
      if (want) next.add(path);
      else next.delete(path);
      return next;
    });
  };

  /** Another player type: the same spot there, else its nearest parent. */
  const switchSet = async (id: string) => {
    if (id === activeId) return;
    setSwitchNote(null);
    const target = sets?.find((s) => s.id === id);
    let path: string | null = null;
    let exact = true;
    let failed = false;
    try {
      if (activeId && spotPath) {
        const m = await mdaApi.match(activeId, id, spotPath);
        path = m?.path ?? null;
        exact = !!m?.exact;
      }
      await loadTree(id);
    } catch (e) {
      // The set is switched to all the same: it shows why it cannot be read and what to do.
      treeLoading.current.add(id);
      setTreeErrors((m) => ({ ...m, [id]: errText(e) }));
      failed = true;
    }
    setConfirmDelete(false);
    setSetId(id);
    setUiPref(PREF_SET, id);
    if (compareId === id) {
      setCompareId(activeId);
      setUiPref(PREF_COMPARE, activeId);
    }
    if (failed) return;
    if (path) {
      setSelected(path);
      setSpotPath(path);
      reveal(id, path);
      if (!exact && target) {
        setSwitchNote(
          tr(
            `В наборе ${target.name} нет такого спота — показан ближайший: ${path}`,
            `${target.name} has no such spot: the nearest one is shown, ${path}`
          )
        );
      }
    } else if (spotPath && target) {
      setSelected(null);
      setSwitchNote(tr(`В наборе ${target.name} нет спотов этой позиции`, `${target.name} has no spots of this position`));
    }
  };

  const onCompare = (id: string) => {
    setCompareId(id);
    setUiPref(PREF_COMPARE, id);
  };
  const onCompareGto = () => {
    if (!gtoTemplates?.length) {
      flash(
        tr(
          'Солверного GTO-шаблона нет — импортируйте пак .fbrange2 во вкладке «GTO префлоп».',
          'There is no solver GTO template: import a .fbrange2 pack in the “GTO preflop” tab.'
        )
      );
      return;
    }
    onCompare(COMPARE_GTO);
  };
  const onGtoTemplate = (id: string) => {
    setGtoTemplateId(id);
    setUiPref(PREF_GTO_TEMPLATE, id);
  };
  const setGtoOnly = (on: boolean) => {
    setGtoOnlyState(on);
    setUiPref(PREF_GTO_ONLY, on);
  };
  const setDiffMode = (m: DiffMode) => {
    setDiffModeState(m);
    setUiPref(PREF_GTO_DIFF, m);
  };
  const onManualNew = () => setManualForm({ existing: null });
  const onManualEdit = (id: string) => {
    mdaApi
      .manualGet(id)
      .then((n) => setManualForm({ existing: n }))
      .catch((e) => setError(errText(e)));
  };
  const onManualDelete = (id: string) => {
    mdaApi
      .manualDelete(id)
      .then((r) => {
        setManualBroken(r.broken);
        setManualRev((v) => v + 1);
        flash(tr('Узел GTO, заданный вручную, удалён', 'The GTO node entered by hand is deleted'));
      })
      .catch((e) => setError(errText(e)));
  };
  const onManualSaved = (m: MdaManualMeta) => {
    setManualForm(null);
    setManualRev((v) => v + 1);
    flash(tr(`GTO сохранён вручную: ${m.origin_path}`, `GTO saved by hand: ${m.origin_path}`));
  };
  /** Opens another spot of the tree (from the GTO side's buttons). */
  const goTo = (path: string) => {
    onSelect(path);
    reveal(activeId, path);
  };

  const onFiles = async (ev: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(ev.target.files ?? []);
    ev.target.value = '';
    if (!files.length) return;
    setMenuOpen(false);
    const results: ImportResult[] = [];
    let last: MdaSetMeta[] | null = null;
    let firstId: string | null = null;
    for (const f of files) {
      setImporting(f.name);
      try {
        const r = await mdaApi.importSet(f.name, await fileB64(f));
        last = r.sets;
        if (r.imported) {
          firstId ??= r.imported.id;
          results.push({ file: f.name, name: r.imported.name, spots: r.imported.spots, replaced: r.imported.replaced, issues: r.imported.issues });
          // A replaced set: its tree and spots are read again.
          const id = r.imported.id;
          forgetTreeError(id);
          setTrees((m) => {
            const n = { ...m };
            delete n[id];
            return n;
          });
          setSpots((m) => Object.fromEntries(Object.entries(m).filter(([k]) => !k.startsWith(`${id}|`))));
          setCoverage((m) => Object.fromEntries(Object.entries(m).filter(([k]) => !k.startsWith(`${id}|`))));
          setGtoAnswers((m) => Object.fromEntries(Object.entries(m).filter(([k]) => !k.startsWith(`${id}|`))));
          for (const k of [...gtoLoading.current]) if (k.startsWith(`${id}|`)) gtoLoading.current.delete(k);
          setCompareMatch(null);
        }
      } catch (e) {
        results.push({ file: f.name, error: e instanceof Error ? e.message : String(e) });
      }
    }
    setImporting(null);
    setImportResults(results);
    if (last) setSets(last);
    if (!activeId && firstId) {
      setSetId(firstId);
      setUiPref(PREF_SET, firstId);
    }
  };

  const onDelete = async (id: string) => {
    try {
      const r = await mdaApi.deleteSet(id);
      setSets(r.sets);
      forgetTreeError(id);
      setConfirmDelete(false);
      setTrees((m) => {
        const n = { ...m };
        delete n[id];
        return n;
      });
      if (r.sets.length === 0) setMenuOpen(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const fileInput = <input ref={fileRef} type="file" accept=".json,application/json" multiple hidden onChange={(e) => void onFiles(e)} />;

  if (sets && sets.length === 0) {
    return (
      <div className="mda-view">
        {fileInput}
        <div className="pd-panel mda-empty">
          <Database size={28} className="faint" />
          <h3>{tr('MDA-ренжи FreeBetRange', 'FreeBetRange MDA ranges')}</h3>
          <p>
            {tr(
              'MDA показывает, как реально играет поле: частоты каждой руки по каждому споту префлопа для регов и фишей. Здесь можно смотреть эти чарты по дереву спотов и копировать ренж любого действия в GTO+ или PioSolver.',
              'MDA shows how the field really plays: the frequencies of every hand in every preflop spot, for regs and fish. Browse the charts by the spot tree here and copy the range of any action to GTO+ or PioSolver.'
            )}
          </p>
          <p className="dim">
            {tr(
              'Импортируйте файлы выгрузки MDA (.json, по одному на тип игрока: Reg, Fish 35-50, Fish 50+) — можно выбрать сразу несколько.',
              'Import MDA export files (.json, one per player type: Reg, Fish 35-50, Fish 50+); several can be chosen at once.'
            )}
          </p>
          <button type="button" className="pd-btn gold" disabled={!!importing} onClick={() => fileRef.current?.click()}>
            <Upload size={14} /> {importing ? tr(`Импорт: ${importing}…`, `Importing ${importing}…`) : tr('Импортировать', 'Import')}
          </button>
          {importResults ? <ImportReport results={importResults} onClose={() => setImportResults(null)} /> : null}
          {error ? <div className="gto-error">{error}</div> : null}
        </div>
      </div>
    );
  }

  const cmpSpot =
    compareSet && compareMatch?.key === cmpKey && compareMatch?.path ? spots[spotKey(compareSet.id, compareMatch.path)] : undefined;
  const pool = activeSet ? [activeSet.limit, activeSet.table_size, activeSet.ante].filter(Boolean).join(' · ') : '';
  const treeError = activeId ? treeErrors[activeId] : undefined;

  return (
    <div className="mda-view">
      {fileInput}
      <div className="mda-toolbar">
        <span className="gto-title">MDA</span>
        {sets ? (
          <span className="pd-seg" role="group" aria-label={tr('Тип игрока', 'Player type')}>
            {sets.map((s) => (
              <button key={s.id} type="button" aria-pressed={s.id === activeId} onClick={() => void switchSet(s.id)} title={s.list_name}>
                {s.name}
              </button>
            ))}
          </span>
        ) : null}
        {pool ? <span className="dim mda-pool">{pool}</span> : null}
        {sets && sets.length > 0 ? (
          <span className="mda-compare">
            <Columns2 size={14} className="faint" />
            {tr('Сравнить с', 'Compare with')}
            <span className="pd-seg" role="group" aria-label={tr('Сравнить с типом', 'Compare with type')}>
              <button type="button" aria-pressed={!compareSet && !gtoMode} onClick={() => onCompare('')}>
                {tr('нет', 'none')}
              </button>
              {sets
                .filter((s) => s.id !== activeId)
                .map((s) => (
                  <button key={s.id} type="button" aria-pressed={compareSet?.id === s.id} onClick={() => onCompare(s.id)}>
                    {s.name}
                  </button>
                ))}
              <button
                type="button"
                className={`mda-gto-toggle${gtoTemplates && gtoTemplates.length === 0 ? ' is-off' : ''}`}
                aria-pressed={gtoMode}
                aria-disabled={gtoTemplates?.length ? undefined : true}
                onClick={onCompareGto}
                title={
                  gtoTemplates?.length
                    ? tr(
                        `GTO того же спота из солверного шаблона вкладки «GTO префлоп»: ${gtoTemplate?.name ?? ''}`,
                        `GTO of the same spot from the solver template of the “GTO preflop” tab: ${gtoTemplate?.name ?? ''}`
                      )
                    : tr(
                        'Солверного GTO-шаблона нет: он импортируется во вкладке «GTO префлоп» (.fbrange2)',
                        'No solver GTO template: it is imported in the “GTO preflop” tab (.fbrange2)'
                      )
                }
              >
                GTO
              </button>
            </span>
            {gtoMode && gtoTemplates && gtoTemplates.length > 1 ? (
              <select
                className="pd-select mda-gto-select"
                value={gtoTemplate?.id ?? ''}
                onChange={(e) => onGtoTemplate(e.target.value)}
                aria-label={tr('GTO-шаблон', 'GTO template')}
              >
                {gtoTemplates.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </select>
            ) : null}
          </span>
        ) : null}
        <span className="mda-toolbar-right">
          {importing ? <span className="dim">{tr(`Импорт: ${importing}…`, `Importing ${importing}…`)}</span> : null}
          <button type="button" className="pd-btn sm" aria-pressed={menuOpen} onClick={() => setMenuOpen((o) => !o)}>
            <Database size={13} /> {tr('Наборы', 'Sets')} ({sets?.length ?? 0})
          </button>
        </span>
        {menuOpen && sets ? (
          <SetsMenu sets={sets} onDelete={(id) => void onDelete(id)} onImport={() => fileRef.current?.click()} onClose={() => setMenuOpen(false)} />
        ) : null}
      </div>
      {importResults ? <ImportReport results={importResults} onClose={() => setImportResults(null)} /> : null}
      {error ? (
        <div className="gto-error">
          {error}{' '}
          <button type="button" className="pd-btn xs ghost" onClick={() => setError(null)}>
            <X size={12} />
          </button>
        </div>
      ) : null}
      {notice ? <div className="mda-notice">{notice}</div> : null}
      {gtoMode && manualBroken.length ? (
        <div className="pd-panel mda-manual-broken" role="alert">
          {manualBroken.map((b) => (
            <BrokenManual key={b.id} b={b} onDelete={() => onManualDelete(b.id)} />
          ))}
        </div>
      ) : null}
      {manualForm && spot && activeSet ? (
        <ManualForm
          key={`${manualForm.existing?.id ?? 'new'}|${spot.path}`}
          spot={spot}
          setId={activeId}
          setName={activeSet.name}
          existing={manualForm.existing}
          templateRaise={gtoSide && !gtoSide.manual ? gtoSide.actions.find((a) => a.kind === 'R')?.size : undefined}
          onClose={() => setManualForm(null)}
          onSaved={onManualSaved}
        />
      ) : null}

      {treeError ? (
        <div className="pd-panel mda-broken" role="alert">
          <b>{tr(`Набор ${activeSet?.name ?? ''} не открывается`, `The ${activeSet?.name ?? ''} set cannot be opened`)}</b>
          <p>{treeError}</p>
          <div className="mda-broken-actions">
            <button type="button" className="pd-btn gold" disabled={!!importing} onClick={() => fileRef.current?.click()}>
              <Upload size={14} /> {tr('Импортировать файл заново', 'Import its file again')}
            </button>
            <button
              type="button"
              className={`pd-btn${confirmDelete ? ' danger' : ''}`}
              onClick={() => (confirmDelete ? void onDelete(activeId) : setConfirmDelete(true))}
            >
              <Trash2 size={14} /> {confirmDelete ? tr('Точно удалить?', 'Delete it?') : tr('Удалить набор', 'Delete the set')}
            </button>
            <button
              type="button"
              className="pd-btn ghost"
              onClick={() => {
                setConfirmDelete(false);
                forgetTreeError(activeId);
              }}
            >
              {tr('Повторить', 'Retry')}
            </button>
          </div>
        </div>
      ) : (
      <div className={`mda-main${cmpSpot || compareSet || gtoMode ? ' is-compare' : ''}`}>
        {tree ? (
          <SpotTree
            tree={built}
            selected={selected}
            expanded={expanded}
            revealKey={revealKey}
            query={query}
            gtoPaths={gtoPaths}
            manualPaths={manualPaths}
            gtoOnly={gtoOnly}
            onSelect={onSelect}
            onToggle={onToggle}
            onQuery={setQuery}
            onGtoOnly={setGtoOnly}
          />
        ) : (
          <div className="pd-panel mda-tree mda-loading faint">{tr('Загрузка…', 'Loading…')}</div>
        )}
        <div className="mda-right">
          {spot ? (
            <>
            {gtoMode && gtoOk?.diff ? <DiffBar diff={gtoOk.diff} manual={!!gtoSide?.manual} mode={diffMode} onMode={setDiffMode} /> : null}
            <div className="mda-spots">
              <SpotPanel
                spot={spot}
                setName={activeSet?.name ?? ''}
                note={switchNote}
                compact={!!compareSet || gtoMode}
                diff={diffMap}
                format={format}
                onFormat={setFormat}
                hover={hover}
                pinned={pinned}
                onHover={setHover}
                onPin={(h) => setPinned((p) => (p === h ? null : h))}
                onNotice={flash}
              />
              {compareSet ? (
                cmpSpot ? (
                  <SpotPanel
                    spot={cmpSpot}
                    setName={compareSet.name}
                    note={
                      compareMatch && !compareMatch.exact
                        ? tr(`Такого спота нет — ближайший: ${compareMatch.path}`, `No such spot: the nearest is ${compareMatch.path}`)
                        : null
                    }
                    compact
                    format={format}
                    onFormat={setFormat}
                    hover={hover}
                    pinned={pinned}
                    onHover={setHover}
                    onPin={(h) => setPinned((p) => (p === h ? null : h))}
                    onNotice={flash}
                  />
                ) : (
                  <div className="mda-spot faint mda-cmp-empty">
                    {compareMatch?.key === cmpKey && compareMatch.error
                      ? compareMatch.error
                      : compareMatch?.key === cmpKey && !compareMatch.path
                        ? tr(`В наборе ${compareSet.name} нет спотов этой позиции`, `${compareSet.name} has no spots of this position`)
                        : tr('Загрузка…', 'Loading…')}
                  </div>
                )
              ) : null}
              {gtoMode ? (
                gtoSide ? (
                  <GtoPanel
                    gto={gtoSide}
                    field={spot}
                    setId={activeId}
                    templateName={gtoOk?.template_name ?? gtoTemplate?.name ?? ''}
                    templateNode={!!gtoOk?.template_node}
                    onManualNew={onManualNew}
                    onManualEdit={onManualEdit}
                    onManualDelete={onManualDelete}
                    format={format}
                    onFormat={setFormat}
                    hover={hover}
                    pinned={pinned}
                    onHover={setHover}
                    onPin={(h) => setPinned((p) => (p === h ? null : h))}
                    onNotice={flash}
                  />
                ) : (
                  <GtoMissPanel
                    miss={gtoOk?.miss}
                    error={gtoErr}
                    templateName={gtoOk?.template_name ?? gtoTemplate?.name ?? ''}
                    nearest={nearestGto}
                    onGo={goTo}
                    onManual={onManualNew}
                  />
                )
              ) : null}
            </div>
            </>
          ) : (
            <div className="faint mda-pick">
              {selected && !built.byPath.get(selected)?.spot
                ? tr('Это папка — выберите спот внутри неё.', 'This is a folder: pick a spot in it.')
                : tr('Выберите спот слева.', 'Pick a spot on the left.')}
            </div>
          )}
        </div>
      </div>
      )}
    </div>
  );
}
