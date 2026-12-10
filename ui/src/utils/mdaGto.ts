/**
 * The field (an MDA spot) against GTO (a solver template node) hand by hand: what the MDA tab
 * paints when "where the field leaves GTO" is on.
 *
 * Pure (no imports): `ui/tests/mdaGto.test.ts` runs it under plain Node.
 *
 * Frequencies are compared among the hands that reach the spot on each side (the two ranges that
 * get there differ). A hand that hardly reaches the spot on one of the sides is not compared, and
 * a hand reaching it rarely is painted paler: its frequency there says little.
 */

/** `F` fold, `C` call / limp, `R` raise, `A` all-in, `X` check. */
type Kind = 'F' | 'C' | 'R' | 'A' | 'X';

/** What is compared: the share of the hand that does not fold, or that raises (all-ins in). */
export type DiffMeasure = 'continue' | 'raise';

/** A difference of at least this many percentage points is "notable": the cell is painted. */
export const DIFF_NOTABLE_PP = 20;
/** A difference this big (p.p.) is painted at full strength. */
export const DIFF_FULL_PP = 60;
/** A hand reaching the spot on either side less than this (0..1) is not compared. */
export const DIFF_MIN_REACH = 0.1;
/** A hand reaching the spot on both sides at least this much is painted at full strength. */
export const DIFF_FULL_REACH = 0.5;

export interface SideHand {
  /** Share of the hand class reaching the spot, 0..1. */
  w: number;
  /** Frequency of each action of the side (same order as its kinds), 0..1. */
  f: number[];
}

/** Frequency (0..1) of the measure in a hand; `null` if the hand does not reach the spot. */
export function measureFreq(hand: SideHand | undefined, kinds: readonly string[], measure: DiffMeasure): number | null {
  if (!hand || !(hand.w > 0)) return null;
  let s = 0;
  kinds.forEach((k, i) => {
    const take = measure === 'continue' ? k !== 'F' : k === 'R' || k === 'A';
    if (take) s += hand.f[i] ?? 0;
  });
  return Math.min(1, Math.max(0, s));
}

export interface HandDiff {
  /** Frequency of the measure, %, or `null` (does not reach the spot on that side). */
  field: number | null;
  gto: number | null;
  /** `field - gto`, p.p.; `null` when the hand is not compared. */
  diff: number | null;
  /** The smaller share reaching the spot of the two sides, 0..1. */
  reach: number;
  /** Paint strength, -1..1: above 0 the field does it more often than GTO, below 0 less often;
   *  0 when the difference is not notable or the hand is not compared. */
  level: number;
}

export function handDiff(
  field: SideHand | undefined,
  fieldKinds: readonly string[],
  gto: SideHand | undefined,
  gtoKinds: readonly string[],
  measure: DiffMeasure
): HandDiff {
  const a = measureFreq(field, fieldKinds, measure);
  const b = measureFreq(gto, gtoKinds, measure);
  const reach = Math.min(field?.w ?? 0, gto?.w ?? 0);
  const out: HandDiff = {
    field: a == null ? null : a * 100,
    gto: b == null ? null : b * 100,
    diff: null,
    reach,
    level: 0,
  };
  if (a == null || b == null || reach < DIFF_MIN_REACH) return out;
  const d = (a - b) * 100;
  out.diff = d;
  const ad = Math.abs(d);
  if (ad + 1e-9 < DIFF_NOTABLE_PP) return out;
  // From 0.35 at the threshold to 1 at DIFF_FULL_PP, times how much of the hand reaches the spot.
  const size = 0.35 + 0.65 * Math.min(1, (ad - DIFF_NOTABLE_PP) / (DIFF_FULL_PP - DIFF_NOTABLE_PP));
  const weight = Math.min(1, reach / DIFF_FULL_REACH);
  out.level = Math.sign(d) * size * weight;
  return out;
}

/** Hand-by-hand differences of a spot (hands reaching it on either side). */
export function spotDiffs(
  fieldHands: Record<string, SideHand>,
  fieldKinds: readonly string[],
  gtoHands: Record<string, SideHand>,
  gtoKinds: readonly string[],
  measure: DiffMeasure
): Record<string, HandDiff> {
  const out: Record<string, HandDiff> = {};
  const hands = new Set([...Object.keys(fieldHands), ...Object.keys(gtoHands)]);
  for (const h of hands) out[h] = handDiff(fieldHands[h], fieldKinds, gtoHands[h], gtoKinds, measure);
  return out;
}

/** Signed p.p. for a cell or a table: `+35`, `−12`, `0`. */
export function ppText(d: number): string {
  const r = Math.round(d);
  if (r === 0) return '0';
  return r > 0 ? `+${r}` : `−${-r}`;
}

/** Kinds grouped as in the spot summary: fold, call (check too), raise (all-in too). */
export function kindGroup(k: Kind | string): 'F' | 'C' | 'R' {
  if (k === 'F') return 'F';
  if (k === 'C' || k === 'X') return 'C';
  return 'R';
}

/** A number with one decimal in the interface's style: `17,5` in Russian, `17.5` in English
 *  (`trim`: `18` rather than `18,0`). */
export function num1(v: number, lang: 'ru' | 'en', trim = false): string {
  return v.toLocaleString(lang === 'en' ? 'en-US' : 'ru-RU', {
    minimumFractionDigits: trim ? 0 : 1,
    maximumFractionDigits: 1,
    useGrouping: false,
  });
}

/** Signed p.p. of the spot summary with one decimal: `+17,5` / `−3,0` (`+17.5` in English). */
export function ppText1(d: number, lang: 'ru' | 'en'): string {
  const a = num1(Math.abs(d), lang);
  return `${d > 0 ? '+' : '−'}${a}`;
}
