import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CloudLightning, Clover, RefreshCw, TrendingDown, TrendingUp } from 'lucide-react';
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
import { CardRow } from '../components/CardTile';
import { GRAPH_PALETTE } from '../components/PlayerGraphModal';
import { SessionGraph, type GraphUnit } from '../components/SessionGraph';
import { useTheme } from '../theme';
import { useI18n } from '../i18n';
import { fmtInt, fmtPct, fmtSigned } from '../utils/format';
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

const MARK_ICON: Record<SessionHandMark, { Icon: typeof TrendingUp; good: boolean }> = {
  big_win: { Icon: TrendingUp, good: true },
  big_loss: { Icon: TrendingDown, good: false },
  allin_lucky: { Icon: Clover, good: true },
  allin_unlucky: { Icon: CloudLightning, good: false },
};

const UNIT_PREF = 'sessions.unit';

function toneColor(v: number | null | undefined): string | undefined {
  if (v == null || !Number.isFinite(v) || Math.abs(v) < 0.005) return undefined;
  return v > 0 ? 'var(--good)' : 'var(--bad)';
}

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
  const { theme } = useTheme();
  const LC = GRAPH_PALETTE[theme];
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
  const [unit, setUnitState] = useState<GraphUnit>(() => (getUiPref<string>(UNIT_PREF, 'bb') === 'cash' ? 'cash' : 'bb'));
  const setUnit = (u: GraphUnit) => {
    setUnitState(u);
    setUiPref(UNIT_PREF, u);
  };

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
  // Showdown / non-showdown split of the selected session (from its hands).
  const sdSplit = useMemo(() => {
    let sd = 0;
    let nsd = 0;
    for (const h of hands ?? []) {
      const v = unit === 'bb' ? h.net_bb : h.net_cash;
      if (h.went_to_sd) sd += v;
      else nsd += v;
    }
    return { sd, nsd };
  }, [hands, unit]);
  const fmtU = (bb: number, cash: number) => (unit === 'bb' ? `${signed(bb, 1)} bb` : money(cash, sym));
  const fmtUv = (v: number) => (unit === 'bb' ? `${signed(v, 1)} bb` : money(v, sym));
  const shownHands = useMemo(
    () => (hands ? (onlyMarked ? hands.filter((h) => h.marks.length > 0) : hands) : []),
    [hands, onlyMarked]
  );

  const openFromSession = (uid: number) => {
    const pool = onlyMarked && shownHands.some((h) => h.hand_uid === uid) ? shownHands : hands ?? [];
    const list = pool.map((h) => h.hand_uid);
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
                  {s.marked.length ? (
                    <div className="row3">
                      {MARK_ORDER.map((m) => {
                        const n = s.marked.filter((h) => h.marks.includes(m)).length;
                        if (!n) return null;
                        const { Icon, good } = MARK_ICON[m];
                        return (
                          <span key={m} className={good ? 'good' : 'bad'} title={markLabel(m)}>
                            <Icon size={11} />
                            {n > 1 ? n : ''}
                          </span>
                        );
                      })}
                    </div>
                  ) : null}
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
              <div className="pd-seg" role="group" aria-label={tr('Единицы', 'Units')}>
                <button type="button" aria-pressed={unit === 'bb'} onClick={() => setUnit('bb')}>
                  bb
                </button>
                <button type="button" aria-pressed={unit === 'cash'} onClick={() => setUnit('cash')}>
                  {sym || tr('Фишки', 'Chips')}
                </button>
              </div>
            </header>

            <div className="pd-sess-kpis">
              <div className="res-kpi-card">
                <small>{tr('Раздач', 'Hands')}</small>
                <b>{fmtInt(session.hands)}</b>
                <span>
                  {duration(session.duration_min, lang)}
                  {session.duration_min > 1
                    ? ` · ${Math.round((session.hands / session.duration_min) * 60)} ${tr('в час', '/h')}`
                    : ''}
                </span>
              </div>
              <div className="res-kpi-card" style={{ borderColor: 'var(--hero-border)' }}>
                <small style={{ color: LC.net }}>Net Won</small>
                <b style={{ color: toneColor(session.net_bb) }}>{fmtU(session.net_bb, session.net_cash)}</b>
                <span>{session.bb_per_100 != null ? `${fmtSigned(session.bb_per_100, 1)} bb/100` : '--'}</span>
              </div>
              <div className="res-kpi-card" style={{ borderColor: 'var(--accent-border)' }}>
                <small style={{ color: LC.ev }}>All-in EV</small>
                <b style={{ color: toneColor(session.ev_bb) }}>{fmtU(session.ev_bb, session.ev_cash)}</b>
                <span>{session.ev_bb_per_100 != null ? `${fmtSigned(session.ev_bb_per_100, 1)} bb/100` : '--'}</span>
              </div>
              <div className="res-kpi-card" style={{ borderColor: 'var(--info-border)' }}>
                <small style={{ color: LC.sd }}>{tr('Шоудаун', 'Showdown')}</small>
                <b>{hands ? fmtUv(sdSplit.sd) : '--'}</b>
                <span>WTSD {fmtPct(session.wtsd_pct, 0)}</span>
              </div>
              <div className="res-kpi-card" style={{ borderColor: 'var(--danger-border)' }}>
                <small style={{ color: LC.nsd }}>{tr('Без шоудауна', 'Non-SD')}</small>
                <b>{hands ? fmtUv(sdSplit.nsd) : '--'}</b>
                <span>
                  VPIP {fmtPct(session.vpip_pct, 0)} · PFR {fmtPct(session.pfr_pct, 0)}
                </span>
              </div>
              <div className="res-kpi-card">
                <small>{tr('Олл-ины · рейк', 'All-ins · rake')}</small>
                <b>{fmtInt(session.allin_hands)}</b>
                <span>
                  {tr('рейк', 'rake')} {sym}
                  {session.rake_cash.toFixed(2)}
                </span>
              </div>
            </div>

            {hands && hands.length ? (
              <SessionGraph hands={hands} unit={unit} sym={sym} onOpenHand={openFromSession} />
            ) : handsLoading ? (
              <div className="pd-sess-empty">{tr('Загрузка…', 'Loading…')}</div>
            ) : null}

            <div className="pd-sess-hands-head">
              <b>{onlyMarked ? tr('Помеченные руки', 'Marked hands') : tr('Все руки', 'All hands')}</b>
              <label>
                <input type="checkbox" checked={onlyMarked} onChange={(e) => setOnlyMarked(e.target.checked)} />
                {tr('только помеченные', 'marked only')}
              </label>
              <span className="pd-sess-mark-legend">
                {MARK_ORDER.map((m) => {
                  const { Icon, good } = MARK_ICON[m];
                  return (
                    <span key={m}>
                      <Icon size={13} className={good ? 'good' : 'bad'} /> {markLabel(m)}
                    </span>
                  );
                })}
              </span>
              <span className="hint">
                {tr(
                  'Банк от 30 bb, олл-ин с отклонением от EV от 15 bb.',
                  'Pots of 30+ bb, all-ins 15+ bb away from EV.'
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
                    <th>{tr('Борд', 'Board')}</th>
                    <th className="num">{tr('Банк', 'Pot')}</th>
                    <th className="num">{tr('Итог bb', 'Net bb')}</th>
                    <th className="num">EV bb</th>
                    <th className="num">{sym ? tr(`Итог ${sym}`, `Net ${sym}`) : tr('Итог', 'Net')}</th>
                    <th className="num">{tr('Вложено', 'Invested')}</th>
                    <th className="num">{tr('Стек', 'Stack')}</th>
                    <th>{tr('Спот', 'Spot')}</th>
                    <th>{tr('Метки', 'Marks')}</th>
                  </tr>
                </thead>
                <tbody>
                  {shownHands.map((h) => {
                    const cards = h.hole_cards ? h.hole_cards.split(' ').filter(Boolean) : [];
                    return (
                      <tr key={h.hand_uid} className="pots-row-click" onClick={() => openFromSession(h.hand_uid)}>
                        <td className="faint" style={{ fontSize: 11.5 }}>
                          {hm(h.timestamp_utc)}
                        </td>
                        <td className="dim" style={{ fontSize: 11.5 }}>
                          NL{Math.round(h.bb_cash * 100)} · {h.table_max}-max
                        </td>
                        <td>
                          <span className="pd-badge" style={{ fontSize: 10 }}>
                            {h.position}
                          </span>
                        </td>
                        <td>{cards.length ? <CardRow cards={cards} width={19} flat tight /> : <span className="faint">--</span>}</td>
                        <td>
                          {h.board && h.board.length ? (
                            <CardRow cards={h.board} width={19} flat tight />
                          ) : (
                            <span className="faint">--</span>
                          )}
                        </td>
                        <td className="num">{h.pot_bb != null ? h.pot_bb.toFixed(1) : '--'}</td>
                        <td className="num" style={{ color: toneColor(h.net_bb), fontWeight: 700 }}>
                          {fmtSigned(h.net_bb, 1)}
                        </td>
                        <td className="num" style={{ color: h.had_allin ? toneColor(h.ev_bb) : undefined }}>
                          {h.had_allin ? fmtSigned(h.ev_bb, 1) : <span className="faint">--</span>}
                        </td>
                        <td className="num" style={{ color: toneColor(h.net_cash), fontWeight: 600, fontSize: 11.8 }}>
                          {money(h.net_cash, sym)}
                        </td>
                        <td className="num">{h.invested_bb != null ? h.invested_bb.toFixed(1) : '--'}</td>
                        <td className="num dim">{h.stack_bb != null ? h.stack_bb.toFixed(0) : '--'}</td>
                        <td style={{ fontSize: 11.5, whiteSpace: 'nowrap' }}>
                          <span>{h.pot_type ?? ''}</span>
                          {(h.players_on_flop ?? 0) >= 3 ? (
                            <span className="pd-badge" style={{ marginLeft: 4, fontSize: 9.5 }}>
                              {h.players_on_flop}w
                            </span>
                          ) : null}
                          {h.allin_preflop ? (
                            <span className="pd-badge" style={{ marginLeft: 4, fontSize: 9.5 }}>
                              AI PF
                            </span>
                          ) : null}
                        </td>
                        <td className="pd-sess-marks">
                          {MARK_ORDER.filter((m) => h.marks.includes(m)).map((m) => {
                            const { Icon, good } = MARK_ICON[m];
                            return (
                              <span key={m} className={`pd-sess-mark-ic ${good ? 'good' : 'bad'}`} title={markLabel(m)} aria-label={markLabel(m)}>
                                <Icon size={13} />
                              </span>
                            );
                          })}
                        </td>
                      </tr>
                    );
                  })}
                  {hands && !shownHands.length ? (
                    <tr>
                      <td colSpan={13} className="pd-sess-none">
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
