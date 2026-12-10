// Range text pasted by hand -> weights, and a manual GTO node of an MDA spot from those texts.
// Run: node --test ui/tests/mdaRangeText.test.ts   (Node 23.6+ strips the types itself)
// Synthetic ranges only: no real MDA / GTO ranges in the repository.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ALL_HANDS, buildManualNode, classCombos, parseRangeText, type ManualTexts } from '../src/utils/mdaRangeText.ts';
import { actionWeights, formatRange, type RangeHands } from '../src/utils/mdaRange.ts';

const ok = (text: string) => {
  const p = parseRangeText(text);
  assert.deepEqual(p.unparsed, [], `unparsed in "${text}": ${JSON.stringify(p.unparsed)}`);
  assert.deepEqual(p.errors, [], `errors in "${text}": ${JSON.stringify(p.errors)}`);
  return p.weights;
};

test('hand classes, any case and rank order; AK is both suits', () => {
  assert.deepEqual(ok('AA,AKs,AKo'), { AA: 1, AKs: 1, AKo: 1 });
  assert.deepEqual(ok('ak'), { AKs: 1, AKo: 1 });
  assert.deepEqual(ok('kas, QJO, tt'), { AKs: 1, QJo: 1, TT: 1 });
  assert.deepEqual(ok('AKS'), { AKs: 1 });
});

test('weights: colon with or without a space, fractions and percents', () => {
  assert.deepEqual(ok('AKs:0.75'), { AKs: 0.75 });
  assert.deepEqual(ok('AKs: 0.75'), { AKs: 0.75 });
  assert.deepEqual(ok('AKs : .5'), { AKs: 0.5 });
  assert.deepEqual(ok('AKs:75%'), { AKs: 0.75 });
  assert.deepEqual(ok('AKs: 75 %'), { AKs: 0.75 });
  assert.deepEqual(ok('AKs:1,AQs:0'), { AKs: 1, AQs: 0 });
});

test('separators: comma, semicolon, spaces, new lines', () => {
  assert.deepEqual(ok('AA;KK  QQ\nJJ,\r\nTT:0.5;\t99'), { AA: 1, KK: 1, QQ: 1, JJ: 1, TT: 0.5, '99': 1 });
});

test('single combos are summed into their class (mean over all its combos)', () => {
  // 1 + 0.5 of the 4 suited combos.
  const w = ok('AhKh:1,AsKs:0.5');
  assert.equal(w.AKs, 1.5 / 4);
  // Offsuit and pairs; ranks in any order, the same combo twice with the same weight is fine.
  assert.deepEqual(ok('KdAc, AcKd, 7h7d:0.5'), { AKo: 1 / 12, '77': 0.5 / 6 });
  // All 6 combos of a pair: the class at full weight.
  assert.deepEqual(ok('AsAh,AsAd,AsAc,AhAd,AhAc,AdAc'), { AA: 1 });
});

test('ranges: +, dash, pairs, both suits', () => {
  assert.deepEqual(Object.keys(ok('TT+')), ['TT', 'JJ', 'QQ', 'KK', 'AA']);
  assert.deepEqual(Object.keys(ok('A2s+')).length, 12);
  assert.ok(ok('A2s+').AKs === 1 && ok('A2s+').A2s === 1);
  assert.deepEqual(Object.keys(ok('KTs-K7s')).sort(), ['K7s', 'K8s', 'K9s', 'KTs']);
  assert.deepEqual(Object.keys(ok('K7s-KTs')).sort(), ['K7s', 'K8s', 'K9s', 'KTs']);
  assert.deepEqual(Object.keys(ok('99-66')).sort(), ['66', '77', '88', '99']);
  assert.deepEqual(Object.keys(ok('ATo+')).sort(), ['AJo', 'AKo', 'AQo', 'ATo']);
  assert.deepEqual(Object.keys(ok('AT+')).length, 8);
  assert.deepEqual(ok('QQ+:0.5'), { QQ: 0.5, KK: 0.5, AA: 0.5 });
  assert.deepEqual(Object.keys(ok('KTs - K8s')).sort(), ['K8s', 'K9s', 'KTs']);
  assert.deepEqual(Object.keys(ok('KTs–K8s')).sort(), ['K8s', 'K9s', 'KTs']);
});

test('GTO+ weight blocks are percents', () => {
  assert.deepEqual(ok('[75]AKs, AQs[/75], AA'), { AKs: 0.75, AQs: 0.75, AA: 1 });
  assert.deepEqual(ok('[50.0]KK,QQ:1[/50.0]'), { KK: 0.5, QQ: 1 });
});

test('the copied text of the tab parses back', () => {
  const hands: RangeHands = { AA: { w: 1, f: [0.25, 0.75] }, AKs: { w: 0.5, f: [0.5, 0.5] }, '72o': { w: 1, f: [1, 0] } };
  const text = formatRange(actionWeights(hands, [1]), 'weighted');
  assert.equal(text, 'AA:0.75,AKs:0.25');
  assert.deepEqual(ok(text), { AA: 0.75, AKs: 0.25 });
});

