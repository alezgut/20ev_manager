import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, ChevronRight, Columns2, Copy, Database, Search, Trash2, Upload, X } from 'lucide-react';
import { mdaApi, type MdaAction, type MdaIssue, type MdaKind, type MdaSetMeta, type MdaSpot, type MdaSpotHead, type MdaStep, type MdaTree } from '../api/mda';
import { CardRow } from '../components/CardTile';
import { useI18n } from '../i18n';
import { useTheme } from '../theme';
import { getUiPref, setUiPref } from '../utils/uiPrefs';
import { gtoHandCards } from '../utils/gtoStyle';
import { actionWeights, formatRange, handCombos, mdaHandAt, PLAIN_MIN_WEIGHT, type RangeFormat } from '../utils/mdaRange';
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
  onSelect,
  onToggle,
  onQuery,
}: {
  tree: { roots: TNode[]; byPath: Map<string, TNode> };
  selected: string | null;
  expanded: Set<string>;
  /** Changes when the parent opened the selected spot's branch: the list scrolls to it. */
  revealKey: number;
  query: string;
  onSelect: (path: string) => void;
  onToggle: (path: string, open?: boolean) => void;
  onQuery: (q: string) => void;
}) {
  const { tr } = useI18n();
  const listRef = useRef<HTMLDivElement>(null);
  const q = query.trim().toLowerCase();
  // With a query: matching nodes, their ancestors (opened) and nothing else.
  const visible = useMemo(() => {
    const out: TNode[] = [];
    const hit = (n: TNode): boolean => n.path.toLowerCase().includes(q) || n.children.some(hit);
    const walk = (n: TNode) => {
      if (q && !hit(n)) return;
      out.push(n);
      if (q || expanded.has(n.path)) n.children.forEach(walk);
    };
    tree.roots.forEach(walk);
    return out;
  }, [tree, expanded, q]);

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
          return (
            <div
              key={n.path}
              data-path={n.path}
              role="treeitem"
              aria-selected={selected === n.path}
              aria-expanded={n.children.length ? open : undefined}
              className={`mda-row${selected === n.path ? ' is-sel' : ''}${s ? '' : ' is-folder'}${n.level === 1 ? ' is-pos' : ''}`}
              style={{ paddingLeft: 4 + (n.level - 1) * 14 }}
              onClick={() => {
                onSelect(n.path);
                listRef.current?.focus();
              }}
              title={s ? `${n.path}\n${tr('Рук в выборке', 'Hands in the sample')}: ${s.sample.toLocaleString()}` : n.path}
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

function MdaMatrix({
  spot,
  hover,
  pinned,
  onHover,
  onPin,
}: {
  spot: MdaSpot;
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

function actionTitle(a: MdaAction, spot: MdaSpot, tr: Tr): string | undefined {
  if (a.kind !== 'R') return undefined;
  const tree = spot.tree_sizes?.length ? spot.tree_sizes.map(fmtBb).join(', ') : null;
  return tr(
    `Размер — как на сайте: средний рейз этого типа игроков, bb.${tree ? `\nВ дереве дальше: ${tree} bb.` : ''}`,
    `Size as on the site: the mean raise of this player type, bb.${tree ? `\nThe tree goes on with: ${tree} bb.` : ''}`
  );
}

function Legend({ spot, format, onFormat, onNotice }: { spot: MdaSpot; format: RangeFormat; onFormat: (f: RangeFormat) => void; onNotice: (msg: string) => void }) {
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
          <span className="num" title={tr('Доля от всех 1326 комбо, как на сайте', 'Share of all 1326 combos, as on the site')}>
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
              <span className="mda-lname" title={actionTitle(a, spot, tr)}>
                {a.label}
                {a.kind === 'R' && spot.tree_sizes?.length ? <span className="faint mda-lnote">*</span> : null}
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
          <MdaMatrix spot={spot} hover={hover} pinned={pinned} onHover={onHover} onPin={onPin} />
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
      void loadSets();
    }
  }, [visible, loadSets]);

  // The set shown: the remembered one if it is still there, else the first.
  const activeId = sets?.some((s) => s.id === setId) ? setId : (sets?.[0]?.id ?? '');
  const activeSet = sets?.find((s) => s.id === activeId) ?? null;
  const compareSet = compareId && compareId !== activeId ? (sets?.find((s) => s.id === compareId) ?? null) : null;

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

  const spot = activeId && spotPath ? spots[spotKey(activeId, spotPath)] : undefined;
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
        {sets && sets.length > 1 ? (
          <span className="mda-compare">
            <Columns2 size={14} className="faint" />
            {tr('Сравнить с', 'Compare with')}
            <span className="pd-seg" role="group" aria-label={tr('Сравнить с типом', 'Compare with type')}>
              <button type="button" aria-pressed={!compareSet} onClick={() => onCompare('')}>
                {tr('нет', 'none')}
              </button>
              {sets
                .filter((s) => s.id !== activeId)
                .map((s) => (
                  <button key={s.id} type="button" aria-pressed={compareSet?.id === s.id} onClick={() => onCompare(s.id)}>
                    {s.name}
                  </button>
                ))}
            </span>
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
      <div className={`mda-main${cmpSpot || compareSet ? ' is-compare' : ''}`}>
        {tree ? (
          <SpotTree
            tree={built}
            selected={selected}
            expanded={expanded}
            revealKey={revealKey}
            query={query}
            onSelect={onSelect}
            onToggle={onToggle}
            onQuery={setQuery}
          />
        ) : (
          <div className="pd-panel mda-tree mda-loading faint">{tr('Загрузка…', 'Loading…')}</div>
        )}
        <div className="mda-right">
          {spot ? (
            <div className="mda-spots">
              <SpotPanel
                spot={spot}
                setName={activeSet?.name ?? ''}
                note={switchNote}
                compact={!!compareSet}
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
            </div>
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
