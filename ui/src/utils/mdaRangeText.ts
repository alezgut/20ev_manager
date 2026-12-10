/**
 * Range text pasted by hand (GTO+ / PioSolver / GTO Wizard family) -> weights of hand classes, and
 * a manual GTO node of an MDA spot built from one such text per action.
 *
 * Pure (no imports): `ui/tests/mdaRangeText.test.ts` runs it under plain Node.
 *
 * Understood:
 * - hand classes `AA`, `AKs`, `AKo`, `AK` (both), any case, ranks in any order (`KAs`);
 * - single combos `AhKh` (summed into their class: the class weight is the mean over all of its
 *   combos, combos not listed count as 0);
 * - ranges `TT+`, `A2s+`, `ATo+`, `AT+`, `KTs-K7s`, `99-66`;
 * - weights `AKs:0.75`, `AKs: 0.75`, `AKs:.75`, `AKs:75%`, and GTO+ blocks `[75]AKs,AQs[/75]`
 *   (percent);
 * - separators: comma, semicolon, spaces, new lines.
 *
 * A comma inside a weight (`AKs:0,75`) is read as a decimal comma only when the text never uses
 * commas between hands; otherwise it cannot be told from `AKs:0` + hand `75`, and the fragment is
 * reported as not understood. Nothing is dropped silently: every fragment not understood goes to
 * `unparsed` with the fragment itself, every weight outside 0..1 to `errors` with the hand.
 */

export type Lang = 'ru' | 'en';

const RANKS = 'AKQJT98765432';

function t(lang: Lang, ru: string, en: string): string {
  return lang === 'en' ? en : ru;
}

/** Matrix cell (row, col) -> hand class, ranks from the ace down; suited above the diagonal. */
function handAt(row: number, col: number): string {
  const a = RANKS[row];
  const b = RANKS[col];
  if (row === col) return a + b;
  return row < col ? `${a}${b}s` : `${b}${a}o`;
}

/** The 169 hand classes in matrix order. */
export const ALL_HANDS: string[] = (() => {
  const out: string[] = [];
  for (let r = 0; r < 13; r++) for (let c = 0; c < 13; c++) out.push(handAt(r, c));
  return out;
})();

export function classCombos(hand: string): number {
  return hand.length === 2 ? 6 : hand[2] === 's' ? 4 : 12;
}

/** `AK` + `s` -> `AKs` with the higher rank first; `null` for a pair with a suffix. */
function classOf(r1: number, r2: number, suf: '' | 's' | 'o'): string | null {
  if (r1 === r2) return suf ? null : RANKS[r1] + RANKS[r1];
  const [hi, lo] = r1 < r2 ? [r1, r2] : [r2, r1];
  return RANKS[hi] + RANKS[lo] + suf;
}

/** `AK` -> [AKs, AKo]; `AKs` -> [AKs]. */
function withSuits(hi: number, lo: number, suf: '' | 's' | 'o'): string[] {
  if (hi === lo) return [RANKS[hi] + RANKS[hi]];
  if (suf) return [RANKS[hi] + RANKS[lo] + suf];
  return [RANKS[hi] + RANKS[lo] + 's', RANKS[hi] + RANKS[lo] + 'o'];
}

interface ClassSpec {
  hi: number;
  lo: number;
  suf: '' | 's' | 'o';
}

function rankIdx(c: string): number {
  return RANKS.indexOf(c.toUpperCase());
}

/** `AKs`, `ak`, `KAo`, `TT` -> the class with the higher rank first. */
function readClass(s: string): ClassSpec | null {
  const m = /^([akqjt2-9])([akqjt2-9])([so]?)$/i.exec(s);
  if (!m) return null;
  const a = rankIdx(m[1]);
  const b = rankIdx(m[2]);
  const suf = m[3].toLowerCase() as '' | 's' | 'o';
  if (a === b && suf) return null;
  return { hi: Math.min(a, b), lo: Math.max(a, b), suf };
}

export interface RangeIssue {
  /** The fragment as it stands in the text. */
  text: string;
  reason: string;
  /** The hand (or range) the issue is about, when it is known. */
  hand?: string;
}