test('a decimal comma: read when commas never separate hands, else reported', () => {
  const p = parseRangeText('AKs:0,75; AQs:0,5\nAA');
  assert.equal(p.decimalComma, true);
  assert.deepEqual(p.weights, { AKs: 0.75, AQs: 0.5, AA: 1 });
  assert.deepEqual(parseRangeText('AKs:75,5%').weights, { AKs: 0.755 });
  // Commas also separate hands: `0,75` could be weight 0 and hand 75.
  const q = parseRangeText('AA,AKs:0,75,AQs');
  assert.equal(q.decimalComma, false);
  assert.deepEqual(q.weights, { AA: 1, AQs: 1 });
  assert.equal(q.unparsed.length, 1);
  assert.equal(q.unparsed[0].text, 'AKs:0,75');
  assert.match(q.unparsed[0].reason, /запятая/);
  // 1.22 is no weight: AA and the pair 22.
  assert.deepEqual(ok('AA:1,22'), { AA: 1, '22': 1 });
});

test('what is not understood is listed with the fragment, never dropped', () => {
  const p = parseRangeText('AA, Raise 2.5bb, AKx, KK:abc, AhAh, A5s-K2s, [/50], QQ');
  assert.deepEqual(p.weights, { AA: 1, QQ: 1 });
  assert.deepEqual(
    p.unparsed.map((u) => u.text),
    ['Raise', '2.5bb', 'AKx', 'KK:abc', 'AhAh', 'A5s-K2s', '[/50]']
  );
  assert.ok(p.unparsed.every((u) => u.reason.length > 0));
  assert.equal(parseRangeText('  ,; \n').empty, true);
  assert.equal(parseRangeText('[50]AA').unparsed[0].text, '[50]');
  // English messages.
  assert.match(parseRangeText('AKx', 'en').unparsed[0].reason, /not a hand/);
});

test('weights outside 0..1 and conflicting duplicates are errors naming the hand', () => {
  const p = parseRangeText('AKs:75, AQs:1.5, KK');
  assert.deepEqual(p.weights, { KK: 1 });
  assert.equal(p.errors.length, 2);
  assert.equal(p.errors[0].hand, 'AKs');
  assert.match(p.errors[0].reason, /AKs: вес 75 больше 1 — если это проценты, допишите %/);
  assert.match(p.errors[1].reason, /AQs: вес 1\.5/);
  const d = parseRangeText('TT+, AA:0.5');
  assert.equal(d.errors.length, 1);
  assert.equal(d.errors[0].hand, 'AA');
  assert.equal(d.weights.AA, 1);
  assert.equal(parseRangeText('AKs, AhKh').errors[0].hand, 'AKs');
  assert.equal(parseRangeText('AhKh, AKs').errors[0].hand, 'AKs');
  assert.equal(parseRangeText('AA, AA').errors.length, 0);
});

// ---------------------------------------------------------------------------------------------

const T = (p: Partial<ManualTexts>): ManualTexts => ({ fold: '', pass: '', raise: '', allin: '', range: '', ...p });

test('node: fold given, reach is the sum of the actions', () => {
  const n = buildManualNode(T({ fold: 'AKs:0.25, 72o', pass: 'AKs:0.5', raise: 'AA, AKs:0.25' }), { passKind: 'C', allReach: false });
  assert.equal(n.ok, true, n.errors.join('\n'));
  assert.deepEqual(n.actions.map((a) => a.kind), ['C', 'R', 'F']);
  assert.deepEqual(n.hands.AKs, [0.5, 0.25, 0.25]);
  assert.deepEqual(n.hands.AA, [0, 1, 0]);
  assert.deepEqual(n.hands['72o'], [0, 0, 1]);
  assert.equal(n.reach, 6 + 4 + 12);
  assert.equal(n.actions[1].combos, 6 + 1);
  assert.equal(n.foldFrom, 'text');
});

test('node: fold from the whole range, from all hands, or not at all', () => {
  const r = buildManualNode(T({ pass: 'AKs:0.5', raise: 'AA', range: 'AA, AKs, KK:0.5' }), { passKind: 'C', allReach: false });
  assert.equal(r.ok, true);
  assert.equal(r.foldFrom, 'range');
  assert.deepEqual(r.hands.AKs, [0.5, 0, 0.5]);
  assert.deepEqual(r.hands.KK, [0, 0, 0.5]);
  const all = buildManualNode(T({ raise: 'AA' }), { passKind: 'C', allReach: true });
  assert.equal(all.ok, true);
  assert.equal(all.foldFrom, 'all');
  assert.equal(all.reach, 1326);
  assert.equal(Object.keys(all.hands).length, 169);
  const none = buildManualNode(T({ raise: 'AA' }), { passKind: 'C', allReach: false });
  assert.equal(none.ok, false);
  assert.match(none.errors[0], /не из чего посчитать/);
  assert.equal(buildManualNode(T({ fold: 'AA' }), { passKind: 'C', allReach: false }).ok, false);
});

