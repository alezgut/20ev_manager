import React, { useEffect, useState } from 'react';
import {
  ChevronDown,
  ChevronUp,
  ChevronsDown,
  ChevronsUp,
  Crosshair,
  Flame,
  Lightbulb,
  Mountain,
  Phone,
  PhoneCall,
  Rat,
  Route,
  Shield,
  StickyNote,
  Swords,
  Turtle,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import { api } from '../../api/client';
import type { SubjectSpec } from '../../api/types';
import type { GtoGroupSummary, HudArchetype, HudDetailStat, HudLineHint, HudPlayerDetail, HudSeatStats, PlayerNote } from '../../api/client';
import { GTO_GROUP_EN, GTO_GROUP_RU, GTO_STYLE } from '../../utils/gtoStyle';
import { useI18n } from '../../i18n';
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
  donk: [5, 10, 20],
  four_bet: [5, 9, 14],
  fold_to_4bet: [35, 50, 65],
  btn_steal: [35, 45, 55],
  bb_fold_vs_btn: [30, 45, 60],
  bb_3bet_vs_btn: [8, 12, 18],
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

/**
 * Opponent archetypes (agreed rules live on the server): icon, names and, for fish, the colour
 * of the coach's model (Inferno / GreenLine "Изолейт фиша в позиции").
 */
export const ARCHETYPES: Record<HudArchetype, { icon: LucideIcon; ru: string; en: string; fish?: string }> = {
  passive_phone: { icon: Phone, ru: 'Пасс-телефон', en: 'Passive phone', fish: '#22c55e' },
  aggro_phone: { icon: PhoneCall, ru: 'Агро-телефон', en: 'Aggro phone', fish: '#f59e0b' },
  passive_folder: { icon: Turtle, ru: 'Пасс-фолдер', en: 'Passive folder', fish: '#9ca3af' },
  aggro_folder: { icon: Swords, ru: 'Агро-фолдер', en: 'Aggro folder', fish: '#60a5fa' },
  maniac: { icon: Flame, ru: 'Маньяк', en: 'Maniac', fish: '#ef4444' },
  lag: { icon: Zap, ru: 'LAG', en: 'LAG' },
  tag: { icon: Shield, ru: 'TAG / рег', en: 'TAG / reg' },
  nit: { icon: Mountain, ru: 'Нит', en: 'Nit' },
  tight_passive: { icon: Rat, ru: 'Тайт-пассивный', en: 'Tight passive' },
};

export type HintRow = { k?: string; t: string };

/**
 * Play hints per archetype. Fish: the coach's slides (isolate width, value, bluff, our checks
 * in position) plus his research figure "after we check the turn, he bets the river N%".
 * Regulars: draft wording, general 6-max NL adjustments.
 */
export const ARCHETYPE_HINTS: Record<HudArchetype, HintRow[]> = {
  passive_phone: [
    { k: 'Изолейт', t: 'Широко, руками с вэлью — доезжает, фолд-эквити нет' },
    { k: 'Вэлью', t: 'B-B по умолчанию, сайз по руке' },
    { k: 'Блеф', t: 'Бет + гивап, дешёвые отложенные' },
    { k: 'Чек IP', t: 'Нужна причина: блефов он не даст' },
    { k: 'Ривер', t: 'После чека тёрна ставит 37% — кетч только где много недоездов' },
  ],
  aggro_phone: [
    { k: 'Изолейт', t: 'Уже медианы, выше по картам: K6s > 76s' },
    { k: 'Вэлью', t: 'Фастплей, дорого и сразу' },
    { k: 'Блеф', t: 'Голый блеф флопа — нет; гивап' },
    { k: 'Чек IP', t: 'B-X-C со слабым ШДВ' },
    { k: 'Ривер', t: 'После чека тёрна ставит 56% — колл A-high, покеты, нижние пары' },
  ],
  passive_folder: [
    { k: 'Изолейт', t: 'Максимально широко — сдаётся' },
    { k: 'Вэлью', t: 'Тонкое вэлью не оплатит' },
    { k: 'Блеф', t: 'Цбет почти автопрофит, баррелим' },
    { k: 'Чек IP', t: 'Чекаем средние: сам ставит редко' },
    { k: 'Ривер', t: 'После чека тёрна ставит 40%' },
  ],
  aggro_folder: [
    { k: 'Изолейт', t: 'Шире медианы, руки, которые держат рейз' },
    { k: 'Вэлью', t: 'Ставим сами; на рейз — по руке' },
    { k: 'Блеф', t: 'Работает, но аккуратно с уязвимыми к рейзу' },
    { k: 'Чек IP', t: 'Часто ставит потом — кетчим' },
    { k: 'Ривер', t: 'После чека тёрна ставит 60%' },
  ],
  maniac: [
    { k: 'Изолейт', t: 'Руки на три улицы — воздух не выбить' },
    { k: 'Вэлью', t: 'Провоцируем, вэлью играем пассивно' },
    { k: 'Блеф', t: 'Почти нет' },
    { k: 'Чек IP', t: 'Чек флопа с уязвимыми к агрессии руками' },
    { k: 'Ривер', t: 'После чека тёрна ставит 72% — коллим' },
  ],
  lag: [
    { t: 'Шире защищайся против опенов, больше 3-бета в позиции' },
    { t: 'Ловушки: чек-колл сильными, дай ему блефовать' },
    { t: 'Не фолди слишком часто на одну агрессию' },
  ],
  tag: [
    { t: 'Стандартная игра, без больших отклонений' },
    { t: 'Если Fold to 3B от 55% — 3-бети его опены шире' },
    { t: 'Его линии честные: крупная агрессия на ривере — сила' },
  ],
  nit: [
    { t: 'Воруй его блайнды; его опены уважай — 3-бет только на вэлью' },
    { t: 'Его 3-бет и рейз постфлоп — уважай, фолди маргиналы' },
    { t: 'Против его ставок блефуй реже, против чеков — чаще' },
  ],
  tight_passive: [
    { t: 'Контбеты и баррели проходят часто' },
    { t: 'Его ставка или рейз — почти всегда натс-ориентированно' },
    { t: 'Вэлью тоньше не нужно: он платит только сильным' },
  ],
};

/**
 * Coach's line cheat sheet against fish ("Игра vs Fish", slide 22): bet sizes in % of pot per
 * street, X = check. River 50 may be 70; that does not apply to the turn and is no licence to
 * overbet as a bluff.
 */
export const FISH_LINES: [string, string, string, string][] = [
  ['IP · воздух', '33', '63', '50'],
  ['IP · линия с чеком', '33', 'X', '50'],
  ['После чека фиша · воздух', 'X', '50', '50'],
  ['OOP · бэкдор, без дро тёрна', '30', 'X', '50'],
  ['OOP · сильное дро, промах', '30', '90', 'X'],
  ['TP+ на три улицы', '30', '70', '70'],
  ['Сильное вэлью', '70+', '70+', '70+'],
  ['Средняя рука IP', '33', 'X', 'колл ≤70'],
  ['Средняя рука OOP', '30', 'X/C', 'X/C'],
];

/** Coach's preflop notes against fish (Inferno). */
export const FISH_PREFLOP = [
  'Нет инфы — играем как против агро-телефона',
  'Изолейт с позиции на одну раньше; цель — VPIP 45+, при 55+ с любой позиции',
  'Неэластичен к сайзу — тестируй 7–8 bb; BvB изолейт широко',
  'Лучшие флопы — A-high сухие, худшие — низкие связанные',
];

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
 * moving the mouse over panels again does not rescan the database. An entry remembers the hand
 * count of the summary stats the panel showed: after the active (or HUD) database changes, a
 * player with the same id there is a different player with quite another count, so the card
 * does not show the old database's figures. A count that only crept up (hands imported while
 * playing) is the same player: the entry is kept, so the card does not blink on every import.
 */
