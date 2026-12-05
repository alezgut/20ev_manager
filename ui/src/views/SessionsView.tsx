import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { api } from '../api/client';
import type {
  FilterSpec,
  OpenHandFn,
  SessionDto,
  SessionHandDto,
  SessionHandMark,
  SessionsResponse,
  SubjectSpec,
} from '../api/types';
import { useI18n } from '../i18n';
import { fmtInt, fmtNum, fmtPct } from '../utils/format';
import { getUiPref, setUiPref } from '../utils/uiPrefs';

interface SessionsViewProps {
  visible: boolean;
  dbLoaded: boolean;
  dbKey: string;
  subject: SubjectSpec;
  subjectLabel: string;
  filter: FilterSpec | null;
  onOpenHand: OpenHandFn;
}

const GAP_OPTIONS = [15, 30, 60, 120];
const GAP_PREF = 'sessions.gap_minutes';

function signed(v: number, decimals = 2): string {
  if (!Number.isFinite(v)) return '--';
  const s = Math.abs(v).toFixed(decimals);
  return v > 0 ? `+${s}` : v < 0 ? `−${s}` : s;
}

function money(v: number, sym: string): string {
  if (!Number.isFinite(v)) return '--';
  const s = `${sym}${Math.abs(v).toFixed(2)}`;
  return v > 0 ? `+${s}` : v < 0 ? `−${s}` : s;
}

function tone(v: number): string {
  return v > 0 ? 'pos-val' : v < 0 ? 'neg-val' : '';
}

