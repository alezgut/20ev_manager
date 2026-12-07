import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Copy, RefreshCw } from 'lucide-react';
import { api } from '../../api/client';
import type {
  AliasDto,
  FilterSpec,
  MttEvCell,
  MttEvParams,
  MttEvPeriodResult,
  MttEvReport,
  SubjectSpec,
} from '../../api/types';
import { useI18n } from '../../i18n';
import { fmtInt } from '../../utils/format';

interface MttEvReportPanelProps {
  dbKey: string;
  subjectReady?: boolean;
  subject: SubjectSpec;
  subjectLabel: string;
  filter: FilterSpec | null;
  onNotify: (tone: 'info' | 'good' | 'bad', msg: string) => void;
}

/* EV colour: diverging calm red ← grey → green, 0 bb/100 is neutral. */
const EV_NEG = [181, 85, 79];
const EV_POS = [79, 154, 104];
const EV_NEG_FULL = -6;
const EV_POS_FULL = 12;
/** Below this many hands the cell is shown faded: the number is mostly noise. */
const MIN_HANDS = 3000;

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

function dateToTs(d: string, endOfDay: boolean): number | null {
  if (!d) return null;
  const t = Date.parse(`${d}T${endOfDay ? '23:59:59' : '00:00:00'}Z`);
  return Number.isFinite(t) ? Math.floor(t / 1000) : null;
}

function isoDay(ts: number): string {
  return new Date(ts * 1000).toISOString().slice(0, 10);
}

function fmtDay(ts: number | null | undefined): string {
  if (ts == null) return '--';
  const d = new Date(ts * 1000);
  return `${String(d.getUTCDate()).padStart(2, '0')}.${String(d.getUTCMonth() + 1).padStart(2, '0')}.${d.getUTCFullYear()}`;
}

const STAGE_NAMES: Record<string, [string, string]> = {
  '100-75': ['Осталось 100–75% поля', '100–75% of field left'],
  '75-50': ['75–50%', '75–50%'],
  '50-37': ['50–37%', '50–37%'],
  '37-25': ['37–25%', '37–25%'],
  '25-itm': ['25% — пузырь', '25% — bubble'],
  itm: ['В деньгах (ITM)', 'In the money (ITM)'],
};

const TOP_OPTIONS = [30, 50, 100];

interface Notes {
  state: string;
  comment: string;
}

const EvCell: React.FC<{
  cell: MttEvCell;
  refCell?: MttEvCell | null;
  plain?: boolean;
  tr: (ru: string, en: string) => string;
}> = ({ cell, refCell, plain, tr }) => {
  const thin = cell.hands < MIN_HANDS;
  const ref = refCell?.ev_bb_per_100;
  return (
    <td
      className={`num mtt-ev-cell${plain ? ' mtt-ev-ref' : ''}`}
      style={{ background: thin || plain ? undefined : evBg(cell.ev_bb_per_100, ref) }}
      title={
        tr(
          `${fmtInt(cell.hands)} рук, ${fmtInt(cell.tournaments)} турниров; результат ${fmtEv(cell.bb_per_100)} bb/100`,
          `${fmtInt(cell.hands)} hands, ${fmtInt(cell.tournaments)} tournaments; result ${fmtEv(cell.bb_per_100)} bb/100`
        ) +
        (ref != null && !plain ? tr(`; эталон ${fmtEv(ref)}`, `; reference ${fmtEv(ref)}`) : '') +
        (thin ? tr(' — мало рук', ' — small sample') : '')
      }
    >
      <b className={thin ? 'dim' : undefined}>{fmtEv(cell.ev_bb_per_100)}</b>
      <small>{fmtInt(cell.hands)}</small>
    </td>
  );
};

