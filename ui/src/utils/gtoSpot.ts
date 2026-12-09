import type { GtoChartSpot } from '../api/client';

/**
 * Human-readable description of a GTO template spot, built from the node's `hero` and `line`.
 * Pure (no React): every text comes in two languages, the caller picks with `tr`.
 *
 * `line`: tokens joined by `/`, each `<seat index>:<F|C|R><size>`; seats 0..5 = LJ, HJ, CO, BU, SB, BB;
 * the raise size is "raise to", in bb. An empty line means LJ acts first.
 */

export const GTO_SEATS = ['LJ', 'HJ', 'CO', 'BU', 'SB', 'BB'] as const;

export interface GtoText {
  ru: string;
  en: string;
}

export interface GtoSpotStep {
  text: GtoText;
  /** The step was made by the hero (shown bold in the accent colour). */
  hero: boolean;
}

export interface GtoSpotDesc {
  /** Situation name, e.g. "Против 3-бета SB". */
  title: GtoText;
  /** Raise chain, in order: `BU 2.5` → `SB 11`. Empty for an open raise. */
  chain: GtoSpotStep[];
  /** Tail: who raised earlier and then folded (" · HJ фолд"); empty text when none. */
  tail: GtoText;
  /** Replaces the chain when it is empty ("folded to hero" / "first to act"). */
  note: GtoText;
  /** Number of raises in the line. */
  raises: number;
}

const ALLIN_FROM = 100;

function fmtSize(raw: string): { num: number; txt: string } {
  const num = parseFloat(raw);
  return { num, txt: Number.isFinite(num) ? String(num) : raw };
}

export function describeGtoSpot(hero: string, line: string): GtoSpotDesc {
  const heroIdx = GTO_SEATS.indexOf(hero as (typeof GTO_SEATS)[number]);
  const tokens = line
    .split('/')
    .map((t) => t.trim())
    .filter(Boolean)
    .map((t) => {
      const [seat, act] = t.split(':');
      const idx = Number(seat);
      return { idx, pos: GTO_SEATS[idx] ?? `#${seat}`, kind: (act ?? '').charAt(0), size: (act ?? '').slice(1) };
    });

  const chain: GtoSpotStep[] = [];
  const raisedBy = new Set<number>();
  const foldedAfterRaise: number[] = [];
  let raises = 0;
  let lastRaiser = '';
  let lastSize = 0;
  let heroRaised = false;

  for (const t of tokens) {
    const isHero = t.idx === heroIdx;
    if (t.kind === 'R') {
      raises += 1;
      const { num, txt } = fmtSize(t.size);
      lastRaiser = t.pos;
      lastSize = num;
      raisedBy.add(t.idx);
      if (isHero) heroRaised = true;
      const allin = Number.isFinite(num) && num >= ALLIN_FROM;
      chain.push({
        text: {
          ru: `${t.pos} ${allin ? 'олл-ин' : txt}`,
          en: `${t.pos} ${allin ? 'all-in' : txt}`,
        },
        hero: isHero,
      });
    } else if (t.kind === 'C') {
      chain.push({ text: { ru: `${t.pos} колл`, en: `${t.pos} call` }, hero: isHero });
    } else if (t.kind === 'F') {
      if (raisedBy.has(t.idx) && !foldedAfterRaise.includes(t.idx)) foldedAfterRaise.push(t.idx);
    }
  }

  let ru: string;
  let en: string;
  if (raises === 0) {
    ru = 'Опен-рейз';
    en = 'Open raise';
  } else if (raises === 1) {
    ru = `Против опена ${lastRaiser}`;
    en = `vs ${lastRaiser} open`;
  } else {
    ru = `Против ${raises + 1}-бета ${lastRaiser}`;
    en = `vs ${lastRaiser} ${raises + 1}-bet`;
  }
  if (raises >= 2 && !heroRaised) {
    ru += ' · холодный';
    en += ' · cold';
  }
  if (raises >= 1 && lastSize >= ALLIN_FROM) {
    ru += ' · олл-ин';
    en += ' · all-in';
  }

  const tail: GtoText = { ru: '', en: '' };
  for (const idx of foldedAfterRaise) {
    const pos = GTO_SEATS[idx] ?? `#${idx}`;
    tail.ru += ` · ${pos} фолд`;
    tail.en += ` · ${pos} fold`;
  }

  const note: GtoText =
    heroIdx === 0 ? { ru: 'первое слово', en: 'first to act' } : { ru: 'все до него сфолдили', en: 'folded to hero' };

  return { title: { ru, en }, chain, tail, note: chain.length === 0 ? note : { ru: '', en: '' }, raises };
}

