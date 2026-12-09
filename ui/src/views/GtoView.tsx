import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw, Trash2, Upload } from 'lucide-react';
import {
  api,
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

function StyleBadge({ style }: { style: GtoStyle }) {
  const { tr } = useI18n();
  const st = GTO_STYLE[style];
  return (
    <span className={`pd-badge ${st.badge}`} title={tr(st.hint, st.hint_en)} style={{ fontSize: 10.5 }}>
      {tr(st.ru, st.en)}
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

/** Horizontal stripes of the played actions over the fill (fold is the unfilled part above). */
function playGradient(shares: number[], colors: string[], kinds: string[], other = 0): string | null {
  const idx = shares.map((_, i) => i).filter((i) => kinds[i] !== 'F' && shares[i] > 0.001);
  // Raises first (left), then calls, then actions outside the template.
  idx.sort((a, b) => (kinds[b] === 'R' ? 1 : 0) - (kinds[a] === 'R' ? 1 : 0));
  const total = idx.reduce((a, i) => a + shares[i], 0) + other;
  if (total <= 0.001) return null;
  const parts: string[] = [];
  let acc = 0;
  const push = (share: number, color: string) => {
    if (share <= 0.001) return;
    const from = (acc / total) * 100;
    acc += share;
    parts.push(`${color} ${from.toFixed(2)}% ${((acc / total) * 100).toFixed(2)}%`);
  };
  idx.forEach((i) => push(shares[i], colors[i]));
  push(other, GTO_OTHER_COLOR);
  return parts.length === 1 ? parts[0].split(' ')[0] : `linear-gradient(90deg, ${parts.join(', ')})`;
}

/** Cell palette of the popup range matrix (RangeMatrix13x13), per theme. */
function cellPalette(theme: string, filled: boolean, h: number) {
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
  if (!filled) return { bg: '#15181c', fg: '#4c525b', sub: '#454b54', shadow: undefined };
  // A full bright fill reads better with dark text, as in the popup matrix.
  if (h >= 0.85) return { bg: '#241e15', fg: '#151007', sub: 'rgba(21, 16, 7, 0.82)', shadow: undefined };
  return { bg: '#1b1f25', fg: '#f6f2ea', sub: '#e8dec9', shadow: '0 1px 2px rgba(0, 0, 0, 0.9)' };
}

/** EV cell colours of the popup matrix: green for a won result, red for a lost one, alpha by size. */
function evCellStyle(theme: string, mean: number, scale: number) {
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
  onHover,
  onSelect,
}: {
  node: GtoNodeData | undefined;
  report: GtoNodeReport | undefined;
  mode: MatrixMode;
  selectedHand: string | null;
  onHover: (h: string | null) => void;
  onSelect: (h: string) => void;
}) {
  const { theme } = useTheme();
  const { tr } = useI18n();
  const kinds = node?.kinds ?? report?.kinds ?? [];
  const colors = nodeColors(kinds, node?.sizes ?? report?.gto_sizes ?? []);
  const foldIdx = kinds.indexOf('F');
  // EV colour scale: the 90th percentile of |mean result| over played hands, as in the popup matrix.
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
      const gPlay = gPresent ? 1 - (foldIdx >= 0 ? g!.f[foldIdx] : 0) : 0;
      const gFill = gPresent ? playGradient(g!.f, colors, kinds) : null;
      // Played side
      const row = report?.hands[h];
      const n = row ? row.cnt.reduce((x, y) => x + y, 0) : 0;
      const pPresent = !!row && n > 0;
      let pPlay = 0;
      let pFill: string | null = null;
      if (pPresent) {
        const shares = row!.cnt.slice(0, kinds.length).map((x) => x / n);
        pPlay = 1 - (foldIdx >= 0 ? shares[foldIdx] : 0);
        pFill = playGradient(shares, colors, kinds, row!.cnt[kinds.length] / n);
      }
      const gTitle = gPresent
        ? `GTO: ${kinds.map((_, i) => `${node!.actions[i]} ${Math.round(g!.f[i] * 100)}%`).join(' · ')} · ${tr('в диапазоне', 'in range')} ${Math.round(g!.w * 100)}%`
        : tr('GTO: нет в диапазоне', 'GTO: not in range');
      const pTitle = pPresent
        ? tr(
            `сыграно ${n} раз · игра ${Math.round(pPlay * 100)}% · потери EV ${row!.ev_loss.toFixed(2)} bb`,
            `played ${n} times · play ${Math.round(pPlay * 100)}% · EV loss ${row!.ev_loss.toFixed(2)} bb`
          )
        : tr('не сыграно', 'not played');

      let present: boolean;
      let height: number;
      let sub = '';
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
        if (pPresent) sub = `${Math.round(pPlay * 100)}% ×${n}`;
        if (pFill && height > 0.5) fills = <span className="m-cell-fill" aria-hidden="true" style={{ height: `${height.toFixed(1)}%`, background: pFill }} />;
        if (pPresent && row!.ev_loss >= 0.5) extraCls = ' gto-leak';
        title = `${h} · ${pTitle}`;
      } else if (mode === 'ev') {
        present = pPresent;
        height = 0;
        extraCls = '';
        if (pPresent) {
          const mean = row!.ev_bb / n;
          sub = `${mean > 0 ? '+' : mean < 0 ? '−' : ''}${Math.abs(mean) >= 10 ? Math.abs(mean).toFixed(0) : Math.abs(mean).toFixed(1)}`;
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
          className={`m-cell${present ? '' : ' empty'}${selectedHand === h ? ' active' : ''}${extraCls}`}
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
        <span className="dim">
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
  const reqRef = useRef<AbortController | null>(null);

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
      const r = await api.gtoReport(subject, filter, ac.signal);
      if (!ac.signal.aborted) setReport(r);
    } catch (e) {
      if (!ac.signal.aborted) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (!ac.signal.aborted) setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dbLoaded, activeId, subjectKey, filterKey, dbKey]);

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
      setTemplates(res);
      setTemplate(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const onActivate = async (id: string) => {
    try {
      setTemplates(await api.gtoActivateTemplate(id));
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
              {t.name} ({t.nodes} {tr('спотов', 'spots')})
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
        <span className="gto-subject">{subjectLabel}</span>
        <button type="button" className="pd-btn" onClick={() => void runReport()} disabled={loading}>
          <RefreshCw size={14} className={loading ? 'spin' : undefined} /> {loading ? tr('Считаю…', 'Computing…') : tr('Обновить', 'Refresh')}
        </button>
      </div>

      {error ? <div className="gto-error">{error}</div> : null}
      {!activeId ? (
        <div className="gto-empty">
          {tr(
            'Загрузите GTO-шаблон FreeBetRange (.fbrange2, 6-max). Раздачи сопоставляются со спотами шаблона по типу действия (фолд / колл / рейз), размер ставки показывается отдельно.',
            'Load a FreeBetRange GTO template (.fbrange2, 6-max). Hands are matched to the template spots by action type (fold / call / raise); the bet size is shown separately.'
          )}
        </div>
      ) : null}

      {report ? (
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
            <div className="pd-panel gto-panel">
              <div className="gto-panel-head">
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
              <div className="gto-table-scroll">
                <table className="pd-table gto-table">
                  <thead>
                    <tr>
                      <th>{tr('Поз.', 'Pos.')}</th>
                      <th>{tr('Спот', 'Spot')}</th>
                      <th className="num">{tr('Раз', 'Times')}</th>
                      <th>GTO</th>
                      <th>{tr('Игрок', 'Player')}</th>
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
                          <td className="gto-spot" title={n.key}>
                            <span className="faint">{n.path.split(' / ').slice(1).join(' / ')}</span>{' '}
                            {n.name}
                          </td>
                          <td className="num">{n.n}</td>
                          <td title={n.actions.map((a, i) => `${a} ${pct(n.gto_mix[i], 1)}`).join(' · ')}>
                            <MixBar mix={n.gto_mix} colors={colors} />
                          </td>
                          <td
                            title={
                              n.actions.map((a, i) => `${a} ${pct(n.player_mix[i], 1)}`).join(' · ') +
                              (n.player_mix[n.actions.length] > 0
                                ? ` · ${tr('вне шаблона', 'off template')} ${pct(n.player_mix[n.actions.length], 1)}`
                                : '')
                            }
                          >
                            <MixBar
                              mix={n.player_mix.slice(0, n.actions.length)}
                              colors={colors}
                              other={n.player_mix[n.actions.length]}
                            />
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

            <div className="pd-panel gto-panel gto-detail">
              {selReport ? (
                <>
                  <div className="ins-sec-head">
                    <span className="ins-sec-title gto-detail-title">
                      <PosBadge pos={selReport.hero} />
                      {selReport.path.split(' / ').slice(1).join(' / ')}
                      <span className="dim">·</span>
                      {selReport.name}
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
                  <div className="ins-sec-head">
                    <span className="ins-sec-title">
                      {tr('Матрица рук 13×13', 'Hand matrix 13×13')}{' '}
                      <span className="dim" style={{ fontWeight: 500 }}>
                        {matrixMode === 'gto'
                          ? tr('· высота — частота игры в GTO', '· height: GTO play frequency')
                          : matrixMode === 'player'
                            ? tr(
                                `· ${selReport.known} рук с картами из ${selReport.n} · высота — как часто играл`,
                                `· ${selReport.known} hands with cards of ${selReport.n} · height: how often played`
                              )
                            : matrixMode === 'all'
                              ? tr('· слева GTO, справа сыграно · подпись — % игры GTO→сыграно', '· left GTO, right played · label: play % GTO→played')
                              : tr('· средний результат сыгранных рук, bb (олл-ины по EV)', '· mean result of played hands, bb (all-ins at EV)')}
                      </span>
                    </span>
                    <div className="pd-seg" role="group" aria-label={tr('Матрица', 'Matrix')}>
                      <button type="button" aria-pressed={matrixMode === 'gto'} onClick={() => setMatrixMode('gto')}>
                        GTO
                      </button>
                      <button type="button" aria-pressed={matrixMode === 'player'} onClick={() => setMatrixMode('player')}>
                        {tr('Сыграно', 'Played')}
                      </button>
                      <button
                        type="button"
                        aria-pressed={matrixMode === 'all'}
                        onClick={() => setMatrixMode('all')}
                        title={tr('В каждой ячейке: слева GTO, справа сыграно', 'Each cell: GTO on the left, played on the right')}
                      >
                        {tr('Все', 'All')}
                      </button>
                      <button
                        type="button"
                        aria-pressed={matrixMode === 'ev'}
                        onClick={() => setMatrixMode('ev')}
                        title={tr('Средний результат сыгранных рук в bb (олл-ины по EV)', 'Mean result of played hands in bb (all-ins at EV)')}
                      >
                        EV
                      </button>
                    </div>
                  </div>
                  <div className="matrix-wrap gto-matrix-wrap">
                    <GtoMatrix
                      node={selNode}
                      report={selReport}
                      mode={matrixMode}
                      selectedHand={selHand}
                      onHover={setHoverHand}
                      onSelect={setSelHand}
                    />
                    {matrixMode === 'player' ? (
                      <div className="matrix-footer">
                        <span>
                          <span className="gto-leak-key" /> {tr('потери EV ≥ 0.5 bb', 'EV loss ≥ 0.5 bb')}
                        </span>
                        <span className="faint">{tr('клик по руке — закрепить', 'click a hand to pin it')}</span>
                      </div>
                    ) : matrixMode === 'ev' ? (
                      <div className="matrix-footer">
                        <span className="gto-legend-row">
                          {tr('Результат:', 'Result:')} <span className="matrix-scale-bar ev" /> <span className="faint">− / +</span>
                        </span>
                        <span className="faint">{tr('мало рук — результат шумный', 'few hands: the result is noisy')}</span>
                      </div>
                    ) : matrixMode === 'all' ? (
                      <div className="matrix-footer">
                        <span className="gto-legend-row">
                          <span className="gto-key is-more" /> {tr('играл заметно чаще GTO', 'played clearly more than GTO')}
                          <span className="gto-key is-less" /> {tr('заметно реже', 'clearly less')}
                          <span className="faint">{tr('(разница ≥ 40 п.п., от 2 раз)', '(difference ≥ 40 pp, from 2 times)')}</span>
                        </span>
                        <span className="faint">{tr('клик по руке — закрепить', 'click a hand to pin it')}</span>
                      </div>
                    ) : null}
                  </div>
                  <HandInfo hand={shownHand} node={selNode} report={selReport} />
                </>
              ) : (
                <div className="gto-empty">{tr('Выберите спот в таблице.', 'Pick a spot in the table.')}</div>
              )}
            </div>
          </div>

          {report.leaks.length > 0 ? (
            <div className="pd-panel gto-panel">
              <div className="ins-sec-head gto-panel-head">
                <span className="ins-sec-title">{tr('Самые дорогие отклонения', 'Costliest deviations')}</span>
                <span className="faint" style={{ fontSize: 11.5 }}>
                  {tr('по EV солвера, bb · клик — открыть спот', 'by solver EV, bb · click opens the spot')}
                </span>
              </div>
              <div className="gto-table-scroll" style={{ maxHeight: 420 }}>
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
                          className="clickable"
                          onClick={() => {
                            setSelKey(l.key);
                            setSelHand(l.hand);
                            setGroupFilter('all');
                            setMinN(0);
                          }}
                        >
                          <td>
                            <PosBadge pos={pos} />
                          </td>
                          <td className="gto-spot">{rest.join(' / ')}</td>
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
          <div className="gto-foot">
            {tr(
              `Шаблон: ${report.template_name} · ${Math.round(report.eval_ms)} мс. Сопоставление по типу действия, 5-max раздачи — как будто LJ сфолдил. Стиль: синий — нит/пассив, жёлтый — около GTO, красный — агро, зелёный — супер-агро, серый — меньше 15 решений. EV — из данных солвера (рейк и сайзинги PokerStars, 100bb).`,
              `Template: ${report.template_name} · ${Math.round(report.eval_ms)} ms. Matched by action type; 5-max hands as if LJ folded. Style: blue nit/passive, yellow near GTO, red aggro, green super aggro, grey fewer than 15 decisions. EV from the solver data (PokerStars rake and sizings, 100bb).`
            )}
          </div>
        </>
      ) : loading ? (
        <div className="gto-empty">{tr('Считаю отклонения…', 'Computing deviations…')}</div>
      ) : null}
    </div>
  );
}