export const MttEvReportPanel: React.FC<MttEvReportPanelProps> = ({
  dbKey,
  subjectReady = true,
  subject,
  subjectLabel,
  filter,
  onNotify,
}) => {
  const { tr } = useI18n();
  const trRef = useRef(tr);
  trRef.current = tr;

  const today = useMemo(() => isoDay(Math.floor(Date.now() / 1000)), []);
  const threeMonthsAgo = useMemo(() => isoDay(Math.floor(Date.now() / 1000) - 91 * 86400), []);
  const [shortFrom, setShortFrom] = useState(threeMonthsAgo);
  const [shortTo, setShortTo] = useState(today);
  const [longFrom, setLongFrom] = useState('');
  const [longTo, setLongTo] = useState('');
  const [topUsd, setTopUsd] = useState(50);
  const [latePct, setLatePct] = useState(25);
  const [itmPct, setItmPct] = useState(15);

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

  const params = useMemo<MttEvParams>(
    () => ({
      periods: [
        {
          label: 'short',
          from_ts: dateToTs(shortFrom, false),
          to_ts: dateToTs(shortTo, true),
        },
        {
          label: 'long',
          from_ts: dateToTs(longFrom, false),
          to_ts: dateToTs(longTo, true),
        },
      ],
      top_buyin_cents: topUsd * 100,
      late_frac: latePct / 100,
      itm_frac: itmPct / 100,
    }),
    [shortFrom, shortTo, longFrom, longTo, topUsd, latePct, itmPct]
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
        const res = await api.getMttEvReport({ subject, filter, params, etalon }, signal);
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
    [dbKey, subjectReady, subject, filter, params, etalonReady, etalonAliasId, etalonDb]
  );

  useEffect(() => {
    const ac = new AbortController();
    const t = window.setTimeout(() => void loadReport(ac.signal), 250);
    return () => {
      window.clearTimeout(t);
      ac.abort();
    };
  }, [loadReport]);

  const short: MttEvPeriodResult | undefined = data?.periods.find((p) => p.label === 'short');
  const long: MttEvPeriodResult | undefined = data?.periods.find((p) => p.label === 'long');
  const eShort = data?.etalon?.periods.find((p) => p.label === 'short') ?? null;
  const eLong = data?.etalon?.periods.find((p) => p.label === 'long') ?? null;

  const copyRow = () => {
    if (!short || !long) return;
    const n = (v: number | null) => (v == null ? '' : v.toFixed(1).replace('.', ','));
    const row = [
      subjectLabel,
      n(short.total.ev_bb_per_100),
      n(short.top.ev_bb_per_100),
      n(long.late.ev_bb_per_100),
      n(long.itm.ev_bb_per_100),
      notes.state,
      notes.comment,
    ].join('\t');
    void navigator.clipboard?.writeText(row);
    onNotify('good', tr('Строка скопирована для таблицы фонда', 'Row copied for the fund sheet'));
  };

  const periodRow = (p: MttEvPeriodResult, name: string, ref: MttEvPeriodResult | null, isRef = false) => (
    <tr key={`${isRef ? 'ref-' : ''}${p.label}`} className={isRef ? 'mtt-ev-ref-row' : undefined}>
      <td>
        <b>{name}</b>
        <small className="dim mtt-ev-sub">
          {fmtDay(p.first_ts)} – {fmtDay(p.last_ts)}
        </small>
      </td>
      <td className="num">{fmtInt(p.total.tournaments)}</td>
      <td className="num">{p.abi_usd_cents != null ? `$${(p.abi_usd_cents / 100).toFixed(1)}` : '--'}</td>
      <EvCell cell={p.total} refCell={ref?.total} plain={isRef} tr={tr} />
      <EvCell cell={p.top} refCell={ref?.top} plain={isRef} tr={tr} />
      <EvCell cell={p.late} refCell={ref?.late} plain={isRef} tr={tr} />
      <EvCell cell={p.itm} refCell={ref?.itm} plain={isRef} tr={tr} />
    </tr>
  );

  const longHands = long?.total.hands ?? 0;

  return (
    <div className="pots-scroll-root">
      <div className="pots-stack">
        <section className="pd-card pots-header-card">
          <div className="pots-top-bar">
            <div className="pots-title-group">
              <h3 className="pots-title" style={{ margin: 0 }}>
                {tr('EV по стадиям МТТ', 'MTT EV by stage')}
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
              <button type="button" className="pd-btn sm" onClick={copyRow} disabled={!short || !long}>
                <Copy size={13} />
                {tr('Копировать строку', 'Copy row')}
              </button>
            </div>
          </div>

          <div className="mtt-ev-controls">
            <label>
              <span>{tr('Период', 'Period')}</span>
              <input type="date" className="pd-input xs" value={shortFrom} onChange={(e) => setShortFrom(e.target.value)} />
              <span className="dim">–</span>
              <input type="date" className="pd-input xs" value={shortTo} onChange={(e) => setShortTo(e.target.value)} />
            </label>
            <label>
              <span>{tr('Длинный период', 'Long period')}</span>
              <input type="date" className="pd-input xs" value={longFrom} onChange={(e) => setLongFrom(e.target.value)} />
              <span className="dim">–</span>
              <input type="date" className="pd-input xs" value={longTo} onChange={(e) => setLongTo(e.target.value)} />
              {!longFrom && !longTo ? <span className="dim">{tr('вся база', 'whole database')}</span> : null}
            </label>
            <label>
              <span>{tr('Верх от', 'Top from')}</span>
              <div className="pd-seg">
                {TOP_OPTIONS.map((v) => (
                  <button key={v} type="button" aria-pressed={topUsd === v} onClick={() => setTopUsd(v)}>
                    ${v}
                  </button>
                ))}
              </div>
            </label>
            <label title={tr('Лейт: осталось не больше этой доли поля', 'Late: at most this share of the field left')}>
              <span>{tr('Лейт ≤', 'Late ≤')}</span>
              <input
                type="number"
                className="pd-input xs mtt-ev-pct"
                min={5}
                max={50}
                value={latePct}
                onChange={(e) => setLatePct(Math.max(5, Math.min(50, Number(e.target.value) || 25)))}
              />
              <span className="dim">%</span>
            </label>
            <label title={tr('ITM: осталось не больше доли призовых мест', 'ITM: at most the paid share of the field left')}>
              <span>ITM ≤</span>
              <input
                type="number"
                className="pd-input xs mtt-ev-pct"
                min={5}
                max={30}
                value={itmPct}
                onChange={(e) => setItmPct(Math.max(5, Math.min(30, Number(e.target.value) || 15)))}
              />
              <span className="dim">%</span>
            </label>
            <label title={tr('С кем сравнивать: алиас-группа и база, где лежат её руки', 'Compare with: a group alias and the database holding its hands')}>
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
                onChange={(e) => setEtalonDbDraft(e.target.value)}
                onBlur={(e) => saveEtalon(etalonAliasId, e.target.value)}
              />
            </label>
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

        {short && long ? (
          <>
            <section className="pd-card pots-section-card">
              <div className="pots-table-wrap">
                <table className="pd-table pots-table mtt-ev-table">
                  <thead>
                    <tr>
                      <th />
                      <th className="num">{tr('Турниры', 'Tournaments')}</th>
                      <th className="num">ABI</th>
                      <th className="num">{tr('Общая EV', 'Overall EV')}</th>
                      <th className="num">{tr(`Верх $${topUsd}+`, `Top $${topUsd}+`)}</th>
                      <th className="num">{tr(`Лейт ≤${latePct}%`, `Late ≤${latePct}%`)}</th>
                      <th className="num">ITM</th>
                    </tr>
                  </thead>
                  <tbody>
                    {periodRow(short, tr('Период', 'Period'), eShort)}
                    {eShort ? periodRow(eShort, tr('Эталон · период', 'Reference · period'), null, true) : null}
                    {periodRow(long, tr('Длинный период', 'Long period'), eLong)}
                    {eLong ? periodRow(eLong, tr('Эталон · длинный', 'Reference · long'), null, true) : null}
                  </tbody>
                </table>
              </div>
              <div className="mtt-ev-legend dim">
                {tr(
                  'EV bb/100, под ним — руки. Цвет — относительно эталона: зелёный — на уровне эталона и выше, серый — около половины эталона, красный — ниже. Бледные клетки: меньше 3 000 рук, число ещё шумное. В отчёт фонда идут: Общая EV и Верх за период, Лейт и ITM за длинный период.',
                  'EV bb/100 with hands below. Colour is relative to the reference: green at or above it, grey around half of it, red below. Pale cells have under 3,000 hands and are still noisy. The fund sheet takes Overall and Top for the period, Late and ITM for the long period.'
                )}
              </div>
            </section>

            <section className="pd-card pots-section-card">
              <h4 className="mtt-ev-h">{tr('Стадии турнира — длинный период', 'Tournament stages — long period')}</h4>
              <div className="pots-table-wrap">
                <table className="pd-table pots-table mtt-ev-table">
                  <thead>
                    <tr>
                      <th>{tr('Стадия', 'Stage')}</th>
                      <th className="num">{tr('Руки', 'Hands')}</th>
                      <th className="num">{tr('Доля', 'Share')}</th>
                      <th className="num">EV bb/100</th>
                      <th className="num">bb/100</th>
                      {eLong ? <th className="num">{tr('Эталон', 'Reference')}</th> : null}
                    </tr>
                  </thead>
                  <tbody>
                    {long.stages.map(([key, c], si) => (
                      <tr key={key}>
                        <td>{tr(...(STAGE_NAMES[key] ?? [key, key]))}</td>
                        <td className="num">{fmtInt(c.hands)}</td>
                        <td className="num dim">{longHands > 0 ? `${((c.hands / longHands) * 100).toFixed(1)}%` : '--'}</td>
                        <td
                          className="num"
                          style={{
                            background:
                              c.hands < MIN_HANDS ? undefined : evBg(c.ev_bb_per_100, eLong?.stages[si]?.[1].ev_bb_per_100),
                          }}
                        >
                          <b className={c.hands < MIN_HANDS ? 'dim' : undefined}>{fmtEv(c.ev_bb_per_100)}</b>
                        </td>
                        <td className="num dim">{fmtEv(c.bb_per_100)}</td>
                        {eLong ? <td className="num dim">{fmtEv(eLong.stages[si]?.[1].ev_bb_per_100)}</td> : null}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="mtt-ev-legend dim">
                {tr(
                  'Стадия оценивается по рукам: доля оставшегося поля ≈ стартовый стек / средний стек за столом. Поэтому румы с разными структурами сравнимы.',
                  'Stage is estimated from the hands: share of field left ≈ starting stack / average table stack, so rooms with different structures are comparable.'
                )}
                {data && data.tournaments_staged > 0
                  ? tr(
                      ` Результат известен у ${fmtInt(data.tournaments_with_result)} из ${fmtInt(data.tournaments_staged)} турниров: по ним стадия подогнана к месту, а ITM взят по факту попадания в деньги.`,
                      ` Result known for ${fmtInt(data.tournaments_with_result)} of ${fmtInt(data.tournaments_staged)} tournaments: their stage is anchored to the finish and ITM follows the actual cash.`
                    )
                  : ''}
                {data && data.hands_without_stage > 0
                  ? tr(
                      ` Без стадии: ${fmtInt(data.hands_without_stage)} рук.`,
                      ` Without a stage: ${fmtInt(data.hands_without_stage)} hands.`
                    )
                  : ''}
              </div>
            </section>

            <section className="pd-card pots-section-card mtt-ev-notes">
              <label>
                <span>{tr('Состояние базы', 'Database state')}</span>
                <input
                  className="pd-input"
                  value={notes.state}
                  placeholder={tr('например: все руки за год', 'e.g. all hands for the year')}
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
            </section>
          </>
        ) : null}
      </div>
    </div>
  );
};
