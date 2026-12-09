import type { GtoGroup, GtoStyle } from '../api/client';

/**
 * Deviation from the GTO template: blue nit / passive, gold ~GTO, red aggro, green super aggro.
 * `color` is a design-system token so every theme gets its own shade; `badge` is the
 * matching `pd-badge` variant.
 */
export const GTO_STYLE: Record<GtoStyle, { color: string; badge: string; ru: string; en: string; hint: string; hint_en: string }> = {
  nit: { color: 'var(--info)', badge: 'blue', ru: 'Нит', en: 'Nit', hint: 'Рейзит реже и/или фолдит чаще, чем GTO', hint_en: 'Raises less and/or folds more than GTO' },
  passive: {
    color: 'var(--info)',
    badge: 'blue',
    ru: 'Пассив',
    en: 'Passive',
    hint: 'Рейзит реже GTO, но и фолдит реже: коллирует вместо рейза',
    hint_en: 'Raises less than GTO but also folds less: calls instead of raising',
  },
  gto: { color: 'var(--accent)', badge: 'gold', ru: 'GTO', en: 'GTO', hint: 'Частоты близки к шаблону', hint_en: 'Frequencies close to the template' },
  aggro: { color: 'var(--bad)', badge: 'red', ru: 'Агро', en: 'Aggro', hint: 'Рейзит чаще GTO', hint_en: 'Raises more than GTO' },
  super_aggro: { color: 'var(--good)', badge: 'green', ru: 'Супер-агро', en: 'Super aggro', hint: 'Рейзит намного чаще GTO', hint_en: 'Raises much more than GTO' },
  low: { color: 'var(--faint)', badge: '', ru: 'Мало рук', en: 'Few hands', hint: 'Меньше 15 решений — цвет не ставим', hint_en: 'Fewer than 15 decisions: no colour' },
};

export const GTO_GROUP_RU: Record<GtoGroup, string> = {
  open: 'Опен',
  vs_open: 'Против опена',
  vs_3bet: 'Против 3-бета',
  other: 'Прочее',
};

export const GTO_GROUP_EN: Record<GtoGroup, string> = {
  open: 'Open',
  vs_open: 'Vs open',
  vs_3bet: 'Vs 3-bet',
  other: 'Other',
};

export const GTO_GROUP_SHORT: Record<GtoGroup, string> = {
  open: 'RFI',
  vs_open: '3B',
  vs_3bet: 'vs3B',
  other: '',
};

/** Matrix cell (row, col) -> hand class, ranks from the ace down; suited above the diagonal. */
export const RANKS_DESC = 'AKQJT98765432';
export function gtoHandAt(row: number, col: number): string {
  const a = RANKS_DESC[row];
  const b = RANKS_DESC[col];
  if (row === col) return a + b;
  return row < col ? `${a}${b}s` : `${b}${a}o`;
}

/** Two sample cards of a hand class for card tiles: `AKs` -> As Ks, `AKo` -> As Kh, `QQ` -> Qs Qh. */
export function gtoHandCards(hand: string): string[] {
  const a = hand[0];
  const b = hand[1];
  if (hand.length === 2) return [`${a}s`, `${b}h`];
  return hand[2] === 's' ? [`${a}s`, `${b}s`] : [`${a}s`, `${b}h`];
}

/** Actions outside the template (limps, flats where the pack only raises). */
export const GTO_OTHER_COLOR = 'var(--a-check)';

/** Colour of a template action: fold / call / raise, all-in sized raises in the all-in colour. */
export function gtoActionColor(kind: string, size?: number | null): string {
  if (kind === 'F') return 'var(--a-fold)';
  if (kind === 'C') return 'var(--a-call)';
  if (kind === 'X') return 'var(--a-check)';
  return size != null && size >= 60 ? 'var(--a-allin)' : 'var(--a-raise)';
}
