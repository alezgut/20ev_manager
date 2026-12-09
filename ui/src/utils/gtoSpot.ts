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