const detailCache = new Map<string, { at: number; hands: number | null; data: HudPlayerDetail }>();
const DETAIL_TTL_MS = 30_000;
/** Largest change of a player's hand count between two looks that still means "same database". */
const DETAIL_SAME_PLAYER_HANDS = 25;

function detailEntry(key: string, hands: number | null) {
  const c = detailCache.get(key);
  if (!c) return undefined;
  if (c.hands !== null && hands !== null && Math.abs(hands - c.hands) > DETAIL_SAME_PLAYER_HANDS) {
    detailCache.delete(key);
    return undefined;
  }
  return c;
}

function useHudDetail(
  playerId: number | null | undefined,
  active: boolean,
  activeDb = false,
  hands: number | null = null
): HudPlayerDetail | null {
  const cacheKey = `${activeDb ? 'a' : 'h'}:${playerId}`;
  const cached = playerId != null ? detailEntry(cacheKey, hands) : undefined;
  const [data, setData] = useState<HudPlayerDetail | null>(cached?.data ?? null);
  useEffect(() => {
    if (!active || playerId == null) return undefined;
    const c = detailEntry(cacheKey, hands);
    if (c) setData(c.data);
    else setData(null);
    if (c && Date.now() - c.at < DETAIL_TTL_MS) return undefined;
    const ac = new AbortController();
    api
      .hudPlayerDetail(playerId, ac.signal, activeDb)
      .then((d) => {
        detailCache.set(cacheKey, { at: Date.now(), hands, data: d });
        setData(d);
      })
      .catch(() => undefined);
    return () => ac.abort();
  }, [playerId, active, activeDb, cacheKey, hands]);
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
  const { tr } = useI18n();
  const thin = opps !== undefined && opps < MIN_OPPS;
  return (
    <span
      className={`hud-card-cell${thin ? ' is-thin' : ''}`}
      title={opps !== undefined ? `${label}: ${opps} ${tr('возм.', 'opp.')}` : label}
    >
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
  const { tr } = useI18n();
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
    <span
      className="hud-sd"
      title={tr(
        'WTSD: доходит до вскрытия, увидев флоп · W$SD: выигрывает на вскрытии',
        'WTSD: went to showdown after seeing the flop · W$SD: won at showdown'
      )}
    >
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

/** Content of Pasha's line badge: our line so far, the bet to make, its size and street. */
export function LineHintBody({ line }: { line: HudLineHint }) {
  const { tr } = useI18n();
  const hero = line.hero_line.split('.');
  const last = hero.pop();
  return (
    <span
      className="hud-line-body"
      title={`${tr('Фиш', 'Fish')}: ${line.villain_line} · ${line.note}${line.three_bet_pot ? ` · ${tr('3-бет банк', '3-bet pot')}` : ''}`}
    >
      <span className="hud-line-tag">{line.no ? `${tr('Паша', 'Pasha')} ${line.no}` : tr('Паша', 'Pasha')}</span>
      <span className="hud-line-seq">
        {hero.length ? <span className="was">{hero.join('.')}.</span> : null}
        <b>{last}</b>
      </span>
      <span className="hud-line-size">
        {line.size} {line.street}
      </span>
      {line.three_bet_pot ? <span className="hud-line-3b">3b</span> : null}
    </span>
  );
}

/** Cheat sheet against a fish (line sizes + preflop), opened from the card's bottom icons. */
function FishLines({ afq }: { afq?: number | null }) {
  const { tr } = useI18n();
  return (
    <span className="hud-fish">
      <span className="hud-fish-sub">{afq != null ? `AFQ ${Math.round(afq)}%` : tr('подтип по PFR', 'subtype by PFR')}</span>
      <span className="hud-fish-grid">
        <span className="h">{tr('Спот', 'Spot')}</span>
        <span className="h">{tr('Флоп', 'Flop')}</span>
        <span className="h">{tr('Тёрн', 'Turn')}</span>
        <span className="h">{tr('Ривер', 'River')}</span>
        {FISH_LINES.map((r) => (
          <React.Fragment key={r[0]}>
            <span>{r[0]}</span>
            <span className="n">{r[1]}</span>
            <span className="n">{r[2]}</span>
            <span className="n">{r[3]}</span>
          </React.Fragment>
        ))}
      </span>
      <span className="hud-card-hints">
        {FISH_PREFLOP.map((x) => (
          <span key={x}>{x}</span>
        ))}
      </span>
    </span>
  );
}

/** Note text and colour swatches in the hover card. Swatches work with the mouse only, so they
 * also work on the live overlay, which never takes keyboard focus; text is typed in the popup window. */
function CardNote({ name, pnote }: { name: string; pnote: PlayerNote | undefined }) {
  const { tr } = useI18n();
  const stop = (e: React.SyntheticEvent) => e.stopPropagation();
  return (
    <span className="hud-card-note" onPointerDown={stop} onMouseDown={stop} onClick={stop}>
      {pnote?.text ? <span className="hud-card-note-text">{pnote.text}</span> : null}
      <span className="hud-card-swatches" role="group" aria-label={tr('Метка игрока', 'Player tag')}>
        {NOTE_COLORS.map((c) => {
          const on = pnote?.color === c.id;
          const label = on ? tr('Снять метку', 'Remove tag') : `${tr('Метка', 'Tag')}: ${tr(c.ru, c.id)}`;
          return (
            <button
              key={c.id}
              type="button"
              className={`hud-swatch${on ? ' is-on' : ''}`}
              style={{ background: c.css }}
              title={label}
              aria-label={label}
              aria-pressed={on}
              onClick={(e) => {
                e.stopPropagation();
                // Colour only: the server keeps the current text (it may have just been edited
                // in a popup window, newer than this card's copy).
                void savePlayerNote(name, on ? null : c.id).catch(() => {});
              }}
            />
          );
        })}
        <span className="hud-card-note-hint">{pnote?.text ? '' : tr('текст — в попапе', 'text — in the popup')}</span>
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
  embedded = false,
}: {
  stats: HudSeatStats;
  detail: HudPlayerDetail | null;
  placement: HudCardPlacement;
  note?: string;
  name?: string;
  pnote?: PlayerNote;
  /** Laid out in place (a popup cell), not floating next to a table panel. */
  embedded?: boolean;
}) {
  const { tr } = useI18n();
  const arch = stats.archetype ? ARCHETYPES[stats.archetype] : undefined;
  const ArchIcon = arch?.icon;
  const WwsfIcon = ArchIcon ?? Crosshair;
  const [open, setOpen] = useState<'hints' | 'lines' | null>(null);
  useEffect(() => {
    // The live overlay clips its window to the card: let it re-measure after the resize.
    window.dispatchEvent(new Event('hud-region-dirty'));
  }, [open]);
  const hints = stats.archetype ? ARCHETYPE_HINTS[stats.archetype] : undefined;
  const stop = (e: React.SyntheticEvent) => e.stopPropagation();
  const toggle = (what: 'hints' | 'lines') => (e: React.MouseEvent) => {
    e.stopPropagation();
    setOpen((v) => (v === what ? null : what));
  };
  return (
    // data-hud-*: on the live overlay the card is its own clip rectangle (see HudOverlay).
    <span
      className={embedded ? 'hud-card is-embedded' : `hud-card is-${placement.vertical} is-${placement.align}`}
      data-hud-hit=""
      data-hud-more=""
    >
      <span className="hud-card-head">
        {ArchIcon ? <ArchIcon className="hud-arch" strokeWidth={2.4} /> : null}
        <span className="hud-card-arch" style={arch?.fish ? { color: arch.fish } : undefined}>
          {arch ? tr(arch.ru, arch.en) : tr('Без типа', 'No type')}
        </span>
        <span
          className={`hud-wwsf ${hudTone('wwsf', stats.wwsf)}`}
          title={tr('WWSF: выигрывает банк, увидев флоп (норма 6-max ~46%)', 'WWSF: wins the pot after seeing the flop (6-max norm ~46%)')}
        >
          <WwsfIcon className="hud-wwsf-ic" strokeWidth={2.4} />
          <small>WWSF</small>
          <b>{fmtHudPct(stats.wwsf)}</b>
        </span>
        <span className="hud-card-meta">
          <span className={bbTone(stats.bb_per_100)} title="bb/100">
            {stats.bb_per_100 === null || !Number.isFinite(stats.bb_per_100)
              ? '--'
              : `${stats.bb_per_100 > 0 ? '+' : ''}${stats.bb_per_100.toFixed(1)}`}
          </span>
          <small> bb/100</small>
        </span>
      </span>
      <span className="hud-card-grid">
        <CardCell label="VPIP" stat="vpip" value={stats.vpip} />
        <CardCell label="PFR" stat="pfr" value={stats.pfr} />
        <CardCell label="3-Bet" stat="three_bet" value={stats.three_bet} />
        <CardCell label="Fold 3B" stat="fold_to_3bet" value={pctOf(detail?.fold_to_3bet)} opps={detail?.fold_to_3bet.opps} />
      </span>
      <span className="hud-card-grid">
        <CardCell label="C-Bet" stat="cbet" value={pctOf(detail?.cbet)} opps={detail?.cbet.opps} />
        <CardCell label="Fold CB" stat="fold_to_cbet" value={pctOf(detail?.fold_to_cbet)} opps={detail?.fold_to_cbet.opps} />
        <CardCell label="Donk" stat="donk" value={pctOf(detail?.donk)} opps={detail?.donk?.opps} />
        <CardCell label="Check/ Raise" stat="check_raise" value={pctOf(detail?.check_raise)} opps={detail?.check_raise.opps} />
      </span>
      <span className="hud-card-grid is-5">
        <CardCell label="4-Bet" stat="four_bet" value={pctOf(detail?.four_bet)} opps={detail?.four_bet?.opps} />
        <CardCell label="Fold 4B" stat="fold_to_4bet" value={pctOf(detail?.fold_to_4bet)} opps={detail?.fold_to_4bet?.opps} />
        <CardCell label="BTN Steal" stat="btn_steal" value={pctOf(detail?.btn_steal)} opps={detail?.btn_steal?.opps} />
        <CardCell
          label="BB Fold vs BTN"
          stat="bb_fold_vs_btn"
          value={pctOf(detail?.bb_fold_vs_btn)}
          opps={detail?.bb_fold_vs_btn?.opps}
        />
        <CardCell
          label="BB 3B vs BTN"
          stat="bb_3bet_vs_btn"
          value={pctOf(detail?.bb_3bet_vs_btn)}
          opps={detail?.bb_3bet_vs_btn?.opps}
        />
      </span>
      {detail?.gto && detail.gto.length > 0 ? <GtoCardRow groups={detail.gto} /> : null}
      <ShowdownBar wtsd={stats.wtsd} wsd={stats.wsd} />
      {name ? <CardNote name={name} pnote={pnote} /> : null}
      <span className="hud-card-foot" onPointerDown={stop} onMouseDown={stop} onClick={stop}>
        {hints ? (
          <button
            type="button"
            className={`hud-card-ib${open === 'hints' ? ' is-on' : ''}`}
            title={tr('Подсказки против типа', 'Hints against this type')}
            aria-label={tr('Подсказки против типа', 'Hints against this type')}
            aria-expanded={open === 'hints'}
            onClick={toggle('hints')}
          >
            <Lightbulb strokeWidth={2.2} />
            {open === 'hints' ? <ChevronUp strokeWidth={2.4} /> : <ChevronDown strokeWidth={2.4} />}
          </button>
        ) : null}
        {arch?.fish ? (
          <button
            type="button"
            className={`hud-card-ib${open === 'lines' ? ' is-on' : ''}`}
            title={tr('Линии и префлоп против фиша', 'Lines and preflop against a fish')}
            aria-label={tr('Линии и префлоп против фиша', 'Lines and preflop against a fish')}
            aria-expanded={open === 'lines'}
            onClick={toggle('lines')}
          >
            <Route strokeWidth={2.2} />
            {open === 'lines' ? <ChevronsUp strokeWidth={2.4} /> : <ChevronsDown strokeWidth={2.4} />}
          </button>
        ) : null}
        <span className="hud-card-hands">
          {fmtHudHands(stats.hands)} <small>{tr('рук', 'hands')}</small>
        </span>
        <span className="hud-card-hint">{note ?? tr('клик — попап', 'click — popup')}</span>
      </span>
      {open === 'hints' && hints ? (
        <span className={`hud-card-hints${arch?.fish ? ' is-fish' : ''}`}>
          {hints.map((h) => (
            <span key={h.t}>
              {h.k ? <b>{h.k}</b> : null}
              {h.t}
            </span>
          ))}
        </span>
      ) : null}
      {open === 'lines' && arch?.fish ? <FishLines afq={stats.afq} /> : null}
    </span>
  );
}

/** Chip labels in the card: what the player does in that preflop spot (player % / GTO %). */
const GTO_CHIP: Record<string, string> = { open: 'RFI', vs_open: '3B', vs_3bet: 'vs3B', other: '' };

/** Preflop against the GTO template: opens, 3-bets vs an open, play vs a 3-bet; colour = style. */
function GtoCardRow({ groups }: { groups: GtoGroupSummary[] }) {
  const { tr } = useI18n();
  return (
    <span className="hud-card-gto">
      <span className="hud-card-gto-label">GTO</span>
      {groups.map((g) => {
        const st = GTO_STYLE[g.style];
        return (
          <span
            key={g.group}
            className="hud-card-gto-chip"
            style={{ borderColor: st.color, color: st.color }}
            title={`${tr(GTO_GROUP_RU[g.group], GTO_GROUP_EN[g.group])}: ${tr('рейз', 'raise')} ${g.raise_pct.toFixed(0)}% (GTO ${g.gto_raise_pct.toFixed(0)}%), ${tr('фолд', 'fold')} ${g.fold_pct.toFixed(0)}% (GTO ${g.gto_fold_pct.toFixed(0)}%), ${g.n} ${tr('решений', 'decisions')} — ${tr(st.ru, st.en)}`}
          >
            <small>{GTO_CHIP[g.group]}</small>
            {g.raise_pct.toFixed(0)}
            <small>/{g.gto_raise_pct.toFixed(0)}</small>
          </span>
        );
      })}
    </span>
  );
}

/** The table HUD card for a popup's subject (player or alias), drawn in place in a popup cell. */
export function HudSubjectCard({
  subject,
  dbPath,
  refreshKey,
}: {
  subject: SubjectSpec;
  dbPath: string | null;
  refreshKey?: string | number;
}) {
  const { tr } = useI18n();
  const [data, setData] = useState<{ stats: HudSeatStats | null; detail: HudPlayerDetail | null } | null>(null);
  const [failed, setFailed] = useState(false);
  const subjectKey = JSON.stringify(subject);
  useEffect(() => {
    const ac = new AbortController();
    setFailed(false);
    api
      .hudSubjectCard(subject, dbPath, ac.signal)
      .then((r) => {
        if (!ac.signal.aborted) setData(r);
      })
      .catch(() => {
        if (!ac.signal.aborted) setFailed(true);
      });
    return () => ac.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [subjectKey, dbPath, refreshKey]);
  if (!data?.stats) {
    return (
      <span className="hud-card is-embedded is-empty">
        {failed ? tr('HUD: ошибка загрузки', 'HUD: failed to load') : data ? tr('HUD: нет рук', 'HUD: no hands') : 'HUD…'}
      </span>
    );
  }
  return (
    <HudCard
      stats={data.stats}
      detail={data.detail}
      placement={{ vertical: 'below', align: 'center' }}
      note=""
      embedded
    />
  );
}

export function HudStatPanelBody({
  stats,
  expanded,
  playerId,
  placement = { vertical: 'below', align: 'center' },
  note,
  name,
  activeDb = false,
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
  /** Replayer: stats from the active database instead of the HUD-pinned one. */
  activeDb?: boolean;
}) {
  const { tr } = useI18n();
  const detail = useHudDetail(playerId, expanded && !!stats, activeDb, stats?.hands ?? null);
  const notes = usePlayerNotes();
  const key = playerId != null ? noteKey(name) : '';
  const pnote = key ? notes[key] : undefined;
  const tag = noteColorCss(pnote?.color);
  if (!stats) {
    return (
      <span className="hud-row">
        <span className="t-na">--</span>
        <span className="hud-sep">/</span>
        <span className="t-na">--</span>
        <span className="hud-sep">/</span>
        <span className="t-na">--</span>
        <span className="hud-n">--</span>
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
        {pnote?.text ? <StickyNote className="hud-note-ic" strokeWidth={2.4} aria-label={tr('заметка', 'note')} /> : null}
        {ArchIcon ? <ArchIcon className="hud-arch" aria-label={arch ? tr(arch.ru, arch.en) : undefined} strokeWidth={2.4} /> : null}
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
