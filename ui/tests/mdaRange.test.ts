// Range text of an MDA spot: what is copied parses back into the combos of the legend.
// Run: node --test ui/tests/mdaRange.test.ts   (Node 23.6+ strips the types itself)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MATRIX_HANDS,
  actionWeights,
  formatRange,
  handCombos,
  mdaHandAt,
  parseRange,
  rangeCombos,
  type RangeHands,
} from '../src/utils/mdaRange.ts';

// A synthetic spot: actions Call, Raise, All-in, Fold (fold last), as the server sends them.
const hands: RangeHands = {
  AA: { w: 1, f: [0, 0.75, 0.25, 0] },
  KK: { w: 1, f: [0, 1, 0, 0] },
  AKs: { w: 0.5, f: [0.5, 0.5, 0, 0] },
  AKo: { w: 1, f: [0.25, 0.25, 0, 0.5] },
  A5s: { w: 0.25, f: [0, 1, 0, 0] },
  '72o': { w: 1, f: [0, 0, 0, 1] },
  '32s': { w: 0, f: [0, 0, 0, 0] },
};

/** Legend combos of action `i`, as the server counts them. */
function legendCombos(i: number): number {
  let s = 0;
  for (const [h, d] of Object.entries(hands)) s += handCombos(h) * d.w * d.f[i];
  return s;
}

test('matrix order starts at AA, suited above the diagonal', () => {
  assert.equal(MATRIX_HANDS.length, 169);
  assert.deepEqual(MATRIX_HANDS.slice(0, 3), ['AA', 'AKs', 'AQs']);
  assert.equal(MATRIX_HANDS[13], 'AKo');
  assert.equal(MATRIX_HANDS[14], 'KK');
  assert.equal(MATRIX_HANDS[168], '22');
  assert.equal(mdaHandAt(12, 0), 'A2o');
  assert.equal(new Set(MATRIX_HANDS).size, 169);
  assert.equal(MATRIX_HANDS.reduce((a, h) => a + handCombos(h), 0), 1326);
});

test('weighted text: no suffix at 1, two decimals, zero weights left out, matrix order', () => {
  assert.equal(formatRange(actionWeights(hands, [1]), 'weighted'), 'AA:0.75,AKs:0.25,A5s:0.25,AKo:0.25,KK');
  assert.equal(formatRange(actionWeights(hands, [0]), 'weighted'), 'AKs:0.25,AKo:0.25');
  assert.equal(formatRange(actionWeights(hands, [2]), 'weighted'), 'AA:0.25');
  assert.equal(formatRange({ AA: 0.004, KK: 0.996, QQ: 0.333333 }, 'weighted'), 'KK,QQ:0.33');
});

test('copied text parses back into the legend combos of every action', () => {
  for (let i = 0; i < 4; i++) {
    const text = formatRange(actionWeights(hands, [i]), 'weighted');
    assert.equal(rangeCombos(parseRange(text)), legendCombos(i), `action ${i}: ${text}`);
  }
  // Everything but fold.
  const played = formatRange(actionWeights(hands, [0, 1, 2]), 'weighted');
  assert.equal(played, 'AA,AKs:0.5,A5s:0.25,AKo:0.5,KK');
  assert.equal(rangeCombos(parseRange(played)), legendCombos(0) + legendCombos(1) + legendCombos(2));
});

test('plain text keeps hands played at least half the time', () => {
  assert.equal(formatRange(actionWeights(hands, [1]), 'plain'), 'AA,KK');
  assert.equal(formatRange(actionWeights(hands, [0, 1, 2]), 'plain'), 'AA,AKs,AKo,KK');
});

test('rounding keeps the combos within half a hundredth of a weight per hand', () => {
  const w: Record<string, number> = {};
  MATRIX_HANDS.forEach((h, i) => (w[h] = ((i * 37) % 101) / 101));
  const back = rangeCombos(parseRange(formatRange(w, 'weighted')));
  assert.ok(Math.abs(back - rangeCombos(w)) < 169 * 12 * 0.005);
});
