import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw, Trash2, Upload } from 'lucide-react';
import {
  api,
  type GtoNodeData,
  type GtoNodeReport,
  type GtoReport,
  type GtoTemplateData,
  type GtoTemplatesResponse,
} from '../api/client';
import type { FilterSpec, SubjectSpec } from '../api/types';
import { GTO_GROUP_RU, GTO_STYLE, gtoActionColor, gtoHandAt } from '../utils/gtoStyle';

interface GtoViewProps {
  visible: boolean;
  dbLoaded: boolean;
  dbKey: string;
  subject: SubjectSpec;
  subjectLabel: string;
  filter: FilterSpec | null;
}

const SKIP_RU: Record<string, string> = {
  players: 'меньше 5 игроков в раздаче',
  special: 'стрэддл / анте / мёртвый блайнд / доп. блайнды',
  positions: 'не удалось определить позиции',
};

function pct(v: number | null | undefined, d = 0): string {
  return v == null || !Number.isFinite(v) ? '--' : `${v.toFixed(d)}%`;
}

function nRaises(kinds: string[]): number {
  return kinds.filter((k) => k === 'R').length;
}

/** Horizontal stacked bar of action frequencies (%), `other` in grey at the end. */
function MixBar({ mix, kinds, other }: { mix: number[]; kinds: string[]; other?: number }) {
  const nr = nRaises(kinds);
  return (
    <span className="gto-bar">
      {mix.map((m, i) =>
        m > 0.05 ? (
          <span key={i} style={{ width: `${m}%`, background: gtoActionColor(kinds[i], i, nr) }} />
        ) : null
      )}
      {other && other > 0.05 ? <span style={{ width: `${other}%`, background: '#9a7fd1' }} /> : null}
    </span>
  );
}

function StyleChip({ style }: { style: GtoNodeReport['style'] }) {
  const st = GTO_STYLE[style];
  return (
    <span className="gto-chip" style={{ color: st.color, borderColor: st.color }} title={st.hint}>
      {st.ru}
    </span>
  );
}

/** Background of a matrix cell: frequencies as vertical stripes, left to right. */
function cellBackground(freqs: number[], kinds: string[], otherShare = 0): string {
  const nr = nRaises(kinds);
  const parts: string[] = [];
  let acc = 0;
  const total = freqs.reduce((a, b) => a + b, 0) + otherShare;
  if (total <= 0) return 'transparent';
  const push = (share: number, color: string) => {
    if (share <= 0) return;
    const from = (acc / total) * 100;
    acc += share;
    const to = (acc / total) * 100;
    parts.push(`${color} ${from.toFixed(2)}% ${to.toFixed(2)}%`);
  };
  // Fold last so the playing actions read first.
  freqs.forEach((f, i) => {
    if (kinds[i] !== 'F') push(f, gtoActionColor(kinds[i], i, nr));
  });
  if (otherShare > 0) push(otherShare, '#9a7fd1');
  freqs.forEach((f, i) => {
    if (kinds[i] === 'F') push(f, gtoActionColor('F', i, nr));
  });
  return `linear-gradient(90deg, ${parts.join(', ')})`;
}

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
  mode: 'gto' | 'player';
  selectedHand: string | null;
  onHover: (h: string | null) => void;
  onSelect: (h: string) => void;
}) {
  const kinds = node?.kinds ?? report?.kinds ?? [];
  const cells = [];
  for (let r = 0; r < 13; r++) {
    for (let c = 0; c < 13; c++) {
      const h = gtoHandAt(r, c);
      let bg = 'transparent';
      let dim = false;
      let leak = false;
      let label2 = '';
      if (mode === 'gto') {
        const g = node?.hands[h];
        if (g && g.w > 0.002) {
          bg = cellBackground(g.f, kinds);
          dim = g.w < 0.25;
        } else {
          dim = true;
        }
      } else {
        const row = report?.hands[h];
        if (row) {
          const n = row.cnt.reduce((a, b) => a + b, 0);
          const shares = row.cnt.slice(0, kinds.length).map((x) => x / n);
          bg = cellBackground(shares, kinds, row.cnt[kinds.length] / n);
          label2 = String(n);
          leak = row.ev_loss >= 0.5;
        } else {
          dim = true;
        }
      }
      cells.push(
        <button
          key={h}
          type="button"
          className={`gto-cell${dim ? ' is-dim' : ''}${leak ? ' is-leak' : ''}${selectedHand === h ? ' is-sel' : ''}`}
          style={{ background: bg }}
          onMouseEnter={() => onHover(h)}
          onMouseLeave={() => onHover(null)}
          onClick={() => onSelect(h)}
        >
          <span>{h}</span>
          {label2 ? <small>{label2}</small> : null}
        </button>
      );
    }
  }
  return <div className="gto-matrix">{cells}</div>;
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
  if (!hand || !node) return <div className="gto-handinfo is-empty">Наведите на руку в матрице</div>;
  const g = node.hands[hand];
  const row = report?.hands[hand];
  const n = row ? row.cnt.reduce((a, b) => a + b, 0) : 0;
  return (
    <div className="gto-handinfo">
      <b>{hand}</b>
      <table>
        <thead>
          <tr>
            <th />
            <th>GTO</th>
            <th>EV</th>
            <th>Сыграно</th>
          </tr>
        </thead>
        <tbody>
          {node.actions.map((a, i) => (
            <tr key={a}>
              <td>
                <span className="gto-dot" style={{ background: gtoActionColor(node.kinds[i], i, nRaises(node.kinds)) }} />
                {a}
              </td>
              <td>{g ? pct(g.f[i] * 100) : '--'}</td>
              <td>{g ? g.ev[i].toFixed(2) : '--'}</td>
              <td>{row ? `${row.cnt[i]}` : '--'}</td>
            </tr>
          ))}
          {row && row.cnt[node.actions.length] > 0 ? (
            <tr>
              <td>
                <span className="gto-dot" style={{ background: '#9a7fd1' }} />
                Вне шаблона
              </td>
              <td>--</td>
              <td>--</td>
              <td>{row.cnt[node.actions.length]}</td>
            </tr>
          ) : null}
        </tbody>
      </table>
      <div className="gto-handinfo-foot">
        {g ? `Доходит до спота: ${(g.w * 100).toFixed(0)}% комбо` : 'Нет в диапазоне шаблона'}
        {n > 0 ? ` · потери EV ${row!.ev_loss.toFixed(2)} bb за ${n} раз` : ''}
      </div>
    </div>
  );
}

