import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Copy, RefreshCw } from 'lucide-react';
import { api } from '../../api/client';
import type {
  AliasDto,
  FilterSpec,
  MttEvCell,
  MttEvParams,
  MttEvPeriodResult,
  MttEvReport,
  MttEvTierRow,
  SubjectSpec,
} from '../../api/types';
import { useI18n } from '../../i18n';
import { fmtInt } from '../../utils/format';
import type { DateRangeSpec } from '../../utils/uiPrefs';

interface MttEvReportPanelProps {
  dbKey: string;
  subjectReady?: boolean;
  subject: SubjectSpec;
  subjectLabel: string;
  /** Global filter; its dates select the matrix period, the fund row has its own fixed periods. */
  filter: FilterSpec | null;
  /** Global date filter: the period buttons write into it, so dates live in one place. */
  dateRange?: DateRangeSpec;
  onDateRangeChange?: (next: DateRangeSpec) => void;
  onNotify: (tone: 'info' | 'good' | 'bad', msg: string) => void;
}

/* EV colour: diverging calm red ← grey → green, 0 bb/100 is neutral. */
const EV_NEG = [181, 85, 79];
const EV_POS = [79, 154, 104];
const EV_NEG_FULL = -6;
const EV_POS_FULL = 12;
/** Below this many hands the cell is shown faded: the number is mostly noise. */
const MIN_HANDS = 3000;
/** The fund's "recent" period for Overall and Top. */
const FUND_SHORT_DAYS = 91;

function rgba(pole: number[], t: number): string {
  return `rgba(${pole[0]}, ${pole[1]}, ${pole[2]}, ${(0.1 + 0.52 * Math.min(1, t)).toFixed(3)})`;
}

/**
 * Cell colour. With a reference value: neutral at half of the reference, green from there up
 * (full at 1.5× the reference), red below (full at −0.5×). Without one: neutral at 0.
 */
function evBg(v: number | null | undefined, ref?: number | null): string | undefined {
  if (v == null || !Number.isFinite(v)) return undefined;
  if (ref != null && Number.isFinite(ref) && ref > 1) {
    const s = v / ref - 0.5;
    if (Math.abs(s) < 0.05) return undefined;
    return rgba(s > 0 ? EV_POS : EV_NEG, Math.abs(s));
  }
  if (v === 0) return undefined;
  return rgba(v > 0 ? EV_POS : EV_NEG, Math.abs(v / (v > 0 ? EV_POS_FULL : EV_NEG_FULL)));
}

function fmtEv(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return '--';
  const s = v > 0 ? '+' : v < 0 ? '−' : '';
  return `${s}${Math.abs(v).toFixed(1)}`;
}

function fmtUsd(cents: number | null | undefined): string {
  if (cents == null) return '--';
  const v = cents / 100;
  return `$${Number.isInteger(v) ? v : v.toFixed(1)}`;
}

