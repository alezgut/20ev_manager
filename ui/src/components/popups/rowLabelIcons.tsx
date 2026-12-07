import React from 'react';

/**
 * Monochrome icons for the row labels of a popup's first column (SD, PF, F, T, R, BB vs STL).
 * Drawn with currentColor, so they take the cell's text color.
 */

type IconProps = { size?: number };

const Svg: React.FC<IconProps & { children: React.ReactNode }> = ({ size = 16, children }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth={1.8}
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden
  >
    {children}
  </svg>
);

/** n face-down cards fanned left to right: 2 = preflop, 3 = flop, 4 = turn, 5 = river. */
const Cards: React.FC<IconProps & { n: number }> = ({ n, size }) => {
  const w = 7;
  const h = 11;
  const step = n <= 2 ? 6 : n === 3 ? 5 : n === 4 ? 4 : 3.2;
  const total = w + step * (n - 1);
  const x0 = (24 - total) / 2;
  const y = (24 - h) / 2;
  return (
    <Svg size={size}>
      {Array.from({ length: n - 1 }, (_, i) => {
        // Back cards: only the strip left of the next card is visible.
        const x = x0 + i * step;
        return <path key={i} d={`M${x + step} ${y}H${x}V${y + h}H${x + step}`} />;
      })}
      <rect
        x={x0 + (n - 1) * step}
        y={y}
        width={w}
        height={h}
        rx={1.3}
        fill="currentColor"
        fillOpacity={0.22}
      />
    </Svg>
  );
};

/** Showdown: an open eye — cards are turned face up. */
const Showdown: React.FC<IconProps> = ({ size }) => (
  <Svg size={size}>
    <path d="M2.5 12s3.5-6.5 9.5-6.5S21.5 12 21.5 12s-3.5 6.5-9.5 6.5S2.5 12 2.5 12Z" />
    <circle cx="12" cy="12" r="2.8" fill="currentColor" fillOpacity={0.25} />
  </Svg>
);

/** Big blind defending against a steal: a shield. */
const BlindDefense: React.FC<IconProps> = ({ size }) => (
  <Svg size={size}>
    <path d="M12 3 4.5 6v5.5c0 4.6 3.2 8.3 7.5 9.5 4.3-1.2 7.5-4.9 7.5-9.5V6L12 3Z" />
    <path d="M12 3v18" strokeOpacity={0.5} />
  </Svg>
);

const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ').replace(/ё/g, 'е');

const ICONS: Array<[string[], (size?: number) => React.ReactNode]> = [
  [['sd', 'showdown', 'шоудаун'], (s) => <Showdown size={s} />],
  [['pf', 'pre', 'preflop', 'префлоп'], (s) => <Cards n={2} size={s} />],
  [['f', 'flop', 'флоп'], (s) => <Cards n={3} size={s} />],
  [['t', 'turn', 'терн'], (s) => <Cards n={4} size={s} />],
  [['r', 'river', 'ривер'], (s) => <Cards n={5} size={s} />],
  [
    ['bb vs stl', 'bb vs steal', 'bb vs st', 'bb def', 'bb defense', 'bb защита'],
    (s) => <BlindDefense size={s} />,
  ],
];

const LOOKUP = new Map<string, (size?: number) => React.ReactNode>();
for (const [keys, render] of ICONS) for (const k of keys) LOOKUP.set(k, render);

/** Whether the text is one of the row labels that has an icon. */
export function isIconRowLabel(label: string): boolean {
  return LOOKUP.has(norm(label));
}

/** Icon for a first-column row label, or null when the label is not a known one. */
export function rowLabelIcon(label: string, size = 16): React.ReactNode | null {
  const render = LOOKUP.get(norm(label));
  return render ? render(size) : null;
}

/** Full name for the tooltip of an icon-replaced label. */
export function rowLabelTitle(label: string, lang: 'ru' | 'en'): string {
  const k = norm(label);
  const names: Record<string, [string, string]> = {
    sd: ['Шоудаун', 'Showdown'],
    pf: ['Префлоп', 'Preflop'],
    f: ['Флоп', 'Flop'],
    t: ['Тёрн', 'Turn'],
    r: ['Ривер', 'River'],
  };
  const hit = names[k];
  if (hit) return `${hit[lang === 'en' ? 1 : 0]} (${label.trim()})`;
  if (k.startsWith('bb ')) return lang === 'en' ? `BB vs steal (${label.trim()})` : `BB против стила (${label.trim()})`;
  return label.trim();
}