/** Plain-text form of the chain + tail (for `title` attributes). */
export function gtoSpotChainText(d: GtoSpotDesc, isEn: boolean): string {
  const pick = (t: GtoText) => (isEn ? t.en : t.ru);
  if (d.chain.length === 0) return pick(d.note);
  return d.chain.map((s) => pick(s.text)).join(' → ') + pick(d.tail);
}

/* ---------------------------------------------------------------------------------------------
 * Chart templates (hand-drawn charts): the spot comes as a structure, not as a line.
 * ------------------------------------------------------------------------------------------- */


export interface ChartSpotDesc {
  /** "Опен-рейз", "Защита BB против CO", "Сквиз: ранний + поздний". */
  title: GtoText;
  /** "20 bb (17.5–22.5) · поздняя · против рега". */
  sub: GtoText;
}

const SQZ_EARLY = ['EP', 'MP', 'LJ'];

function seats(list: string[]): string {
  if (list.length === 0) return '';
  if (list.length === 1) return list[0];
  return `${list[0]}–${list[list.length - 1]}`;
}

function num(v: number): string {
  return Number.isInteger(v) ? String(v) : v.toFixed(1);
}

/** "20 bb (17.5–22.5)", "40+ bb (от 32.5)", "15–25 bb". */
export function chartStackText(s: GtoChartSpot): GtoText {
  const written = s.stack_point
    ? num(s.stack_from)
    : s.stack_to == null
      ? `${num(s.stack_from)}+`
      : `${num(s.stack_from)}–${num(s.stack_to)}`;
  const lo = num(s.stack_lo);
  const hi = s.stack_hi == null ? null : num(s.stack_hi);
  const sameAsWritten = s.stack_lo === s.stack_from && (s.stack_hi ?? null) === (s.stack_to ?? null);
  if (sameAsWritten) return { ru: `${written} bb`, en: `${written} bb` };
  if (hi == null) return { ru: `${written} bb (от ${lo})`, en: `${written} bb (from ${lo})` };
  return { ru: `${written} bb (${lo}–${hi})`, en: `${written} bb (${lo}–${hi})` };
}

const STAGE_TEXT: Record<string, GtoText> = {
  early: { ru: 'ранняя', en: 'early' },
  late: { ru: 'поздняя', en: 'late' },
  prebubble: { ru: 'пребабл', en: 'pre-bubble' },
};

export function describeChartSpot(s: GtoChartSpot): ChartSpotDesc {
  const v = seats(s.villains);
  let title: GtoText;
  switch (s.scenario) {
    case 'rfi':
      title =
        s.group === 'bvb'
          ? { ru: 'SB против BB · нет опена', en: 'SB vs BB · unopened' }
          : { ru: 'Опен-рейз', en: 'Open raise' };
      break;
    case 'iso':
      title = { ru: 'Изолейт против лимпа', en: 'Isolation vs limp' };
      break;
    case 'bb_def':
      title = {
        ru: `Защита BB против ${v}${s.open_min != null ? ` · опен ${num(s.open_min)}+ bb` : ''}`,
        en: `BB defence vs ${v}${s.open_min != null ? ` · open ${num(s.open_min)}+ bb` : ''}`,
      };
      break;
    case 'vs_open':
      title = v ? { ru: `Против опена ${v}`, en: `vs ${v} open` } : { ru: 'Против опена', en: 'vs open' };
      break;
    case 'squeeze': {
      const g = (list: string[]): GtoText =>
        list.length > 0 && list.every((p) => SQZ_EARLY.includes(p))
          ? { ru: 'ранний', en: 'early' }
          : { ru: 'поздний', en: 'late' };
      const a = g(s.villains);
      const b = g(s.callers);
      title = { ru: `Сквиз: ${a.ru} + ${b.ru}`, en: `Squeeze: ${a.en} + ${b.en}` };
      break;
    }
    case 'vs_3bet':
      title = { ru: `Против 3-бета ${v}`, en: `vs ${v} 3-bet` };
      break;
    case 'bvb_limp':
      title = { ru: 'BB против лимпа SB', en: 'BB vs SB limp' };
      break;
    case 'bvb_raise':
      title = { ru: 'BB против рейза SB', en: 'BB vs SB raise' };
      break;
    default:
      title = { ru: s.section, en: s.section };
  }
  const st = chartStackText(s);
  const parts: GtoText[] = [st];
  if (s.stage) parts.push(STAGE_TEXT[s.stage] ?? { ru: s.stage, en: s.stage });
  if (s.opp) parts.push(s.opp === 'fish' ? { ru: 'против фиша', en: 'vs fish' } : { ru: 'против рега', en: 'vs reg' });
  if (s.open_max != null) parts.push({ ru: `опен < ${num(s.open_max)} bb`, en: `open < ${num(s.open_max)} bb` });
  return {
    title,
    sub: { ru: parts.map((p) => p.ru).join(' · '), en: parts.map((p) => p.en).join(' · ') },
  };
}