export interface ParsedRangeText {
  /** Hand class -> weight 0..1 (zero weights kept: the hand was named). */
  weights: Record<string, number>;
  /** Fragments that were not understood. */
  unparsed: RangeIssue[];
  /** Understood, but wrong: a weight outside 0..1, a hand given twice with other weights. */
  errors: RangeIssue[];
  /** Commas inside weights were read as decimal commas. */
  decimalComma: boolean;
  /** The text has nothing but separators. */
  empty: boolean;
}

/** Expands a hand part (no weight): class, `+` range, `a-b` range. `null`: not a hand part. */
function expand(part: string, lang: Lang): { hands: string[] } | { error: string } | null {
  const plus = /^(.+)\+$/.exec(part);
  if (plus) {
    const c = readClass(plus[1]);
    if (!c) return null;
    if (c.hi === c.lo) {
      const out: string[] = [];
      for (let r = c.hi; r >= 0; r--) out.push(RANKS[r] + RANKS[r]);
      return { hands: out };
    }
    const out: string[] = [];
    for (let k = c.lo; k > c.hi; k--) out.push(...withSuits(c.hi, k, c.suf));
    return { hands: out };
  }
  const dash = /^([^-]+)-([^-]+)$/.exec(part);
  if (dash) {
    const a = readClass(dash[1]);
    const b = readClass(dash[2]);
    if (!a || !b) return null;
    const pairs = a.hi === a.lo && b.hi === b.lo;
    if (pairs) {
      const out: string[] = [];
      for (let r = Math.max(a.hi, b.hi); r >= Math.min(a.hi, b.hi); r--) out.push(RANKS[r] + RANKS[r]);
      return { hands: out };
    }
    if (a.hi === a.lo || b.hi === b.lo || a.hi !== b.hi || a.suf !== b.suf) {
      return {
        error: t(
          lang,
          'в диапазоне через дефис у обеих рук должны быть одна старшая карта и одна масть (KTs-K7s) или это пары (99-66)',
          'both ends of a dash range need the same top card and suitedness (KTs-K7s), or both are pairs (99-66)'
        ),
      };
    }
    const out: string[] = [];
    for (let k = Math.max(a.lo, b.lo); k >= Math.min(a.lo, b.lo); k--) out.push(...withSuits(a.hi, k, a.suf));
    return { hands: out };
  }
  const c = readClass(part);
  if (!c) return null;
  return { hands: withSuits(c.hi, c.lo, c.suf) };
}

/** `AhKh` -> its class and a key of the combo; an error for a combo that cannot be. */
function readCombo(s: string, lang: Lang): { hand: string; key: string } | { error: string } | null {
  const m = /^([akqjt2-9])([shdc])([akqjt2-9])([shdc])$/i.exec(s);
  if (!m) return null;
  const r1 = rankIdx(m[1]);
  const r2 = rankIdx(m[3]);
  const s1 = m[2].toLowerCase();
  const s2 = m[4].toLowerCase();
  if (r1 === r2 && s1 === s2) return { error: t(lang, 'такого комбо нет: одна и та же карта дважды', 'no such combo: the same card twice') };
  const hand = classOf(r1, r2, r1 === r2 ? '' : s1 === s2 ? 's' : 'o')!;
  const c1 = RANKS[r1] + s1;
  const c2 = RANKS[r2] + s2;
  return { hand, key: [c1, c2].sort().join('') };
}

/** Weight text -> 0..1 (may be out of range: checked by the caller); `null`: not a number. */
function readWeight(s: string, percent: boolean): number | null {
  const m = /^(\d+(?:\.\d*)?|\.\d+)(%?)$/.exec(s);
  if (!m) return null;
  const v = Number(m[1]);
  if (!Number.isFinite(v)) return null;
  return m[2] || percent ? v / 100 : v;
}

function fmtW(v: number): string {
  return String(Math.round(v * 10000) / 10000);
}

/** A comma inside a weight that cannot be told from a separator is replaced by this mark. */
const AMBIG = '\u0001';

