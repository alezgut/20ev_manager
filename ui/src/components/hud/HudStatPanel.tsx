import { useEffect, useState } from 'react';
import { Fish, Flame, Mountain, Rat, Shield, StickyNote, Turtle, Zap, type LucideIcon } from 'lucide-react';
import { api } from '../../api/client';
import type { HudArchetype, HudDetailStat, HudPlayerDetail, HudSeatStats, PlayerNote } from '../../api/client';
import { NOTE_COLORS, noteColorCss, noteKey, savePlayerNote, usePlayerNotes } from './playerNotes';

/**
 * Contents of one HUD panel (Winamax-like capsule): "VPIP / PFR / 3B  hands", plus a hover card
 * (type, bb/100, 8 key stats, WTSD/W$SD bar) when expanded. Shared by the live table overlay and the replayer,
 * so the look can be tuned on stored hands.
 */

/**
 * Colour bands per stat (blue = low, green = normal, yellow = high, red = very high). A starting
 * point for 6-max NL, not taken from any specific HUD.
 */
const BANDS: Record<string, [number, number, number]> = {
  vpip: [16, 26, 36],
  pfr: [12, 20, 28],
  three_bet: [4, 8, 12],
  wtsd: [22, 28, 34],
  wwsf: [40, 46, 52],
  wsd: [45, 51, 57],
  fold_to_3bet: [40, 55, 70],
  cbet: [45, 60, 75],
  fold_to_cbet: [35, 48, 60],
  steal: [25, 38, 50],
  check_raise: [5, 9, 14],
};

/** Below this many opportunities a hover-card value is dimmed (too small a sample to trust). */
const MIN_OPPS = 10;


export function hudTone(stat: string, v: number | null | undefined): string {
  const b = BANDS[stat];
  if (!b || v === null || v === undefined || !Number.isFinite(v)) return 't-na';
  if (v < b[0]) return 't-low';
  if (v < b[1]) return 't-mid';
  if (v < b[2]) return 't-high';
  return 't-max';
}

function bbTone(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return 't-na';
  return v >= 0 ? 't-pos' : 't-neg';
}

/** Opponent archetypes (agreed rules live on the server): icon and names. */
export const ARCHETYPES: Record<HudArchetype, { icon: LucideIcon; ru: string; en: string }> = {
  maniac: { icon: Flame, ru: 'Маньяк', en: 'Maniac' },
  station: { icon: Fish, ru: 'Колл-станция', en: 'Calling station' },
  loose_passive: { icon: Turtle, ru: 'Лузово-пассивный', en: 'Loose passive' },
  lag: { icon: Zap, ru: 'LAG', en: 'LAG' },
  tag: { icon: Shield, ru: 'TAG / рег', en: 'TAG / reg' },
  nit: { icon: Mountain, ru: 'Нит', en: 'Nit' },
  tight_passive: { icon: Rat, ru: 'Тайт-пассивный', en: 'Tight passive' },
};

/**
 * Play hints against each archetype (2-3 short lines in the hover card). Draft wording, to be
 * tuned with the user: general 6-max NL adjustments, not solver output.
 */
export const ARCHETYPE_HINTS: Record<HudArchetype, string[]> = {
  maniac: [
    'Против его 3-бета: 4-бет на вэлью шире, без позиции меньше коллов',
    'Постфлоп: давай ему ставить, чек-колл и чек-рейз сильными',
    'Не блефуй в лоб — он не фолдит из принципа',
  ],
  station: [
    'Вэлью-бет тоньше и крупнее на всех улицах',
    'Блефы почти убрать — он доезжает до вскрытия',
    'Изолируй его лимпы шире, в позиции',
  ],
  loose_passive: [
    'Изолируй лимпы и ставь контбет часто',
    'Его рейз или донк на тёрне/ривере — почти всегда сила',
    'Вэлью тоньше, блефов меньше, чем против рега',
  ],
  lag: [
    'Шире защищайся против опенов, больше 3-бета в позиции',
    'Ловушки: чек-колл сильными, дай ему блефовать',
    'Не фолди слишком часто на одну агрессию',
  ],
  tag: [
    'Стандартная игра, без больших отклонений',
    'Если Fold to 3B от 55% — 3-бети его опены шире',
    'Его линии честные: крупная агрессия на ривере — сила',
  ],
  nit: [
    'Воруй его блайнды; его опены уважай — 3-бет только на вэлью',
    'Его 3-бет и рейз постфлоп — уважай, фолди маргиналы',
    'Против его ставок блефуй реже, против чеков — чаще',
  ],
  tight_passive: [
    'Контбеты и баррели проходят часто',
    'Его ставка или рейз — почти всегда натс-ориентированно',
    'Вэлью тоньше не нужно: он платит только сильным',
  ],
};

