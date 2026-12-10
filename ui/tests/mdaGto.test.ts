// The field against GTO hand by hand: what the MDA tab paints in "where the field leaves GTO".
// Run: node --test ui/tests/mdaGto.test.ts   (Node 23.6+ strips the types itself)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DIFF_FULL_PP,
  DIFF_MIN_REACH,
  DIFF_NOTABLE_PP,
  handDiff,
  kindGroup,
  measureFreq,
  num1,
  ppText,
  ppText1,
  spotDiffs,
} from '../src/utils/mdaGto.ts';

// Field (MDA order, fold last): Call, Raise, All-in, Fold. GTO: Call, Raise 21.5, Fold.
const FK = ['C', 'R', 'A', 'F'];
const GK = ['C', 'R', 'F'];

test('measures: continue is everything but fold, raise takes all-ins in', () => {
  const h = { w: 1, f: [0.25, 0.25, 0.25, 0.25] };
  assert.equal(measureFreq(h, FK, 'continue'), 0.75);
  assert.equal(measureFreq(h, FK, 'raise'), 0.5);
  assert.equal(measureFreq({ w: 0, f: [1, 0, 0, 0] }, FK, 'continue'), null);
  assert.equal(measureFreq(undefined, FK, 'raise'), null);
  // Site frequencies can add up to 101%: capped.
  assert.equal(measureFreq({ w: 1, f: [0.51, 0.5, 0, 0] }, FK, 'continue'), 1);
});

test('a notable difference is painted, the sign says who does it more often', () => {
  // Field continues 90%, GTO 30%: +60 p.p., full strength.
  const more = handDiff({ w: 1, f: [0.9, 0, 0, 0.1] }, FK, { w: 1, f: [0.3, 0, 0.7] }, GK, 'continue');
  assert.equal(Math.round(more.diff!), 60);
  assert.equal(more.level, 1);
  // Field raises 0%, GTO 100%.
  const less = handDiff({ w: 1, f: [1, 0, 0, 0] }, FK, { w: 1, f: [0, 1, 0] }, GK, 'raise');
  assert.equal(less.diff, -100);
  assert.equal(less.level, -1);
  // Just at the threshold: painted pale; below it: not painted.
  const at = handDiff({ w: 1, f: [DIFF_NOTABLE_PP / 100, 0, 0, 1 - DIFF_NOTABLE_PP / 100] }, FK, { w: 1, f: [0, 0, 1] }, GK, 'continue');
  assert.ok(Math.abs(at.level - 0.35) < 1e-9, String(at.level));
  const below = handDiff({ w: 1, f: [0.15, 0, 0, 0.85] }, FK, { w: 1, f: [0, 0, 1] }, GK, 'continue');
  assert.equal(Math.round(below.diff!), 15);
  assert.equal(below.level, 0);
  assert.ok(DIFF_FULL_PP > DIFF_NOTABLE_PP);
});

test('a hand that hardly reaches the spot on one side does not shout', () => {
  // GTO plays it 100%, the field never, but only 5% of it reaches the spot in the field: not compared.
  const rare = handDiff({ w: DIFF_MIN_REACH / 2, f: [0, 0, 0, 1] }, FK, { w: 1, f: [1, 0, 0] }, GK, 'continue');
  assert.equal(rare.diff, null);
  assert.equal(rare.level, 0);
  assert.equal(rare.field, 0);
  assert.equal(rare.gto, 100);
  // A quarter of it reaches the spot: half strength.
  const pale = handDiff({ w: 0.25, f: [0, 0, 0, 1] }, FK, { w: 1, f: [1, 0, 0] }, GK, 'continue');
  assert.equal(pale.diff, -100);
  assert.equal(pale.level, -0.5);
  // Not in one of the ranges at all.
  const gone = handDiff(undefined, FK, { w: 1, f: [1, 0, 0] }, GK, 'continue');
  assert.equal(gone.field, null);
  assert.equal(gone.diff, null);
});

test('spot diffs cover the hands of both sides', () => {
  const d = spotDiffs(
    { AA: { w: 1, f: [0, 0, 1, 0] }, '72o': { w: 1, f: [0, 0, 0, 1] } },
    FK,
    { AA: { w: 1, f: [0, 1, 0] }, KK: { w: 1, f: [0.5, 0.5, 0] } },
    GK,
    'raise'
  );
  assert.deepEqual(Object.keys(d).sort(), ['72o', 'AA', 'KK']);
  assert.equal(d.AA.diff, 0);
  assert.equal(d.KK.field, null);
  assert.equal(d['72o'].gto, null);
});

test('texts and groups', () => {
  assert.equal(ppText(34.6), '+35');
  assert.equal(ppText(-12.2), '−12');
  assert.equal(ppText(0.3), '0');
  assert.deepEqual(['F', 'X', 'C', 'R', 'A'].map(kindGroup), ['F', 'C', 'C', 'R', 'R']);
});

test('summary numbers follow the interface language: comma in Russian, dot in English', () => {
  assert.equal(num1(17.54, 'ru'), '17,5');
  assert.equal(num1(17.54, 'en'), '17.5');
  assert.equal(num1(18, 'ru'), '18,0');
  assert.equal(num1(18, 'ru', true), '18');
  assert.equal(num1(17.46, 'ru', true), '17,5');
  assert.equal(num1(1234.5, 'ru'), '1234,5');
  assert.equal(ppText1(-17.46, 'ru'), '−17,5');
  assert.equal(ppText1(3, 'en'), '+3.0');
});