/**
 * Parses a range text. See the module comment for what is understood.
 */
export function parseRangeText(text: string, lang: Lang = 'ru'): ParsedRangeText {
  const out: ParsedRangeText = { weights: {}, unparsed: [], errors: [], decimalComma: false, empty: true };
  let s = text
    .replace(/[   \t]/g, ' ')
    .replace(/[‒–—−]/g, '-')
    // Spaces around `:` and before `%` belong to the weight; around `-` to the range.
    .replace(/\s*:\s*/g, ':')
    .replace(/\s+%/g, '%')
    .replace(/(\w)\s*-\s*(\w)/g, '$1-$2');
  // Commas between the digits of a weight: `AKs:0,75`.
  // Only where a decimal reading is a possible weight: `AA:1,22` is AA and 22 (1.22 cannot be).
  const cand = /:(\d+),(\d+)(%?)(?=$|[\s;,\]\[])/g;
  const marks: number[] = [];
  for (let m = cand.exec(s); m; m = cand.exec(s)) {
    if (Number(`${m[1]}.${m[2]}`) <= (m[3] ? 100 : 1)) marks.push(m.index + 1 + m[1].length);
  }
  if (marks.length) {
    const masked = marks.reduceRight((acc, i) => acc.slice(0, i) + AMBIG + acc.slice(i + 1), s);
    if (!masked.includes(',')) {
      out.decimalComma = true;
      s = masked.split(AMBIG).join('.');
    } else {
      s = masked;
    }
  }
  // GTO+ weight blocks: `[75]` ... `[/75]` stand apart as tokens.
  s = s.replace(/\[[^\]]*\]/g, (m) => ` ${m.replace(/\s+/g, '')} `);
  const tokens = s.split(/[\s,;]+/).filter(Boolean);

  /** Where each class was given: the weight and the fragment. */
  const seen = new Map<string, { w: number; text: string }>();
  /** Combos per class: combo key -> weight. */
  const combos = new Map<string, Map<string, { w: number; text: string }>>();
  const block: { w: number; text: string }[] = [];

  const put = (hand: string, w: number, frag: string): boolean => {
    const prev = seen.get(hand);
    if (prev && Math.abs(prev.w - w) > 1e-9) {
      out.errors.push({
        text: frag,
        hand,
        reason: t(
          lang,
          `${hand} задана дважды с разными весами: ${fmtW(prev.w)} («${prev.text}») и ${fmtW(w)}`,
          `${hand} is given twice with different weights: ${fmtW(prev.w)} (“${prev.text}”) and ${fmtW(w)}`
        ),
      });
      return false;
    }
    seen.set(hand, { w, text: frag });
    return true;
  };

  for (const tok of tokens) {
    out.empty = false;
    const frag = tok.split(AMBIG).join(',');
    const open = /^\[(\d+(?:\.\d*)?|\.\d+)%?\]$/.exec(tok);
    if (open) {
      const w = Number(open[1]) / 100;
      if (w > 1 + 1e-9) {
        out.errors.push({ text: frag, reason: t(lang, `вес блока ${open[1]}% больше 100%`, `block weight ${open[1]}% is over 100%`) });
      }
      block.push({ w: Math.min(1, w), text: frag });
      continue;
    }
    if (/^\[\/[^\]]*\]$/.test(tok)) {
      if (!block.pop()) out.unparsed.push({ text: frag, reason: t(lang, 'закрытие блока без открытия', 'a block closed but never opened') });
      continue;
    }
    if (tok.includes(AMBIG)) {
      out.unparsed.push({
        text: frag,
        reason: t(
          lang,
          'запятая внутри веса: в тексте запятые разделяют и руки, не понять — это десятичная запятая или вес и следующая рука. Напишите вес через точку (0.75)',
          'a comma inside a weight: the text also separates hands with commas, so it cannot be told from a weight and the next hand. Write the weight with a dot (0.75)'
        ),
      });
      continue;
    }
    const colon = tok.indexOf(':');
    const handPart = colon >= 0 ? tok.slice(0, colon) : tok;
    const wPart = colon >= 0 ? tok.slice(colon + 1) : null;
    let w = block.length ? block[block.length - 1].w : 1;
    if (wPart != null) {
      const v = readWeight(wPart, false);
      if (v == null) {
        out.unparsed.push({ text: frag, reason: t(lang, `непонятный вес «${wPart}»`, `weight “${wPart}” is not a number`) });
        continue;
      }
      w = v;
    }
    const combo = readCombo(handPart, lang);
    const ex = combo ? null : expand(handPart, lang);
    if (!combo && !ex) {
      out.unparsed.push({ text: frag, reason: t(lang, 'не рука и не диапазон рук', 'not a hand or a range of hands') });
      continue;
    }
    const err = (combo && 'error' in combo ? combo.error : null) ?? (ex && 'error' in ex ? ex.error : null);
    if (err) {
      out.unparsed.push({ text: frag, reason: err });
      continue;
    }
    if (w > 1 + 1e-9) {
      out.errors.push({
        text: frag,
        hand: handPart,
        reason: t(
          lang,
          `${handPart}: вес ${fmtW(w)} больше 1${wPart && !wPart.endsWith('%') ? ' — если это проценты, допишите % (75%)' : ''}`,
          `${handPart}: weight ${fmtW(w)} is over 1${wPart && !wPart.endsWith('%') ? '; if it is a percentage, add % (75%)' : ''}`
        ),
      });
      continue;
    }
    if (combo && 'hand' in combo) {
      if (seen.has(combo.hand) && !combos.has(combo.hand)) {
        out.errors.push({
          text: frag,
          hand: combo.hand,
          reason: t(lang, `${combo.hand} уже задана целиком («${seen.get(combo.hand)!.text}»), а здесь — отдельное комбо`, `${combo.hand} is already given as a class (“${seen.get(combo.hand)!.text}”), and here as a single combo`),
        });
        continue;
      }
      let m = combos.get(combo.hand);
      if (!m) combos.set(combo.hand, (m = new Map()));
      const prev = m.get(combo.key);
      if (prev && Math.abs(prev.w - w) > 1e-9) {
        out.errors.push({
          text: frag,
          hand: combo.hand,
          reason: t(lang, `комбо ${handPart} задано дважды с разными весами`, `combo ${handPart} is given twice with different weights`),
        });
        continue;
      }
      m.set(combo.key, { w, text: frag });
      seen.set(combo.hand, { w: NaN, text: frag });
      continue;
    }
    for (const h of (ex as { hands: string[] }).hands) {
      if (combos.has(h)) {
        out.errors.push({
          text: frag,
          hand: h,
          reason: t(lang, `${h} уже задана отдельными комбо, а здесь — целиком`, `${h} is already given by single combos, and here as a class`),
        });
        continue;
      }
      if (put(h, w, frag)) out.weights[h] = w;
    }
  }
  for (const [hand, m] of combos) {
    let sum = 0;
    for (const v of m.values()) sum += v.w;
    out.weights[hand] = sum / classCombos(hand);
  }
  for (const b of block) {
    out.unparsed.push({ text: b.text, reason: t(lang, 'блок не закрыт', 'the block is never closed') });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// A manual GTO node from one text per action
// ---------------------------------------------------------------------------------------------

/** Fields of the form. `pass` is Call (or Check where the spot has no call). */
export type ManualField = 'fold' | 'pass' | 'raise' | 'allin' | 'range';

/** `F` fold, `C` call, `X` check, `R` raise, `A` all-in. */
export type ManualKind = 'F' | 'C' | 'X' | 'R' | 'A';

export interface ManualTexts {
  fold: string;
  pass: string;
  raise: string;
  allin: string;
  range: string;
}

export interface BuildOptions {
  /** `C` or `X`: what the `pass` field is. */
  passKind: 'C' | 'X';
  /** Every hand reaches the spot fully (the hero's first decision): the range is all hands. */
  allReach: boolean;
  lang?: Lang;
}

/** Rounding of weights to two decimals: per weight summed, the sum can be off by this much. */
export const ROUND_TOL = 0.005;

export interface BuiltAction {
  kind: ManualKind;
  field: ManualField;
  /** Combos (of 1326) taking the action, share of the spot, %. */
  combos: number;
  share: number;
}

export interface BuiltNode {
  /** Actions present, in the MDA order (check/call, raise, all-in), fold last. */
  actions: BuiltAction[];
  /** Hand -> absolute weight of each action (same order): the share of the hand that reaches the
   *  spot and takes it. Hands that do not reach the spot are left out. */
  hands: Record<string, number[]>;
  /** Combos reaching the spot. */
  reach: number;
  /** Each field's parse (fields left empty are missing). */
  parsed: Partial<Record<ManualField, ParsedRangeText>>;
  /** Blocking: what stops saving (with the hand named). */
  errors: string[];
  /** Not blocking, said out loud: weights adjusted for rounding, the range and the actions apart. */
  notes: string[];
  /** Where fold comes from. */
  foldFrom: 'text' | 'range' | 'all' | null;
  ok: boolean;
}

const FIELD_ORDER: ManualField[] = ['pass', 'raise', 'allin'];

function short(list: string[], n = 6): string {
  return list.length > n ? `${list.slice(0, n).join(', ')}… (+${list.length - n})` : list.join(', ');
}

/** Builds the node from the form's texts; see the rules in `BuiltNode` and the tab's form. */
export function buildManualNode(texts: ManualTexts, opts: BuildOptions): BuiltNode {
  const lang = opts.lang ?? 'ru';
  const r2 = (v: number) => Math.round(v * 100) / 100;
  const parsed: Partial<Record<ManualField, ParsedRangeText>> = {};
  for (const f of ['fold', 'pass', 'raise', 'allin', 'range'] as ManualField[]) {
    if (texts[f].trim()) parsed[f] = parseRangeText(texts[f], lang);
  }
  const errors: string[] = [];
  const notes: string[] = [];
  const name: Record<ManualField, string> = {
    fold: 'Fold',
    pass: opts.passKind === 'X' ? 'Check' : 'Call',
    raise: 'Raise',
    allin: 'All-in',
    range: t(lang, 'Весь диапазон', 'Whole range'),
  };
  for (const [f, p] of Object.entries(parsed) as [ManualField, ParsedRangeText][]) {
    if (p.unparsed.length) {
      errors.push(t(lang, `${name[f]}: не разобрано ${p.unparsed.length} — исправьте или уберите`, `${name[f]}: ${p.unparsed.length} not understood; fix or remove`));
    }
    for (const e of p.errors) errors.push(`${name[f]}: ${e.reason}`);
  }
  const played = FIELD_ORDER.filter((f) => parsed[f]);
  const kinds: ManualKind[] = played.map((f) => (f === 'pass' ? opts.passKind : f === 'raise' ? 'R' : 'A'));
  const fields: ManualField[] = [...played, 'fold'];
  kinds.push('F');
  const rangeW: Record<string, number> | null = opts.allReach
    ? Object.fromEntries(ALL_HANDS.map((h) => [h, 1]))
    : parsed.range
      ? parsed.range.weights
      : null;
  const foldFrom: BuiltNode['foldFrom'] = parsed.fold ? 'text' : opts.allReach ? 'all' : parsed.range ? 'range' : null;
  if (!played.length) {
    errors.push(t(lang, 'Задайте хотя бы одно действие, кроме фолда (Call, Raise или All-in).', 'Give at least one action other than fold (Call, Raise or All-in).'));
  }
  if (!foldFrom) {
    errors.push(
      t(
        lang,
        'Нет ни Fold, ни всего диапазона: фолд не из чего посчитать — неизвестно, какая доля руки дошла до спота и сбросила. Вставьте Fold или весь диапазон, дошедший до спота.',
        'Neither Fold nor the whole range is given: fold cannot be worked out, as it is unknown how much of a hand reached the spot and folded. Paste Fold or the whole range reaching the spot.'
      )
    );
  }
  const hands: Record<string, number[]> = {};
  const over: string[] = [];
  const overFixed: string[] = [];
  const neg: string[] = [];
  const negFixed: string[] = [];
  const apart: string[] = [];
  const tolSum = ROUND_TOL * fields.length + 1e-9;
  for (const h of ALL_HANDS) {
    const v = played.map((f) => parsed[f]!.weights[h] ?? 0);
    const rw = rangeW ? (rangeW[h] ?? 0) : null;
    let fold: number;
    if (parsed.fold) {
      fold = parsed.fold.weights[h] ?? 0;
    } else if (rw != null) {
      fold = rw - v.reduce((a, x) => a + x, 0);
      if (fold < 0) {
        if (fold < -(ROUND_TOL * (played.length + 1) + 1e-9)) {
          neg.push(
            t(
              lang,
              `${h} (в диапазоне ${r2(rw)}, в действиях ${r2(rw - fold)})`,
              `${h} (range ${r2(rw)}, actions ${r2(rw - fold)})`
            )
          );
          continue;
        }
        negFixed.push(h);
        fold = 0;
      }
    } else {
      fold = 0;
    }
    const all = [...v, fold];
    let sum = all.reduce((a, x) => a + x, 0);
    if (sum <= 1e-9) continue;
    if (sum > 1 + 1e-9) {
      if (sum > 1 + tolSum) {
        over.push(`${h} (${r2(sum)})`);
        continue;
      }
      overFixed.push(h);
      for (let i = 0; i < all.length; i++) all[i] /= sum;
      sum = 1;
    }
    if (parsed.fold && rw != null && Math.abs(rw - sum) > ROUND_TOL * (fields.length + 1) + 1e-9) apart.push(`${h} (${r2(rw)} / ${r2(sum)})`);
    hands[h] = all;
  }
  if (over.length) {
    errors.push(
      t(
        lang,
        `Сумма весов по руке больше 1 (рука не может дойти до спота больше чем на 100%): ${short(over)}`,
        `The weights of a hand add up to more than 1 (a hand cannot reach the spot more than fully): ${short(over)}`
      )
    );
  }
  if (neg.length) {
    errors.push(
      t(
        lang,
        `Фолд получается отрицательным — в действиях руки больше, чем в диапазоне: ${short(neg)}`,
        `Fold comes out negative, the actions have more of the hand than the range: ${short(neg)}`
      )
    );
  }
  if (overFixed.length) {
    notes.push(
      t(
        lang,
        `${overFixed.length} рук в сумме чуть больше 1 — это округление весов до сотых; приведены к 1 (${short(overFixed)})`,
        `${overFixed.length} hands add up to a little over 1 (weights rounded to 0.01); scaled to 1 (${short(overFixed)})`
      )
    );
  }
  if (negFixed.length) {
    notes.push(
      t(
        lang,
        `${negFixed.length} рук: действия чуть больше диапазона (округление весов) — фолд взят 0 (${short(negFixed)})`,
        `${negFixed.length} hands: the actions are a little over the range (rounding); fold taken as 0 (${short(negFixed)})`
      )
    );
  }
  if (apart.length) {
    notes.push(
      t(
        lang,
        `Весь диапазон расходится с суммой действий у ${apart.length} рук (диапазон / действия): ${short(apart)}. До спота считается сумма действий.`,
        `The whole range differs from the sum of the actions for ${apart.length} hands (range / actions): ${short(apart)}. The sum of the actions is taken as reaching the spot.`
      )
    );
  }
  let reach = 0;
  const tot = new Array(kinds.length).fill(0);
  for (const [h, ws] of Object.entries(hands)) {
    const c = classCombos(h);
    ws.forEach((w, i) => {
      tot[i] += c * w;
      reach += c * w;
    });
  }
  if (!errors.length && reach <= 1e-9) errors.push(t(lang, 'До спота не доходит ни одной руки.', 'No hand reaches the spot.'));
  const actions: BuiltAction[] = kinds.map((k, i) => ({
    kind: k,
    field: fields[i],
    combos: tot[i],
    share: reach > 0 ? (100 * tot[i]) / reach : 0,
  }));
  return { actions, hands, reach, parsed, errors, notes, foldFrom, ok: errors.length === 0 };
}