/** `"
Маньяк / Maniac"` for panel tooltips, or `""` without an archetype. */
export function archetypeTitle(stats: HudSeatStats | null | undefined): string {
  const a = stats?.archetype ? ARCHETYPES[stats.archetype] : undefined;
  return a ? `
${a.ru} / ${a.en}` : '';
}

export function fmtHudPct(v: number | null | undefined): string {
  return v === null || v === undefined || !Number.isFinite(v) ? '--' : String(Math.round(v));
}

export function fmtHudHands(n: number): string {
  if (n >= 100_000) return `${Math.round(n / 1000)}K`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}K`;
  return String(n);
}

/** Where the hover card opens relative to the capsule (chosen from the panel's table position). */
export type HudCardPlacement = { vertical: 'below' | 'above'; align: 'center' | 'left' | 'right' };

export function hudCardPlacement(x: number, y: number): HudCardPlacement {
  return {
    vertical: y > 0.55 ? 'above' : 'below',
    align: x < 0.3 ? 'left' : x > 0.7 ? 'right' : 'center',
  };
}

/**
 * Hover-card stats: fetched once per player and kept for 30 s (the server caches as long), so
 * moving the mouse over panels again does not rescan the database.
 */
const detailCache = new Map<number, { at: number; data: HudPlayerDetail }>();
const DETAIL_TTL_MS = 30_000;

function useHudDetail(playerId: number | null | undefined, active: boolean): HudPlayerDetail | null {
  const cached = playerId != null ? detailCache.get(playerId) : undefined;
  const [data, setData] = useState<HudPlayerDetail | null>(cached?.data ?? null);
  useEffect(() => {
    if (!active || playerId == null) return undefined;
    const c = detailCache.get(playerId);
    if (c) setData(c.data);
    else setData(null);
    if (c && Date.now() - c.at < DETAIL_TTL_MS) return undefined;
    const ac = new AbortController();
    api
      .hudPlayerDetail(playerId, ac.signal)
      .then((d) => {
        detailCache.set(playerId, { at: Date.now(), data: d });
        setData(d);
      })
      .catch(() => undefined);
    return () => ac.abort();
  }, [playerId, active]);
  return playerId != null && data?.player_id === playerId ? data : null;
}

function CardCell({
  label,
  stat,
  value,
  opps,
}: {
  label: string;
  stat: string;
  value: number | null | undefined;
  opps?: number;
}) {
  const thin = opps !== undefined && opps < MIN_OPPS;
  return (
    <span className={`hud-card-cell${thin ? ' is-thin' : ''}`} title={opps !== undefined ? `${label}: ${opps} opp.` : label}>
      <span className={`hud-card-val ${hudTone(stat, value)}`}>
        {fmtHudPct(value)}
        {value !== null && value !== undefined && Number.isFinite(value) ? <small>%</small> : null}
      </span>
      <span className="hud-card-lbl">{label}</span>
    </span>
  );
}

function pctOf(s: HudDetailStat | undefined): number | null {
  return s ? s.pct : null;
}

/** WTSD (orange) and W$SD (blue) on one track, values sitting above the end of each fill. */
function ShowdownBar({ wtsd, wsd }: { wtsd: number | null; wsd: number | null }) {
  const w = (v: number | null) => (v === null || !Number.isFinite(v) ? 0 : Math.max(0, Math.min(100, v)));
  const a = w(wtsd);
  const b = w(wsd);
  // The shorter fill is drawn on top so both stay visible.
  const fills = [
    { cls: 'is-wtsd', v: a },
    { cls: 'is-wsd', v: b },
  ].sort((x, y) => y.v - x.v);
  // Close values would overlap: the smaller label then ends at its fill, the larger starts at its own.
  const close = Math.abs(a - b) < 14;
  const tag = (v: number, other: number, first: boolean) => ({
    left: `clamp(0.9em, ${v}%, calc(100% - 0.9em))`,
    transform: close ? (v < other || (v === other && first) ? 'translateX(-100%)' : 'translateX(0)') : undefined,
  });
  return (
    <span className="hud-sd" title="WTSD: went to showdown after seeing the flop · W$SD: won at showdown">
      <span className="hud-sd-lbl is-wtsd">WTSD</span>
      <span className="hud-sd-track-wrap">
        <span className="hud-sd-val is-wtsd" style={tag(a, b, true)}>
          {fmtHudPct(wtsd)}
        </span>
        <span className="hud-sd-val is-wsd" style={tag(b, a, false)}>
          {fmtHudPct(wsd)}
        </span>
        <span className="hud-sd-track">
          {fills.map((f) => (
            <span key={f.cls} className={`hud-sd-fill ${f.cls}`} style={{ width: `${f.v}%` }} />
          ))}
        </span>
      </span>
      <span className="hud-sd-lbl is-wsd">W$SD</span>
    </span>
  );
}

/** Note text and colour swatches in the hover card. Swatches work with the mouse only, so they
 * also work on the live overlay, which never takes keyboard focus; text is typed in the popup window. */
function CardNote({ name, pnote }: { name: string; pnote: PlayerNote | undefined }) {
  const stop = (e: React.SyntheticEvent) => e.stopPropagation();
  return (
    <span className="hud-card-note" onPointerDown={stop} onMouseDown={stop} onClick={stop}>
      {pnote?.text ? <span className="hud-card-note-text">{pnote.text}</span> : null}
      <span className="hud-card-swatches">
        {NOTE_COLORS.map((c) => (
          <button
            key={c.id}
            type="button"
            className={`hud-swatch${pnote?.color === c.id ? ' is-on' : ''}`}
            style={{ background: c.css }}
            title={pnote?.color === c.id ? 'снять метку' : `метка: ${c.ru}`}
            onClick={(e) => {
              e.stopPropagation();
              void savePlayerNote(name, pnote?.color === c.id ? null : c.id, pnote?.text ?? '').catch(() => {});
            }}
          />
        ))}
        <span className="hud-card-note-hint">{pnote?.text ? '' : 'текст — в попапе'}</span>
      </span>
    </span>
  );
}

function HudCard({
  stats,
  detail,
  placement,
  note,
  name,
  pnote,
}: {
  stats: HudSeatStats;
  detail: HudPlayerDetail | null;
  placement: HudCardPlacement;
  note?: string;
  name?: string;
  pnote?: PlayerNote;
}) {
  const arch = stats.archetype ? ARCHETYPES[stats.archetype] : undefined;
  const ArchIcon = arch?.icon;
  return (
    // data-hud-*: on the live overlay the card is its own clip rectangle (see HudOverlay).
    <span
      className={`hud-card is-${placement.vertical} is-${placement.align}`}
      data-hud-hit=""
      data-hud-more=""
    >
      <span className="hud-card-head">
        {ArchIcon ? <ArchIcon className="hud-arch" strokeWidth={2.4} /> : null}
        <span className="hud-card-arch">{arch ? arch.ru : 'Без типа'}</span>
        <span className="hud-card-meta">
          <span className={bbTone(stats.bb_per_100)}>
            {stats.bb_per_100 === null || !Number.isFinite(stats.bb_per_100)
              ? '--'
              : `${stats.bb_per_100 > 0 ? '+' : ''}${stats.bb_per_100.toFixed(1)}`}
          </span>
          <small> bb/100</small>
          <span className="hud-card-hands">{fmtHudHands(stats.hands)} рук</span>
        </span>
      </span>
      {stats.archetype ? (
        <span className="hud-card-hints">
          {ARCHETYPE_HINTS[stats.archetype].map((h) => (
            <span key={h}>{h}</span>
          ))}
        </span>
      ) : null}
      <span className="hud-card-grid">
        <CardCell label="VPIP" stat="vpip" value={stats.vpip} />
        <CardCell label="PFR" stat="pfr" value={stats.pfr} />
        <CardCell label="3-Bet" stat="three_bet" value={stats.three_bet} />
        <CardCell label="Fold to 3B" stat="fold_to_3bet" value={pctOf(detail?.fold_to_3bet)} opps={detail?.fold_to_3bet.opps} />
      </span>
      <span className="hud-card-grid">
        <CardCell label="C-Bet" stat="cbet" value={pctOf(detail?.cbet)} opps={detail?.cbet.opps} />
        <CardCell label="Fold to CB" stat="fold_to_cbet" value={pctOf(detail?.fold_to_cbet)} opps={detail?.fold_to_cbet.opps} />
        <CardCell label="Steal" stat="steal" value={pctOf(detail?.steal)} opps={detail?.steal.opps} />
        <CardCell label="Check/Raise" stat="check_raise" value={pctOf(detail?.check_raise)} opps={detail?.check_raise.opps} />
      </span>
      <ShowdownBar wtsd={stats.wtsd} wsd={stats.wsd} />
      {name ? <CardNote name={name} pnote={pnote} /> : null}
      <span className="hud-card-foot">
        WWSF <b className={hudTone('wwsf', stats.wwsf)}>{fmtHudPct(stats.wwsf)}</b>
        <span className="hud-card-hint">{note ?? 'клик — попап'}</span>
      </span>
    </span>
  );
}

export function HudStatPanelBody({
  stats,
  expanded,
  playerId,
  placement = { vertical: 'below', align: 'center' },
  note,
  name,
}: {
  stats: HudSeatStats | null | undefined;
  expanded: boolean;
  /** Database player id; without it (incognito seat) the card shows only the summary stats. */
  playerId?: number | null;
  placement?: HudCardPlacement;
  /** Small grey text in the card footer (hints, incognito marker). */
  note?: string;
  /** Nickname for the player note (colour tag + text); omit for incognito seats. */
  name?: string | null;
}) {
  const detail = useHudDetail(playerId, expanded && !!stats);
  const notes = usePlayerNotes();
  const key = playerId != null ? noteKey(name) : '';
  const pnote = key ? notes[key] : undefined;
  const tag = noteColorCss(pnote?.color);
  if (!stats) {
    return (
      <span className="hud-row">
        <span className="t-na">-</span>
        <span className="hud-sep">/</span>
        <span className="t-na">-</span>
        <span className="hud-sep">/</span>
        <span className="t-na">-</span>
        <span className="hud-n">0</span>
      </span>
    );
  }
  const st = stats;
  const arch = st.archetype ? ARCHETYPES[st.archetype] : undefined;
  const ArchIcon = arch?.icon;
  return (
    <>
      <span className="hud-row">
        {tag ? <span className="hud-tag" style={{ background: tag }} /> : null}
        {pnote?.text ? <StickyNote className="hud-note-ic" strokeWidth={2.4} aria-label="note" /> : null}
        {ArchIcon ? <ArchIcon className="hud-arch" aria-label={arch?.en} strokeWidth={2.4} /> : null}
        <span className={hudTone('vpip', st.vpip)}>{fmtHudPct(st.vpip)}</span>
        <span className="hud-sep">/</span>
        <span className={hudTone('pfr', st.pfr)}>{fmtHudPct(st.pfr)}</span>
        <span className="hud-sep">/</span>
        <span className={hudTone('three_bet', st.three_bet)}>{fmtHudPct(st.three_bet)}</span>
        <span className="hud-n">{fmtHudHands(st.hands)}</span>
      </span>
      {expanded && (
        <HudCard stats={st} detail={detail} placement={placement} note={note} name={key || undefined} pnote={pnote} />
      )}
    </>
  );
}
