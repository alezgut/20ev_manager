/**
 * Range text of an MDA spot for GTO+ / PioSolver / Flopzilla: `AA,KK,AKs:0.75,A5s:0.25`.
 *
 * Pure (no imports): `ui/tests/mdaRange.test.ts` runs it under plain Node.
 *
 * The weight of a hand for an action is the share of the hand reaching the spot (`w`, the site's
 * `limit`) times the frequency of the action. Hands are written in matrix order (from AA, row by
 * row, suited above the diagonal), a weight of 1 without a suffix, other weights rounded to two
 * decimals, zero weights left out.
 */

const RANKS = 'AKQJT98765432';

/** Matrix cell (row, col) -> hand class, ranks from the ace down; suited above the diagonal. */
export function mdaHandAt(row: number, col: number): string {
  const a = RANKS[row];
  const b = RANKS[col];
  if (row === col) return a + b;
  return row < col ? `${a}${b}s` : `${b}${a}o`;
}

/** The 169 hand classes in matrix order. */
export const MATRIX_HANDS: string[] = (() => {
  const out: string[] = [];
  for (let r = 0; r < 13; r++) for (let c = 0; c < 13; c++) out.push(mdaHandAt(r, c));
  return out;
})();

export function handCombos(hand: string): number {
  return hand.length === 2 ? 6 : hand[2] === 's' ? 4 : 12;
}

/** Hands of a spot as the server sends them. */
export interface RangeHands {
  [hand: string]: { w: number; f: number[] };
}

/** Weights of the hands for the actions `idx` (summed), e.g. every action but fold. */
export function actionWeights(hands: RangeHands, idx: number[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const h of MATRIX_HANDS) {
    const d = hands[h];
    if (!d || !(d.w > 0)) continue;
    let f = 0;
    for (const i of idx) f += d.f[i] ?? 0;
    const w = d.w * f;
    if (w > 0) out[h] = Math.min(1, w);
  }
  return out;
}

export type RangeFormat = 'weighted' | 'plain';

/** Weights are written with two decimals; below this a hand is left out of the plain range. */
export const PLAIN_MIN_WEIGHT = 0.5;

function weightText(w: number): string | null {
  const r = Math.round(w * 100) / 100;
  if (r <= 0) return null;
  if (r >= 1) return '';
  return String(r);
}

/**
 * `weighted`: every hand with its weight; `plain`: hands with a weight of at least 50%, no weights
 * (for tools that take no weights).
 */
export function formatRange(weights: Record<string, number>, format: RangeFormat): string {
  const out: string[] = [];
  for (const h of MATRIX_HANDS) {
    const w = weights[h];
    if (!(w > 0)) continue;
    if (format === 'plain') {
      if (w >= PLAIN_MIN_WEIGHT) out.push(h);
      continue;
    }
    const t = weightText(w);
    if (t == null) continue;
    out.push(t === '' ? h : `${h}:${t}`);
  }
  return out.join(',');
}

/** Hand -> weight of a range text written by `formatRange` (or by GTO+ / Pio in that form). */
export function parseRange(text: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const raw of text.split(',')) {
    const part = raw.trim();
    if (!part) continue;
    const [h, w] = part.split(':');
    const weight = w == null ? 1 : Number(w);
    if (!Number.isFinite(weight)) throw new Error(`bad weight in "${part}"`);
    if (!MATRIX_HANDS.includes(h)) throw new Error(`bad hand "${h}"`);
    out[h] = weight;
  }
  return out;
}

/** Combos of a range (hand -> weight). */
export function rangeCombos(weights: Record<string, number>): number {
  let s = 0;
  for (const [h, w] of Object.entries(weights)) s += handCombos(h) * w;
  return s;
}
