import type { GtoGroup, GtoStyle } from '../api/client';

/** Deviation from the GTO template: blue nit, yellow ~GTO, red aggro, green super aggro. */
export const GTO_STYLE: Record<GtoStyle, { color: string; ru: string; hint: string }> = {
  nit: { color: '#4a8fe0', ru: 'Нит', hint: 'Рейзит реже и/или фолдит чаще, чем GTO' },
  passive: { color: '#4a8fe0', ru: 'Пассив', hint: 'Рейзит реже GTO, но и фолдит реже: коллирует вместо рейза' },
  gto: { color: '#e0b432', ru: 'GTO', hint: 'Частоты близки к шаблону' },
  aggro: { color: '#e05555', ru: 'Агро', hint: 'Рейзит чаще GTO' },
  super_aggro: { color: '#38b060', ru: 'Супер-агро', hint: 'Рейзит намного чаще GTO' },
  low: { color: '#7d8590', ru: 'Мало рук', hint: 'Меньше 15 решений — цвет не ставим' },
};

export const GTO_GROUP_RU: Record<GtoGroup, string> = {
  open: 'Опен',
  vs_open: 'Против опена',
  vs_3bet: 'Против 3-бета',
  other: 'Прочее',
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

/** Colour of a template action by its kind (fold / call / raise). */
export function gtoActionColor(kind: string, idx: number, nRaises: number): string {
  if (kind === 'F') return '#5b6b86';
  if (kind === 'C') return '#4caf6a';
  // Bigger raises darker red when a node has several.
  return nRaises > 1 && idx > 1 ? '#a8323a' : '#e05555';
}