function hm(ts: number): string {
  const d = new Date(ts * 1000);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function dayLabel(ts: number, lang: string): string {
  return new Date(ts * 1000).toLocaleDateString(lang === 'en' ? 'en-US' : 'ru-RU', {
    weekday: 'short',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

function duration(min: number, lang: string): string {
  const m = Math.max(0, Math.round(min));
  const h = Math.floor(m / 60);
  const r = m % 60;
  if (lang === 'en') return h ? `${h}h ${r}m` : `${r}m`;
  return h ? `${h} ч ${r} мин` : `${r} мин`;
}

function stakesLabel(stakes: number[], sizes: number[]): string {
  const st = stakes.map((bb) => `NL${Math.round(bb * 100)}`).join(', ');
  const sz = sizes.map((n) => `${n}-max`).join(', ');
  return [st, sz].filter(Boolean).join(' · ');
}

const MARK_ORDER: SessionHandMark[] = ['big_win', 'big_loss', 'allin_lucky', 'allin_unlucky'];

/** Cumulative net/EV (bb) chart over the hands of one session. */
const SessionChart: React.FC<{ hands: SessionHandDto[]; tr: (ru: string, en: string) => string }> = ({ hands, tr }) => {
  const W = 760;
  const H = 220;
  const P = { l: 44, r: 12, t: 12, b: 22 };
  const chart = useMemo(() => {
    let net = 0;
    let ev = 0;
    const pts = [{ net: 0, ev: 0 }];
    for (const h of hands) {
      net += h.net_bb;
      ev += h.ev_bb;
      pts.push({ net, ev });
    }
    const vals = pts.flatMap((p) => [p.net, p.ev]);
    let lo = Math.min(0, ...vals);
    let hi = Math.max(0, ...vals);
    if (hi - lo < 10) {
      hi += 5;
      lo -= 5;
    }
    const x = (i: number) => P.l + (i / Math.max(1, pts.length - 1)) * (W - P.l - P.r);
    const y = (v: number) => P.t + ((hi - v) / (hi - lo)) * (H - P.t - P.b);
    const path = (k: 'net' | 'ev') => pts.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p[k]).toFixed(1)}`).join('');
    const ticks = [hi, (hi + lo) / 2, lo];
    const marks = hands
      .map((h, i) => ({ h, i: i + 1 }))
      .filter(({ h }) => h.marks.length > 0)
      .map(({ h, i }) => ({ cx: x(i), cy: y(pts[i].net), win: h.net_bb >= 0 }));
    return { net: path('net'), ev: path('ev'), y0: y(0), ticks, y, marks };
  }, [hands]);
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="pd-sess-chart" role="img" aria-label={tr('График сессии', 'Session graph')}>
      {chart.ticks.map((t) => (
        <g key={t}>
          <line x1={P.l} x2={W - P.r} y1={chart.y(t)} y2={chart.y(t)} className="grid" />
          <text x={P.l - 6} y={chart.y(t) + 4} textAnchor="end" className="tick">
            {fmtNum(t, 0)}
          </text>
        </g>
      ))}
      <line x1={P.l} x2={W - P.r} y1={chart.y0} y2={chart.y0} className="zero" />
      <path d={chart.ev} className="ev" fill="none" />
      <path d={chart.net} className="net" fill="none" />
      {chart.marks.map((m, i) => (
        <circle key={i} cx={m.cx} cy={m.cy} r={3.2} className={m.win ? 'mk-win' : 'mk-loss'} />
      ))}
      <text x={W - P.r} y={H - 6} textAnchor="end" className="tick">
        {tr(`${hands.length} рук · bb`, `${hands.length} hands · bb`)}
      </text>
    </svg>
  );
};

export const SessionsView: React.FC<SessionsViewProps> = ({
  visible,
  dbLoaded,
  dbKey,
  subject,
  subjectLabel,
  filter,
  onOpenHand,
}) => {
  const { lang, tr } = useI18n();
  const [gap, setGap] = useState<number>(() => {
    const v = Number(getUiPref<number>(GAP_PREF, 30));
    return GAP_OPTIONS.includes(v) ? v : 30;
  });
  const [data, setData] = useState<SessionsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [selected, setSelected] = useState<number | null>(null); // session start_utc
  const [hands, setHands] = useState<SessionHandDto[] | null>(null);
  const [handsLoading, setHandsLoading] = useState(false);
  const [onlyMarked, setOnlyMarked] = useState(true);
  const [refreshTick, setRefreshTick] = useState(0);

  const usable = subject.kind === 'player' || subject.kind === 'alias';
  const subjectKey = JSON.stringify(subject);
  const filterKey = JSON.stringify(filter ?? null);

  const markLabel = useCallback(
    (m: SessionHandMark) =>
      ({
        big_win: tr('крупный выигрыш', 'big win'),
        big_loss: tr('крупный проигрыш', 'big loss'),
        allin_lucky: tr('олл-ин: повезло', 'all-in: lucky'),
        allin_unlucky: tr('олл-ин: не повезло', 'all-in: unlucky'),
      })[m],
    [tr]
  );

  // Session list: on open, on subject/filter/gap change, and (debounced) after imports change the DB.
  const listAbort = useRef<AbortController | null>(null);
  useEffect(() => {
    if (!visible || !dbLoaded || !usable) return;
    const t = window.setTimeout(() => {
      listAbort.current?.abort();
      const ac = new AbortController();
      listAbort.current = ac;
      setLoading(true);
      api
        .getSessions({ subject, filter, gap_minutes: gap }, ac.signal)
        .then((res) => {
          setData(res);
          setError(null);
          setSelected((cur) =>
            cur != null && res.sessions.some((s) => s.start_utc === cur) ? cur : (res.sessions[0]?.start_utc ?? null)
          );
        })
        .catch((e) => {
          if (!ac.signal.aborted) setError(String(e?.message ?? e));
        })
        .finally(() => {
          if (!ac.signal.aborted) setLoading(false);
        });
    }, 600);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, dbLoaded, usable, subjectKey, filterKey, gap, dbKey, refreshTick]);

  const session: SessionDto | null = useMemo(
    () => data?.sessions.find((s) => s.start_utc === selected) ?? null,
    [data, selected]
  );

  // Hands of the selected session.
  const handsAbort = useRef<AbortController | null>(null);
  useEffect(() => {
    if (!session || !usable) {
      setHands(null);
      return;
    }
    handsAbort.current?.abort();
    const ac = new AbortController();
    handsAbort.current = ac;
    setHandsLoading(true);
    api
      .getSessionHands({ subject, filter, from_utc: session.start_utc, to_utc: session.end_utc }, ac.signal)
      .then((res) => setHands(res.hands))
      .catch(() => {
        if (!ac.signal.aborted) setHands(null);
      })
      .finally(() => {
        if (!ac.signal.aborted) setHandsLoading(false);
      });
    return () => ac.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.start_utc, session?.end_utc, session?.hands, subjectKey, filterKey, refreshTick]);

  const sym = data?.currency_symbol ?? '';
  const shownHands = useMemo(
    () => (hands ? (onlyMarked ? hands.filter((h) => h.marks.length > 0) : hands) : []),
    [hands, onlyMarked]
  );

  const openFromSession = (uid: number) => {
    const list = (onlyMarked ? shownHands : hands ?? []).map((h) => h.hand_uid);
    onOpenHand(
      uid,
      list,
      undefined,
      subject.kind === 'player' ? subject.player_id : null,
      null,
      subject.kind === 'alias' ? subject.alias_id : null
    );
  };

  // Group sessions by calendar day for the list.
  const days = useMemo(() => {
    const out: { day: string; sessions: SessionDto[] }[] = [];
    for (const s of data?.sessions ?? []) {
      const day = dayLabel(s.start_utc, lang);
      if (out.length && out[out.length - 1].day === day) out[out.length - 1].sessions.push(s);
      else out.push({ day, sessions: [s] });
    }
    return out;
  }, [data, lang]);

  if (!dbLoaded) {
    return <div className="pd-sess-empty">{tr('Откройте базу.', 'Open a database.')}</div>;
  }
  if (!usable) {
    return (
      <div className="pd-sess-empty">
        {tr(
          'Выберите вверху игрока или алиас (например, свой ник): сессии строятся по рукам одного игрока.',
          'Pick a player or an alias at the top (e.g. your own nick): sessions are built from one player’s hands.'
        )}
      </div>
    );
  }

  return (
    <div className="pd-sess">
      <aside className="pd-sess-list">
        <div className="pd-sess-list-head">
          <div className="pd-sess-subject" title={subjectLabel}>
            {subjectLabel}
          </div>
          <label className="pd-sess-gap" title={tr('Перерыв, после которого начинается новая сессия', 'Break that starts a new session')}>
            {tr('перерыв', 'break')}
            <select
              value={gap}
              onChange={(e) => {
                const v = Number(e.target.value);
                setGap(v);
                setUiPref(GAP_PREF, v);
              }}
            >
              {GAP_OPTIONS.map((g) => (
                <option key={g} value={g}>
                  {g} {tr('мин', 'min')}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className="pd-btn xs icon-only"
            title={tr('Обновить', 'Refresh')}
            onClick={() => setRefreshTick((n) => n + 1)}
            disabled={loading}
          >
            <RefreshCw size={13} className={loading ? 'spin' : undefined} />
          </button>
        </div>
        {error ? <div className="pd-sess-error">{error}</div> : null}
        {data ? (
          <div className="pd-sess-total">
            {tr(
              `${fmtInt(data.sessions.length)} сессий · ${fmtInt(data.total_hands)} рук`,
              `${fmtInt(data.sessions.length)} sessions · ${fmtInt(data.total_hands)} hands`
            )}
          </div>
        ) : null}
        <div className="pd-sess-scroll">
          {days.map((d) => (
            <div key={d.day}>
              <div className="pd-sess-day">{d.day}</div>
              {d.sessions.map((s) => (
                <button
                  type="button"
                  key={s.start_utc}
                  className="pd-sess-item"
                  aria-current={s.start_utc === selected ? 'true' : undefined}
                  onClick={() => setSelected(s.start_utc)}
                >
                  <div className="row1">
                    <span>
                      {hm(s.start_utc)}–{hm(s.end_utc)}
                    </span>
                    <span className={tone(s.net_cash)}>{money(s.net_cash, sym)}</span>
                  </div>
                  <div className="row2">
                    <span>
                      {fmtInt(s.hands)} {tr('рук', 'hands')} · {duration(s.duration_min, lang)}
                    </span>
                    <span className={tone(s.ev_cash)} title="All-in EV">
                      EV {money(s.ev_cash, sym)}
                    </span>
                  </div>
                  {s.marked.length ? <div className="row3">{'●'.repeat(Math.min(s.marked.length, 8))}</div> : null}
                </button>
              ))}
            </div>
          ))}
        </div>
      </aside>

      <section className="pd-sess-main">
        {!session ? (
          <div className="pd-sess-empty">{loading ? tr('Загрузка…', 'Loading…') : tr('Сессий нет.', 'No sessions.')}</div>
        ) : (
          <>
            <header className="pd-sess-head">
              <div>
                <div className="pd-sess-title">
                  {dayLabel(session.start_utc, lang)}, {hm(session.start_utc)}–{hm(session.end_utc)}
                </div>
                <div className="pd-sess-sub">
                  {stakesLabel(session.stakes, session.table_sizes)} · {duration(session.duration_min, lang)}
                </div>
              </div>
            </header>

            <div className="pd-sess-kpis">
              <div className="kpi">
                <span>{tr('Результат', 'Net won')}</span>
                <b className={tone(session.net_cash)}>{money(session.net_cash, sym)}</b>
                <i className={tone(session.net_bb)}>{signed(session.net_bb, 1)} bb</i>
              </div>
              <div className="kpi">
                <span>All-in EV</span>
                <b className={tone(session.ev_cash)}>{money(session.ev_cash, sym)}</b>
                <i className={tone(session.ev_bb)}>{signed(session.ev_bb, 1)} bb</i>
              </div>
              <div className="kpi">
                <span>bb/100</span>
                <b className={tone(session.bb_per_100 ?? 0)}>{signed(session.bb_per_100 ?? 0, 1)}</b>
                <i>EV {signed(session.ev_bb_per_100 ?? 0, 1)}</i>
              </div>
              <div className="kpi">
                <span>{tr('Руки', 'Hands')}</span>
                <b>{fmtInt(session.hands)}</b>
                <i>
                  {session.duration_min > 1
                    ? tr(`${Math.round((session.hands / session.duration_min) * 60)} в час`, `${Math.round((session.hands / session.duration_min) * 60)}/h`)
                    : ''}
                </i>
              </div>
              <div className="kpi">
                <span>VPIP / PFR</span>
                <b>
                  {fmtPct(session.vpip_pct, 0)} / {fmtPct(session.pfr_pct, 0)}
                </b>
                <i>WTSD {fmtPct(session.wtsd_pct, 0)}</i>
              </div>
              <div className="kpi">
                <span>{tr('Олл-ины · рейк', 'All-ins · rake')}</span>
                <b>{fmtInt(session.allin_hands)}</b>
                <i>
                  {tr('рейк', 'rake')} {sym}
                  {session.rake_cash.toFixed(2)}
                </i>
              </div>
            </div>

            <div className="pd-sess-chart-wrap">
              {hands && hands.length ? <SessionChart hands={hands} tr={tr} /> : null}
              {handsLoading && !hands ? <div className="pd-sess-empty">{tr('Загрузка…', 'Loading…')}</div> : null}
              <div className="pd-sess-legend">
                <span className="net">{tr('выигрыш', 'net won')}</span>
                <span className="ev">All-in EV</span>
                <span className="mk">{tr('помеченные руки', 'marked hands')}</span>
              </div>
            </div>

            <div className="pd-sess-hands-head">
              <b>{onlyMarked ? tr('Помеченные руки', 'Marked hands') : tr('Все руки', 'All hands')}</b>
              <label>
                <input type="checkbox" checked={onlyMarked} onChange={(e) => setOnlyMarked(e.target.checked)} />
                {tr('только помеченные', 'marked only')}
              </label>
              <span className="hint">
                {tr(
                  'Метки: банк от 30 bb, олл-ин с отклонением от EV от 15 bb.',
                  'Marks: pots of 30+ bb, all-ins 15+ bb away from EV.'
                )}
              </span>
            </div>
            <div className="pd-table-wrap pd-sess-table">
              <table className="pd-table">
                <thead>
                  <tr>
                    <th>{tr('Время', 'Time')}</th>
                    <th>{tr('Лимит', 'Stake')}</th>
                    <th>{tr('Поз.', 'Pos')}</th>
                    <th>{tr('Карты', 'Cards')}</th>
                    <th className="num">bb</th>
                    <th className="num">EV bb</th>
                    <th className="num">{sym || tr('Деньги', 'Money')}</th>
                    <th>{tr('Метки', 'Marks')}</th>
                  </tr>
                </thead>
                <tbody>
                  {shownHands.map((h) => (
                    <tr key={h.hand_uid} className="clickable" onClick={() => openFromSession(h.hand_uid)}>
                      <td>{hm(h.timestamp_utc)}</td>
                      <td>
                        NL{Math.round(h.bb_cash * 100)} · {h.table_max}-max
                      </td>
                      <td>{h.position}</td>
                      <td className="cards">{h.hole_cards || '—'}</td>
                      <td className={`num ${tone(h.net_bb)}`}>{signed(h.net_bb, 1)}</td>
                      <td className={`num ${tone(h.ev_bb)}`}>{h.had_allin ? signed(h.ev_bb, 1) : ''}</td>
                      <td className={`num ${tone(h.net_cash)}`}>{money(h.net_cash, sym)}</td>
                      <td>
                        {MARK_ORDER.filter((m) => h.marks.includes(m)).map((m) => (
                          <span key={m} className={`pd-sess-mark ${m}`}>
                            {markLabel(m)}
                          </span>
                        ))}
                      </td>
                    </tr>
                  ))}
                  {hands && !shownHands.length ? (
                    <tr>
                      <td colSpan={8} className="pd-sess-none">
                        {tr('В этой сессии нет помеченных рук.', 'No marked hands in this session.')}
                      </td>
                    </tr>
                  ) : null}
                </tbody>
              </table>
            </div>
          </>
        )}
      </section>
    </div>
  );
};