function isoDay(ts: number): string {
  const d = new Date(ts * 1000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function fmtDay(ts: number | null | undefined): string {
  if (ts == null) return '--';
  const d = new Date(ts * 1000);
  return `${String(d.getDate()).padStart(2, '0')}.${String(d.getMonth() + 1).padStart(2, '0')}.${d.getFullYear()}`;
}

function fmtIsoDay(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso.trim());
  return m ? `${m[3]}.${m[2]}.${m[1]}` : iso;
}

const STAGE_NAMES: Record<string, [string, string]> = {
  '100-75': ['Осталось 100–75% поля', '100–75% of field left'],
  '75-50': ['75–50%', '75–50%'],
  '50-37': ['50–37%', '50–37%'],
  '37-25': ['37–25%', '37–25%'],
  '25-itm': ['25% — пузырь', '25% — bubble'],
  itm: ['В деньгах (ITM)', 'In the money (ITM)'],
};

/** Period buttons: rolling windows in days, written into the global date filter. */
const DATE_PRESETS: { days: number | null; ru: string; en: string }[] = [
  { days: 90, ru: '3 мес', en: '3 mo' },
  { days: 180, ru: '6 мес', en: '6 mo' },
  { days: 365, ru: 'Год', en: 'Year' },
  { days: null, ru: 'Вся база', en: 'All' },
];
const BUYIN_TIERS = [3000, 5000, 10000];
const FUND_TOP_OPTIONS = [30, 50, 100];
const LATE_OPTIONS = [37, 25, 15];
const ITM_OPTIONS = [10, 15, 20];

type MatrixCol = 'total' | 'early' | 'mid' | 'late' | 'itm';
const MATRIX_COLS: MatrixCol[] = ['total', 'early', 'mid', 'late', 'itm'];

interface Notes {
  state: string;
  comment: string;
}

interface Thresholds {
  late: number;
  itm: number;
  fundTop: number;
}

const THRESH_KEY = 'pd.mttEvThresholds';
const DEFAULT_THRESH: Thresholds = { late: 25, itm: 15, fundTop: 50 };

function loadThresholds(): Thresholds {
  try {
    const raw = localStorage.getItem(THRESH_KEY);
    const v = raw ? (JSON.parse(raw) as Partial<Thresholds>) : {};
    return {
      late: LATE_OPTIONS.includes(Number(v.late)) ? Number(v.late) : DEFAULT_THRESH.late,
      itm: ITM_OPTIONS.includes(Number(v.itm)) ? Number(v.itm) : DEFAULT_THRESH.itm,
      fundTop: FUND_TOP_OPTIONS.includes(Number(v.fundTop)) ? Number(v.fundTop) : DEFAULT_THRESH.fundTop,
    };
  } catch {
    return DEFAULT_THRESH;
  }
}

/** One matrix cell: the subject's EV big, the reference and the hands below. */
const EvCell: React.FC<{
  cell: MttEvCell | undefined;
  refCell?: MttEvCell | null;
  tr: (ru: string, en: string) => string;
}> = ({ cell, refCell, tr }) => {
  const hands = cell?.hands ?? 0;
  const thin = hands < MIN_HANDS;
  const ref = refCell?.ev_bb_per_100;
  const v = cell?.ev_bb_per_100;
  return (
    <td
      className="num mtt-ev-cell"
      style={{ background: thin ? undefined : evBg(v, ref) }}
      title={
        cell
          ? tr(
              `${fmtInt(hands)} рук, ${fmtInt(cell.tournaments)} турниров; результат ${fmtEv(cell.bb_per_100)} bb/100`,
              `${fmtInt(hands)} hands, ${fmtInt(cell.tournaments)} tournaments; result ${fmtEv(cell.bb_per_100)} bb/100`
            ) +
            (ref != null ? tr(`; эталон ${fmtEv(ref)}`, `; reference ${fmtEv(ref)}`) : '') +
            (thin && hands > 0 ? tr(' — мало рук', ' — small sample') : '')
          : undefined
      }
    >
      <b className={thin ? 'dim' : undefined}>{hands > 0 ? fmtEv(v) : '--'}</b>
      <small>
        {refCell ? (
          <>
            {tr('эт.', 'ref')} {fmtEv(ref)}
            {' · '}
          </>
        ) : null}
        {fmtInt(hands)}
      </small>
    </td>
  );
};

/** Fund sheet tile: value, its fixed period, the reference. */
const FundTile: React.FC<{
  title: string;
  cell: MttEvCell | undefined;
  refCell?: MttEvCell | null;
  tr: (ru: string, en: string) => string;
}> = ({ title, cell, refCell, tr }) => {
  const hands = cell?.hands ?? 0;
  const thin = hands < MIN_HANDS;
  const v = cell?.ev_bb_per_100;
  return (
    <div className="mtt-ev-tile" style={{ background: thin ? undefined : evBg(v, refCell?.ev_bb_per_100) }}>
      <span className="mtt-ev-tile-cap">{title}</span>
      <b className={thin ? 'dim' : undefined}>{hands > 0 ? fmtEv(v) : '--'}</b>
      <small className="dim">
        {refCell ? `${tr('эталон', 'reference')} ${fmtEv(refCell.ev_bb_per_100)} · ` : ''}
        {fmtInt(hands)} {tr('рук', 'hands')}
      </small>
    </div>
  );
};

export const MttEvReportPanel: React.FC<MttEvReportPanelProps> = ({
  dbKey,
  subjectReady = true,
  subject,
  subjectLabel,
  filter,
  dateRange,
  onDateRangeChange,
  onNotify,
}) => {
  const { tr } = useI18n();
  const trRef = useRef(tr);
  trRef.current = tr;

  const [thresh, setThresh] = useState<Thresholds>(loadThresholds);
  const saveThresh = (next: Partial<Thresholds>) => {
    setThresh((prev) => {
      const v = { ...prev, ...next };
      try {
        localStorage.setItem(THRESH_KEY, JSON.stringify(v));
      } catch {
        /* not persisted */
      }
      return v;
    });
  };
  const [openTier, setOpenTier] = useState<number | null>(null);

  const ETALON_KEY = 'pd.mttEvEtalon';
  const [aliases, setAliases] = useState<AliasDto[]>([]);
  const [etalonAliasId, setEtalonAliasId] = useState<number | null>(null);
  const [etalonDb, setEtalonDb] = useState('');
  const [etalonDbDraft, setEtalonDbDraft] = useState('');
  useEffect(() => setEtalonDbDraft(etalonDb), [etalonDb]);
  const [etalonReady, setEtalonReady] = useState(false);
  useEffect(() => {
    let alive = true;
    void (async () => {
      let saved: { alias_id: number | null; db_path: string } | null = null;
      try {
        const raw = localStorage.getItem(ETALON_KEY);
        saved = raw ? JSON.parse(raw) : null;
      } catch {
        saved = null;
      }
      const list = await api.listAliases().then((r) => r.aliases).catch(() => [] as AliasDto[]);
      if (!alive) return;
      setAliases(list);
      if (saved) {
        setEtalonAliasId(saved.alias_id);
        setEtalonDb(saved.db_path ?? '');
      } else {
        // First run: the reference group alias and the database the reference profiles were built on.
        const guess = list.find((a) => a.name.toLowerCase().startsWith('эталон ev'));
        setEtalonAliasId(guess ? guess.alias_id : null);
        const profiles = await api.etalonProfiles().then((r) => r.profiles).catch(() => []);
        if (!alive) return;
        setEtalonDb(profiles[0]?.db_path ?? '');
      }
      setEtalonReady(true);
    })();
    return () => {
      alive = false;
    };
  }, []);
  const saveEtalon = (alias_id: number | null, db_path: string) => {
    setEtalonAliasId(alias_id);
    setEtalonDb(db_path);
    try {
      localStorage.setItem(ETALON_KEY, JSON.stringify({ alias_id, db_path }));
    } catch {
      /* not persisted */
    }
  };

  const [data, setData] = useState<MttEvReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seqRef = useRef(0);

  const notesKey = `pd.mttEvNotes|${dbKey}|${subjectLabel}`;
  const [notes, setNotes] = useState<Notes>({ state: '', comment: '' });
  useEffect(() => {
    try {
      const raw = localStorage.getItem(notesKey);
      setNotes(raw ? (JSON.parse(raw) as Notes) : { state: '', comment: '' });
    } catch {
      setNotes({ state: '', comment: '' });
    }
  }, [notesKey]);
  const saveNotes = (n: Notes) => {
    setNotes(n);
    try {
      localStorage.setItem(notesKey, JSON.stringify(n));
    } catch {
      /* storage full or disabled: notes stay for this session only */
    }
  };

  // Dates come from the global filter: the matrix period. They are taken out of the filter itself
  // and sent as periods, so the fund row can use its own fixed periods on the same request.
  const viewFrom = filter?.min_timestamp_utc ?? null;
  const viewTo = filter?.max_timestamp_utc ?? null;
  // Rolling filters move every minute; the report only needs the day.
  const viewFromDay = viewFrom != null ? Math.floor(viewFrom / 3600) * 3600 : null;
  const reqFilter = useMemo<FilterSpec | null>(
    () => (filter ? { ...filter, min_timestamp_utc: null, max_timestamp_utc: null } : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [JSON.stringify({ ...(filter ?? {}), min_timestamp_utc: null, max_timestamp_utc: null })]
  );
  const fundFrom = useMemo(() => {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    return Math.floor(d.getTime() / 1000) - FUND_SHORT_DAYS * 86400;
  }, []);

  const params = useMemo<MttEvParams>(
    () => ({
      periods: [
        { label: 'view', from_ts: viewFromDay, to_ts: viewTo },
        { label: 'fund_short', from_ts: fundFrom, to_ts: null },
        { label: 'fund_long', from_ts: null, to_ts: null },
      ],
      top_buyin_cents: thresh.fundTop * 100,
      late_frac: thresh.late / 100,
      itm_frac: thresh.itm / 100,
      buyin_tiers_cents: BUYIN_TIERS,
    }),
    [viewFromDay, viewTo, fundFrom, thresh]
  );

  const loadReport = useCallback(
    async (signal?: AbortSignal) => {
      if (!dbKey || !subjectReady || subject.kind === 'all' || !etalonReady) {
        setData(null);
        return;
      }
      const seq = ++seqRef.current;
      setLoading(true);
      setError(null);
      try {
        const etalon =
          etalonAliasId != null
            ? { subject: { kind: 'alias' as const, alias_id: etalonAliasId }, db_path: etalonDb.trim() || null }
            : null;
        const res = await api.getMttEvReport({ subject, filter: reqFilter, params, etalon }, signal);
        if (signal?.aborted || seq !== seqRef.current) return;
        setData(res);
      } catch (err: unknown) {
        if (signal?.aborted || seq !== seqRef.current) return;
        setError(
          err instanceof Error ? err.message : trRef.current('Не удалось построить EV-отчёт', 'Failed to build EV report')
        );
      } finally {
        if (!signal?.aborted && seq === seqRef.current) setLoading(false);
      }
    },
    [dbKey, subjectReady, subject, reqFilter, params, etalonReady, etalonAliasId, etalonDb]
  );

  useEffect(() => {
    const ac = new AbortController();
    const t = window.setTimeout(() => void loadReport(ac.signal), 250);
    return () => {
      window.clearTimeout(t);
      ac.abort();
    };
  }, [loadReport]);

  const period = (rep: MttEvReport | null | undefined, label: string): MttEvPeriodResult | null =>
    rep?.periods.find((p) => p.label === label) ?? null;
  const view = period(data, 'view');
  const fShort = period(data, 'fund_short');
  const fLong = period(data, 'fund_long');
  const eView = period(data?.etalon, 'view');
  const eShort = period(data?.etalon, 'fund_short');
  const eLong = period(data?.etalon, 'fund_long');

  const copyRow = () => {
    if (!fShort || !fLong) return;
    const n = (v: number | null) => (v == null ? '' : v.toFixed(1).replace('.', ','));
    const row = [
      subjectLabel,
      n(fShort.total.ev_bb_per_100),
      n(fShort.top.ev_bb_per_100),
      n(fLong.late.ev_bb_per_100),
      n(fLong.itm.ev_bb_per_100),
      notes.state,
      notes.comment,
    ].join('\t');
    void navigator.clipboard?.writeText(row);
    onNotify('good', tr('Строка скопирована для таблицы фонда', 'Row copied for the fund sheet'));
  };

  // ── Period buttons (global date filter) ──
  const activePreset: number | null | 'custom' = (() => {
    if (!dateRange || dateRange.mode === 'all') return null;
    if (dateRange.mode === 'rolling' && dateRange.unit === 'days') {
      const hit = DATE_PRESETS.find((p) => p.days === dateRange.amount);
      if (hit) return hit.days;
    }
    return 'custom';
  })();
  const setPreset = (days: number | null) => {
    onDateRangeChange?.(days == null ? { mode: 'all' } : { mode: 'rolling', amount: days, unit: 'days' });
  };
  const setCustom = () => {
    if (dateRange?.mode === 'range') return;
    const now = Math.floor(Date.now() / 1000);
    onDateRangeChange?.({ mode: 'range', from: isoDay(now - FUND_SHORT_DAYS * 86400), to: isoDay(now) });
  };
  const periodText = (() => {
    if (!dateRange || dateRange.mode === 'all') return tr('вся база', 'whole database');
    if (dateRange.mode === 'rolling') {
      const from = fmtDay(viewFrom);
      return dateRange.unit === 'days'
        ? tr(`последние ${dateRange.amount} дн. (с ${from})`, `last ${dateRange.amount} days (from ${from})`)
        : tr(`последние ${dateRange.amount} ч`, `last ${dateRange.amount} h`);
    }
    const f = dateRange.from ? fmtIsoDay(dateRange.from) : '…';
    const t = dateRange.to ? fmtIsoDay(dateRange.to) : '…';
    return `${f} – ${t}`;
  })();
  const buyinFilterNote =
    filter?.min_buyin_cents != null || filter?.max_buyin_cents != null
      ? tr(
          ` Общий фильтр бай-инов ${fmtUsd(filter?.min_buyin_cents)}–${fmtUsd(filter?.max_buyin_cents)} тоже действует.`,
          ` The global buy-in filter ${fmtUsd(filter?.min_buyin_cents)}–${fmtUsd(filter?.max_buyin_cents)} applies too.`
        )
      : '';

  const colTitle = (c: MatrixCol): [string, string] => {
    switch (c) {
      case 'total':
        return [tr('Весь турнир', 'Whole tournament'), tr('с первой руки', 'from the first hand')];
      case 'early':
        return [tr('Ранняя', 'Early'), tr('100–50% поля', '100–50% of field')];
      case 'mid':
        return [tr('Середина', 'Middle'), tr(`50–${thresh.late}% поля`, `50–${thresh.late}% of field`)];
      case 'late':
        return [tr('Лейт', 'Late'), tr(`≤${thresh.late}% поля, с ITM`, `≤${thresh.late}% of field, ITM incl.`)];
      case 'itm':
        return ['ITM', tr('в деньгах', 'in the money')];
    }
  };
  const visibleCols = MATRIX_COLS.filter((c) => c !== 'mid' || thresh.late < 50);
  const tierLabel = (c: number) => (c === 0 ? tr('Все бай-ины', 'All buy-ins') : `${fmtUsd(c)}+`);

  const stageRows = (row: MttEvTierRow, refRow: MttEvTierRow | null) => {
    const total = row.total.hands;
    return (
      <tr className="mtt-ev-stage-wrap">
        <td colSpan={visibleCols.length + 1}>
          <table className="pd-table pots-table mtt-ev-table mtt-ev-stage-table">
            <thead>
              <tr>
                <th>{tr('Стадия (GTO Wizard)', 'Stage (GTO Wizard)')}</th>
                <th className="num">{tr('Руки', 'Hands')}</th>
                <th className="num">{tr('Доля', 'Share')}</th>
                <th className="num">EV bb/100</th>
                <th className="num">bb/100</th>
                {refRow ? <th className="num">{tr('Эталон', 'Reference')}</th> : null}
              </tr>
            </thead>
            <tbody>
              {row.stages.map(([key, c], si) => {
                const ref = refRow?.stages[si]?.[1].ev_bb_per_100;
                return (
                  <tr key={key}>
                    <td>{tr(...(STAGE_NAMES[key] ?? [key, key]))}</td>
                    <td className="num">{fmtInt(c.hands)}</td>
                    <td className="num dim">{total > 0 ? `${((c.hands / total) * 100).toFixed(1)}%` : '--'}</td>
                    <td
                      className="num"
                      style={{ background: c.hands < MIN_HANDS ? undefined : evBg(c.ev_bb_per_100, ref) }}
                    >
                      <b className={c.hands < MIN_HANDS ? 'dim' : undefined}>{fmtEv(c.ev_bb_per_100)}</b>
                    </td>
                    <td className="num dim">{fmtEv(c.bb_per_100)}</td>
                    {refRow ? <td className="num dim">{fmtEv(ref)}</td> : null}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </td>
      </tr>
    );
  };

  return (
    <div className="pots-scroll-root">
      <div className="pots-stack">
        <section className="pd-card pots-header-card">
          <div className="pots-top-bar">
            <div className="pots-title-group">
              <h3 className="pots-title" style={{ margin: 0 }}>
                {tr('EV МТТ по стадиям', 'MTT EV by stage')}
              </h3>
              <span className="pd-badge gold">{subjectLabel}</span>
              {data ? (
                <span className="dim" style={{ fontSize: 11.5, fontVariantNumeric: 'tabular-nums' }}>
                  {(data.eval_ms / 1000).toFixed(1)} {tr('с', 's')}
                </span>
              ) : null}
            </div>
            <div className="pots-actions-group">
              <button type="button" className="pd-btn sm" onClick={() => void loadReport()} disabled={loading}>
                <RefreshCw size={13} className={loading ? 'pd-spin' : undefined} />
                {tr('Обновить', 'Refresh')}
              </button>
            </div>
          </div>

          <div className="mtt-ev-controls">
            <div className="mtt-ev-ctl" title={tr('Даты общего фильтра: меняются и здесь, и в «Фильтрах»', 'Global filter dates: change here or in Filters')}>
              <span>{tr('Даты', 'Dates')}</span>
              <div className="pd-seg">
                {DATE_PRESETS.map((p) => (
                  <button
                    key={p.ru}
                    type="button"
                    aria-pressed={activePreset === p.days}
                    onClick={() => setPreset(p.days)}
                    disabled={!onDateRangeChange}
                  >
                    {tr(p.ru, p.en)}
                  </button>
                ))}
                <button type="button" aria-pressed={activePreset === 'custom'} onClick={setCustom} disabled={!onDateRangeChange}>
                  {tr('Свои…', 'Custom…')}
                </button>
              </div>
              {dateRange?.mode === 'range' ? (
                <>
                  <input
                    type="date"
                    className="pd-input xs"
                    value={dateRange.from}
                    onChange={(e) => onDateRangeChange?.({ mode: 'range', from: e.target.value, to: dateRange.to })}
                  />
                  <span className="dim">–</span>
                  <input
                    type="date"
                    className="pd-input xs"
                    value={dateRange.to}
                    onChange={(e) => onDateRangeChange?.({ mode: 'range', from: dateRange.from, to: e.target.value })}
                  />
                </>
              ) : null}
            </div>
            <div className="mtt-ev-ctl" title={tr('Лейт: осталось не больше этой доли поля', 'Late: at most this share of the field left')}>
              <span>{tr('Лейт ≤', 'Late ≤')}</span>
              <div className="pd-seg">
                {LATE_OPTIONS.map((v) => (
                  <button key={v} type="button" aria-pressed={thresh.late === v} onClick={() => saveThresh({ late: v })}>
                    {v}%
                  </button>
                ))}
              </div>
            </div>
            <div
              className="mtt-ev-ctl"
              title={tr(
                'Доля призовых мест: используется, только если результат турнира неизвестен. Если результат импортирован, ITM берётся по факту.',
                'Paid share of the field: used only when the tournament result is unknown. With an imported result ITM follows the actual cash.'
              )}
            >
              <span>ITM ≤</span>
              <div className="pd-seg">
                {ITM_OPTIONS.map((v) => (
                  <button key={v} type="button" aria-pressed={thresh.itm === v} onClick={() => saveThresh({ itm: v })}>
                    {v}%
                  </button>
                ))}
              </div>
            </div>
            <div className="mtt-ev-ctl" title={tr('С кем сравнивать: алиас-группа и база, где лежат её руки', 'Compare with: a group alias and the database holding its hands')}>
              <span>{tr('Эталон', 'Reference')}</span>
              <select
                className="pd-input xs"
                value={etalonAliasId ?? ''}
                onChange={(e) => saveEtalon(e.target.value ? Number(e.target.value) : null, etalonDb)}
              >
                <option value="">{tr('нет', 'none')}</option>
                {aliases.map((a) => (
                  <option key={a.alias_id} value={a.alias_id}>
                    {a.name}
                  </option>
                ))}
              </select>
              <input
                className="pd-input xs mtt-ev-db"
                value={etalonDbDraft}
                placeholder={tr('база эталона (пусто — текущая)', 'reference database (empty: current)')}
                title={etalonDbDraft}
                onChange={(e) => setEtalonDbDraft(e.target.value)}
                onBlur={(e) => saveEtalon(etalonAliasId, e.target.value)}
              />
            </div>
          </div>
        </section>

        {subject.kind === 'all' ? (
          <div className="pd-card" style={{ padding: 20 }}>
            <div className="pd-empty">
              {tr('Выберите игрока или алиас в шапке: отчёт строится по одному субъекту.', 'Pick a player or alias above: the report is per subject.')}
            </div>
          </div>
        ) : null}

        {error ? (
          <div className="pd-card" style={{ padding: 14, color: 'var(--a-allin)' }}>
            {error}
          </div>
        ) : null}

        {loading && !data ? (
          <div className="pd-card" style={{ padding: 28 }}>
            <div className="pd-empty">{tr('Считаем стадии турниров и EV…', 'Estimating tournament stages and EV…')}</div>
          </div>
        ) : null}

        {view ? (
          <>
            <section className="pd-card pots-section-card">
              <div className="mtt-ev-period">
                <span>
                  <b>{tr('Период:', 'Period:')}</b> {periodText}.
                </span>
                <span className="dim">
                  {view.total.hands > 0
                    ? tr(
                        `Руки игрока: ${fmtDay(view.first_ts)} – ${fmtDay(view.last_ts)}, ${fmtInt(view.total.tournaments)} турн., ${fmtInt(view.total.hands)} рук, ABI ${fmtUsd(view.abi_usd_cents)}.`,
                        `Subject hands: ${fmtDay(view.first_ts)} – ${fmtDay(view.last_ts)}, ${fmtInt(view.total.tournaments)} tourn., ${fmtInt(view.total.hands)} hands, ABI ${fmtUsd(view.abi_usd_cents)}.`
                      )
                    : tr('У игрока нет МТТ-рук за этот период.', 'No MTT hands of the subject in this period.')}
                </span>
                {eView && eView.total.hands > 0 ? (
                  <span className="dim">
                    {tr(
                      `Эталон: ${fmtDay(eView.first_ts)} – ${fmtDay(eView.last_ts)}, ${fmtInt(eView.total.hands)} рук, ABI ${fmtUsd(eView.abi_usd_cents)}.`,
                      `Reference: ${fmtDay(eView.first_ts)} – ${fmtDay(eView.last_ts)}, ${fmtInt(eView.total.hands)} hands, ABI ${fmtUsd(eView.abi_usd_cents)}.`
                    )}
                  </span>
                ) : null}
              </div>
              <div className="pots-table-wrap">
                <table className="pd-table pots-table mtt-ev-table mtt-ev-matrix">
                  <thead>
                    <tr>
                      <th>{tr('Бай-ин', 'Buy-in')}</th>
                      {visibleCols.map((c) => {
                        const [t, sub] = colTitle(c);
                        return (
                          <th key={c} className="num">
                            {t}
                            <span className="mtt-ev-th-sub">{sub}</span>
                          </th>
                        );
                      })}
                    </tr>
                  </thead>
                  <tbody>
                    {(view.matrix ?? []).map((row, ri) => {
                      const refRow = eView?.matrix?.find((r) => r.min_buyin_cents === row.min_buyin_cents) ?? null;
                      const open = openTier === row.min_buyin_cents;
                      return (
                        <React.Fragment key={row.min_buyin_cents}>
                          <tr className={ri === 0 ? 'mtt-ev-all-row' : undefined}>
                            <td>
                              <button
                                type="button"
                                className="mtt-ev-tier-btn"
                                onClick={() => setOpenTier(open ? null : row.min_buyin_cents)}
                                title={tr('Показать 6 стадий GTO Wizard', 'Show the 6 GTO Wizard stages')}
                              >
                                {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                                <b>{tierLabel(row.min_buyin_cents)}</b>
                              </button>
                              <small className="dim mtt-ev-sub">
                                {fmtInt(row.total.tournaments)} {tr('турн.', 'tourn.')}
                              </small>
                            </td>
                            {visibleCols.map((c) => (
                              <EvCell key={c} cell={row[c]} refCell={refRow?.[c] ?? null} tr={tr} />
                            ))}
                          </tr>
                          {open ? stageRows(row, refRow) : null}
                        </React.Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <div className="mtt-ev-legend dim">
                {tr(
                  'EV bb/100, под ним — эталон и число рук. Цвет — относительно эталона: зелёный — на уровне эталона и выше, серый — около половины, красный — ниже. Бледные числа: меньше 3 000 рук. Стадия = доля оставшегося поля (стартовый стек / средний стек за столом).',
                  'EV bb/100 with the reference and hands below. Colour is relative to the reference: green at or above it, grey around half, red below. Pale numbers: under 3,000 hands. Stage = share of field left (starting stack / average table stack).'
                )}
                {data && data.tournaments_staged > 0
                  ? tr(
                      ` Результат известен у ${fmtInt(data.tournaments_with_result)} из ${fmtInt(data.tournaments_staged)} турниров: по ним стадия подогнана к месту, а ITM взят по факту.`,
                      ` Result known for ${fmtInt(data.tournaments_with_result)} of ${fmtInt(data.tournaments_staged)} tournaments: their stage is anchored to the finish and ITM follows the actual cash.`
                    )
                  : ''}
                {data && data.hands_without_stage > 0
                  ? tr(
                      ` Без стадии (только в «Весь турнир»): ${fmtInt(data.hands_without_stage)} рук.`,
                      ` Without a stage (in "Whole tournament" only): ${fmtInt(data.hands_without_stage)} hands.`
                    )
                  : ''}
                {buyinFilterNote}
              </div>
            </section>

            {fShort && fLong ? (
              <section className="pd-card pots-section-card">
                <div className="mtt-ev-fund-head">
                  <h4 className="mtt-ev-h">{tr('Строка для таблицы фонда', 'Fund sheet row')}</h4>
                  <div className="mtt-ev-ctl" title={tr('Порог «Верха» фонда: 30+ для 6 lvl, 50+ для 7–8 lvl', 'Fund "Top" threshold: 30+ for lvl 6, 50+ for lvl 7–8')}>
                    <span>{tr('Верх от', 'Top from')}</span>
                    <div className="pd-seg">
                      {FUND_TOP_OPTIONS.map((v) => (
                        <button key={v} type="button" aria-pressed={thresh.fundTop === v} onClick={() => saveThresh({ fundTop: v })}>
                          ${v}
                        </button>
                      ))}
                    </div>
                  </div>
                  <button type="button" className="pd-btn sm" onClick={copyRow}>
                    <Copy size={13} />
                    {tr('Копировать строку', 'Copy row')}
                  </button>
                </div>
                <div className="mtt-ev-tiles">
                  <FundTile title={tr('Общая EV · 3 мес', 'Overall EV · 3 mo')} cell={fShort.total} refCell={eShort?.total} tr={tr} />
                  <FundTile title={tr(`Верх $${thresh.fundTop}+ · 3 мес`, `Top $${thresh.fundTop}+ · 3 mo`)} cell={fShort.top} refCell={eShort?.top} tr={tr} />
                  <FundTile title={tr(`Лейт ≤${thresh.late}% · вся база`, `Late ≤${thresh.late}% · all`)} cell={fLong.late} refCell={eLong?.late} tr={tr} />
                  <FundTile title={tr('ITM · вся база', 'ITM · all')} cell={fLong.itm} refCell={eLong?.itm} tr={tr} />
                </div>
                <div className="mtt-ev-legend dim">
                  {tr(
                    `Периоды здесь фиксированы правилами фонда и не зависят от дат выше: «3 мес» — с ${fmtDay(fundFrom)}, «вся база» — все руки игрока (${fmtDay(fLong.first_ts)} – ${fmtDay(fLong.last_ts)}). Остальные фильтры действуют.`,
                    `These periods follow the fund's rules and ignore the dates above: "3 mo" is from ${fmtDay(fundFrom)}, "all" is every hand of the subject (${fmtDay(fLong.first_ts)} – ${fmtDay(fLong.last_ts)}). Other filters apply.`
                  )}
                </div>
                <div className="mtt-ev-notes">
                  <label>
                    <span>{tr('Состояние базы', 'Database state')}</span>
                    <input
                      className="pd-input"
                      value={notes.state}
                      placeholder={tr('все руки за год', 'all hands for the year')}
                      onChange={(e) => saveNotes({ ...notes, state: e.target.value })}
                    />
                  </label>
                  <label>
                    <span>{tr('Комментарий', 'Comment')}</span>
                    <textarea
                      className="pd-input"
                      rows={2}
                      value={notes.comment}
                      onChange={(e) => saveNotes({ ...notes, comment: e.target.value })}
                    />
                  </label>
                </div>
              </section>
            ) : null}
          </>
        ) : null}
      </div>
    </div>
  );
};