test('node: a sum over 1 and a negative fold are errors naming the hand; rounding is tolerated out loud', () => {
  const over = buildManualNode(T({ fold: 'AKs:0.5', pass: 'AKs:0.5', raise: 'AKs:0.25' }), { passKind: 'C', allReach: false });
  assert.equal(over.ok, false);
  assert.match(over.errors.join(), /AKs \(1\.25\)/);
  const neg = buildManualNode(T({ pass: 'AKs:0.75', range: 'AKs:0.5' }), { passKind: 'C', allReach: false });
  assert.equal(neg.ok, false);
  assert.match(neg.errors.join(), /AKs \(в диапазоне 0\.5, в действиях 0\.75\)/);
  // 0.34 + 0.34 + 0.33 = 1.01: the rounding of a copied range, scaled to 1 and said.
  const round = buildManualNode(T({ fold: 'AKs:0.33', pass: 'AKs:0.34', raise: 'AKs:0.34' }), { passKind: 'C', allReach: false });
  assert.equal(round.ok, true, round.errors.join());
  assert.ok(Math.abs(round.hands.AKs.reduce((a, x) => a + x, 0) - 1) < 1e-9);
  assert.match(round.notes[0], /округление/);
  // Range a hair under the actions: fold 0, said.
  const r = buildManualNode(T({ pass: 'AKs:0.505', raise: 'AKs:0.5', range: 'AKs' }), { passKind: 'C', allReach: false });
  assert.equal(r.ok, true, r.errors.join());
  assert.equal(r.hands.AKs[2], 0);
  // Unparsed text and parse errors block saving.
  assert.equal(buildManualNode(T({ fold: 'AA', raise: 'KK, junk' }), { passKind: 'C', allReach: false }).ok, false);
  assert.equal(buildManualNode(T({ fold: 'AA', raise: 'KK:3' }), { passKind: 'C', allReach: false }).ok, false);
});

test('node: the range differing from the actions is a note; check instead of call', () => {
  const n = buildManualNode(T({ fold: 'AKs:0.5', pass: 'AKs:0.5', range: 'AKs:0.5' }), { passKind: 'X', allReach: false });
  assert.equal(n.ok, true);
  assert.deepEqual(n.actions.map((a) => a.kind), ['X', 'F']);
  assert.match(n.notes.join(), /расходится/);
});

test('round trip: copied ranges of every action (fold too) rebuild the node within rounding', () => {
  // A synthetic spot: Call, Raise, All-in, Fold; every hand reaches it with some weight.
  const spot: RangeHands = {};
  ALL_HANDS.forEach((h, i) => {
    const w = ((i * 37) % 100) / 100;
    const a = ((i * 13) % 4) / 10;
    const b = ((i * 7) % 4) / 10;
    const c = ((i * 11) % 3) / 10;
    spot[h] = { w, f: [a, b, c, Math.max(0, 1 - a - b - c)] };
  });
  const copy = (i: number) => formatRange(actionWeights(spot, [i]), 'weighted');
  const n = buildManualNode(T({ pass: copy(0), raise: copy(1), allin: copy(2), fold: copy(3) }), { passKind: 'C', allReach: false });
  assert.equal(n.ok, true, n.errors.join('\n'));
  let reach = 0;
  const tot = [0, 0, 0, 0];
  for (const [h, d] of Object.entries(spot)) {
    const c = classCombos(h);
    reach += c * d.w;
    d.f.forEach((f, i) => (tot[i] += c * d.w * f));
  }
  assert.ok(Math.abs(n.reach - reach) < 0.005 * 1326, `${n.reach} vs ${reach}`);
  const at = { C: 0, R: 1, A: 2, F: 3 } as Record<string, number>;
  assert.deepEqual(n.actions.map((a) => a.kind), ['C', 'R', 'A', 'F']);
  n.actions.forEach((a) => assert.ok(Math.abs(a.share - (100 * tot[at[a.kind]]) / reach) < 0.5, `${a.kind}: ${a.share} vs ${(100 * tot[at[a.kind]]) / reach}`));
  // Without fold, with the whole range (everything but fold is what the tab copies as "all").
  const range = formatRange(actionWeights(spot, [0, 1, 2, 3]), 'weighted');
  const m = buildManualNode(T({ pass: copy(0), raise: copy(1), allin: copy(2), range }), { passKind: 'C', allReach: false });
  assert.equal(m.ok, true, m.errors.join('\n'));
  m.actions.forEach((a) => assert.ok(Math.abs(a.share - (100 * tot[at[a.kind]]) / reach) < 0.5, `${a.kind}: ${a.share}`));
});