export function GtoView({ visible, dbLoaded, dbKey, subject, subjectLabel, filter }: GtoViewProps) {
  const [templates, setTemplates] = useState<GtoTemplatesResponse | null>(null);
  const [template, setTemplate] = useState<GtoTemplateData | null>(null);
  const [report, setReport] = useState<GtoReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selKey, setSelKey] = useState<string | null>(null);
  const [hoverHand, setHoverHand] = useState<string | null>(null);
  const [selHand, setSelHand] = useState<string | null>(null);
  const [groupFilter, setGroupFilter] = useState<string>('all');
  const [minN, setMinN] = useState(0);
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
      setError('Выберите игрока или алиас (вверху), а не пул.');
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
    if (!window.confirm(`Удалить шаблон «${meta?.name ?? activeId}» из трекера? Сам файл .fbrange2 останется.`)) return;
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

  if (!dbLoaded) {
    return <div className="gto-view gto-empty">Откройте базу.</div>;
  }

  return (
    <div className="gto-view">
      <div className="gto-toolbar">
        <span className="gto-title">GTO префлоп</span>
        <select
          value={activeId ?? ''}
          onChange={(e) => void onActivate(e.target.value)}
          disabled={!templates || templates.templates.length === 0}
        >
          {templates?.templates.length ? null : <option value="">Шаблонов нет</option>}
          {templates?.templates.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name} ({t.nodes} спотов)
            </option>
          ))}
        </select>
        <button type="button" className="pd-btn" onClick={() => fileRef.current?.click()}>
          <Upload size={14} /> Загрузить .fbrange2
        </button>
        <input ref={fileRef} type="file" accept=".fbrange2,.fbrange" hidden onChange={onFile} />
        {activeId ? (
          <button type="button" className="pd-btn" onClick={() => void onDelete()} title="Удалить шаблон">
            <Trash2 size={14} />
          </button>
        ) : null}
        <span className="gto-subject">{subjectLabel}</span>
        <button type="button" className="pd-btn" onClick={() => void runReport()} disabled={loading}>
          <RefreshCw size={14} className={loading ? 'spin' : undefined} /> {loading ? 'Считаю…' : 'Обновить'}
        </button>
      </div>

      {error ? <div className="gto-error">{error}</div> : null}
      {!activeId ? (
        <div className="gto-empty">
          Загрузите GTO-шаблон FreeBetRange (.fbrange2, 6-max). Раздачи сопоставляются со спотами шаблона по
          типу действия (фолд / колл / рейз), размер ставки показывается отдельно.
        </div>
      ) : null}

      {report ? (
        <>
          <div className="gto-kpis">
            <div>
              <b>{report.decisions - report.off_template}</b>
              <span>решений в шаблоне</span>
            </div>
            <div>
              <b>{report.hands_matched}</b>
              <span>из {report.hands_scanned} раздач</span>
            </div>
            <div title={Object.entries(report.skipped).map(([k, v]) => `${SKIP_RU[k] ?? k}: ${v}`).join('\n')}>
              <b>{report.off_template + Object.values(report.skipped).reduce((a, b) => a + b, 0)}</b>
              <span>вне шаблона (лимпы, коллы, мало игроков…)</span>
            </div>
            <div>
              <b className="neg-val">−{report.ev_loss_total.toFixed(1)} bb</b>
              <span>
                потери EV · {report.hands_matched > 0 ? ((report.ev_loss_total * 100) / report.hands_matched).toFixed(2) : '--'}{' '}
                bb/100
              </span>
            </div>
            {report.groups.map((g) => (
              <div key={g.group} className="gto-kpi-group" style={{ borderColor: GTO_STYLE[g.style].color }}>
                <b style={{ color: GTO_STYLE[g.style].color }}>
                  {g.raise_pct.toFixed(1)}% <small>/ {g.gto_raise_pct.toFixed(1)}%</small>
                </b>
                <span>
                  {GTO_GROUP_RU[g.group]}: рейз · {GTO_STYLE[g.style].ru} · {g.n}
                </span>
              </div>
            ))}
          </div>

          <div className="gto-main">
            <div className="gto-table-wrap">
              <div className="gto-filters">
                {['all', 'open', 'vs_open', 'vs_3bet', 'other'].map((g) => (
                  <button
                    key={g}
                    type="button"
                    className={`gto-tab${groupFilter === g ? ' is-on' : ''}`}
                    onClick={() => setGroupFilter(g)}
                  >
                    {g === 'all' ? 'Все' : GTO_GROUP_RU[g as keyof typeof GTO_GROUP_RU]}
                  </button>
                ))}
                <label>
                  от{' '}
                  <select value={minN} onChange={(e) => setMinN(Number(e.target.value))}>
                    {[0, 5, 15, 50].map((v) => (
                      <option key={v} value={v}>
                        {v}
                      </option>
                    ))}
                  </select>{' '}
                  решений
                </label>
              </div>
              <table className="gto-table">
                <thead>
                  <tr>
                    <th>Поз.</th>
                    <th>Спот</th>
                    <th className="num">Раз</th>
                    <th>GTO</th>
                    <th>Игрок</th>
                    <th>Стиль</th>
                    <th className="num">Размер</th>
                    <th className="num">EV −bb</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((n) => {
                    const ri = n.kinds.indexOf('R');
                    const gSize = ri >= 0 ? n.gto_sizes[ri] : null;
                    const sizeOff = n.avg_size_bb != null && gSize ? Math.abs(n.avg_size_bb / gSize - 1) > 0.2 : false;
                    return (
                      <tr
                        key={n.key}
                        className={n.key === selKey ? 'is-sel' : undefined}
                        onClick={() => {
                          setSelKey(n.key);
                          setSelHand(null);
                        }}
                      >
                        <td className="gto-pos">{n.hero}</td>
                        <td title={n.key}>
                          <span className="gto-path">{n.path}</span> {n.name}
                        </td>
                        <td className="num">{n.n}</td>
                        <td title={n.actions.map((a, i) => `${a} ${pct(n.gto_mix[i], 1)}`).join(' · ')}>
                          <MixBar mix={n.gto_mix} kinds={n.kinds} />
                        </td>
                        <td
                          title={
                            n.actions.map((a, i) => `${a} ${pct(n.player_mix[i], 1)}`).join(' · ') +
                            (n.player_mix[n.actions.length] > 0 ? ` · вне шаблона ${pct(n.player_mix[n.actions.length], 1)}` : '')
                          }
                        >
                          <MixBar mix={n.player_mix.slice(0, n.actions.length)} kinds={n.kinds} other={n.player_mix[n.actions.length]} />
                        </td>
                        <td>
                          <StyleChip style={n.style} />
                        </td>
                        <td className={`num${sizeOff ? ' gto-size-off' : ''}`} title={gSize ? `в шаблоне ${gSize} bb` : undefined}>
                          {n.avg_size_bb != null ? n.avg_size_bb.toFixed(1) : '--'}
                          {gSize ? <small> /{gSize}</small> : null}
                        </td>
                        <td className="num">{n.ev_loss > 0.005 ? n.ev_loss.toFixed(1) : '--'}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="gto-detail">
              {selReport ? (
                <>
                  <div className="gto-detail-head">
                    <b>
                      {selReport.hero} · {selReport.path} · {selReport.name}
                    </b>
                    <StyleChip style={selReport.style} />
                  </div>
                  <div className="gto-legend">
                    {selReport.actions.map((a, i) => (
                      <span key={a}>
                        <span className="gto-dot" style={{ background: gtoActionColor(selReport.kinds[i], i, nRaises(selReport.kinds)) }} />
                        {a}: <b>{pct(selReport.player_mix[i], 1)}</b> <small>GTO {pct(selReport.gto_mix[i], 1)}</small>
                      </span>
                    ))}
                    {selReport.player_mix[selReport.actions.length] > 0 ? (
                      <span>
                        <span className="gto-dot" style={{ background: '#9a7fd1' }} />
                        Вне шаблона: <b>{pct(selReport.player_mix[selReport.actions.length], 1)}</b>
                      </span>
                    ) : null}
                  </div>
                  <div className="gto-matrices">
                    <div>
                      <div className="gto-mtitle">GTO</div>
                      <GtoMatrix
                        node={selNode}
                        report={selReport}
                        mode="gto"
                        selectedHand={selHand}
                        onHover={setHoverHand}
                        onSelect={setSelHand}
                      />
                    </div>
                    <div>
                      <div className="gto-mtitle">
                        Сыграно ({selReport.known} рук с известными картами из {selReport.n})
                      </div>
                      <GtoMatrix
                        node={selNode}
                        report={selReport}
                        mode="player"
                        selectedHand={selHand}
                        onHover={setHoverHand}
                        onSelect={setSelHand}
                      />
                    </div>
                  </div>
                  <HandInfo hand={shownHand} node={selNode} report={selReport} />
                </>
              ) : (
                <div className="gto-empty">Выберите спот в таблице.</div>
              )}
            </div>
          </div>

          {report.leaks.length > 0 ? (
            <div className="gto-leaks">
              <div className="gto-mtitle">Самые дорогие отклонения (по EV солвера, bb)</div>
              <table className="gto-table">
                <thead>
                  <tr>
                    <th>Спот</th>
                    <th>Рука</th>
                    <th className="num">Раз</th>
                    <th>Сыграно</th>
                    <th className="num">GTO частота</th>
                    <th className="num">EV −bb</th>
                  </tr>
                </thead>
                <tbody>
                  {report.leaks.map((l) => (
                    <tr
                      key={`${l.key}|${l.hand}`}
                      onClick={() => {
                        setSelKey(l.key);
                        setSelHand(l.hand);
                        setGroupFilter('all');
                        setMinN(0);
                      }}
                    >
                      <td>{l.spot}</td>
                      <td>
                        <b>{l.hand}</b>
                      </td>
                      <td className="num">{l.n}</td>
                      <td>{l.played}</td>
                      <td className="num">{pct(l.gto_freq, 0)}</td>
                      <td className="num neg-val">{l.ev_loss.toFixed(2)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
          <div className="gto-foot">
            Шаблон: {report.template_name}. Посчитано за {Math.round(report.eval_ms)} мс. Сопоставление по типу действия,
            5-max раздачи — как будто LJ сфолдил. Цвет: синий — нит/пассив, жёлтый — около GTO, красный — агро, зелёный —
            супер-агро, серый — меньше 15 решений. EV — из данных солвера (шаблон под рейк и сайзинги PokerStars, 100bb).
          </div>
        </>
      ) : loading ? (
        <div className="gto-empty">Считаю отклонения…</div>
      ) : null}
    </div>
  );
}
