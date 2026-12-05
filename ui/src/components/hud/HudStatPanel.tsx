import { Fish, Flame, Mountain, Rat, Shield, Turtle, Zap, type LucideIcon } from 'lucide-react';
import type { HudArchetype, HudSeatStats } from '../../api/client';

/**
 * Contents of one HUD panel (Winamax-like capsule): "VPIP / PFR / 3B  hands", plus a second line
 * "WTSD / WWSF / W$SD  bb/100" when expanded. Shared by the live table overlay and the replayer,
 * so the look can be tuned on stored hands.
 */

/**
 * Colour bands per stat (blue = low, green = normal, yellow = high, red = very high). A starting
 * point for 6-max NL, not taken from any specific HUD.
 */
const BANDS: Record<string, [number, number, number]> = {
  vpip: [16, 26, 36],
  pfr: [12, 20, 28],
  three_bet: [4, 8, 12],
  wtsd: [22, 28, 34],
  wwsf: [40, 46, 52],
  wsd: [45, 51, 57],
};

export function hudTone(stat: string, v: number | null | undefined): string {
  const b = BANDS[stat];
  if (!b || v === null || v === undefined || !Number.isFinite(v)) return 't-na';
  if (v < b[0]) return 't-low';
  if (v < b[1]) return 't-mid';
  if (v < b[2]) return 't-high';
  return 't-max';
}

function bbTone(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return 't-na';
  return v >= 0 ? 't-pos' : 't-neg';
}

/** Opponent archetypes (agreed rules live on the server): icon and names. */
export const ARCHETYPES: Record<HudArchetype, { icon: LucideIcon; ru: string; en: string }> = {
  maniac: { icon: Flame, ru: 'Маньяк', en: 'Maniac' },
  station: { icon: Fish, ru: 'Колл-станция', en: 'Calling station' },
  loose_passive: { icon: Turtle, ru: 'Лузово-пассивный', en: 'Loose passive' },
  lag: { icon: Zap, ru: 'LAG', en: 'LAG' },
  tag: { icon: Shield, ru: 'TAG / рег', en: 'TAG / reg' },
  nit: { icon: Mountain, ru: 'Нит', en: 'Nit' },
  tight_passive: { icon: Rat, ru: 'Тайт-пассивный', en: 'Tight passive' },
};

/** `"
Маньяк / Maniac"` for panel tooltips, or `""` without an archetype. */
export function archetypeTitle(stats: HudSeatStats | null | undefined): string {
  const a = stats?.archetype ? ARCHETYPES[stats.archetype] : undefined;
  return a ? `
${a.ru} / ${a.en}` : '';
}

export function fmtHudPct(v: number | null | undefined): string {
  return v === null || v === undefined || !Number.isFinite(v) ? '--' : String(Math.round(v));
}

export function fmtHudHands(n: number): string {
  if (n >= 100_000) return `${Math.round(n / 1000)}K`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}K`;
  return String(n);
}

export function HudStatPanelBody({
  stats,
  expanded,
}: {
  stats: HudSeatStats | null | undefined;
  expanded: boolean;
}) {
  if (!stats) {
    return (
      <span className="hud-row">
        <span className="t-na">-</span>
        <span className="hud-sep">/</span>
        <span className="t-na">-</span>
        <span className="hud-sep">/</span>
        <span className="t-na">-</span>
        <span className="hud-n">0</span>
      </span>
    );
  }
  const st = stats;
  const arch = st.archetype ? ARCHETYPES[st.archetype] : undefined;
  const ArchIcon = arch?.icon;
  return (
    <>
      <span className="hud-row">
        {ArchIcon ? <ArchIcon className="hud-arch" aria-label={arch?.en} strokeWidth={2.4} /> : null}
        <span className={hudTone('vpip', st.vpip)}>{fmtHudPct(st.vpip)}</span>
        <span className="hud-sep">/</span>
        <span className={hudTone('pfr', st.pfr)}>{fmtHudPct(st.pfr)}</span>
        <span className="hud-sep">/</span>
        <span className={hudTone('three_bet', st.three_bet)}>{fmtHudPct(st.three_bet)}</span>
        <span className="hud-n">{fmtHudHands(st.hands)}</span>
      </span>
      {expanded && (
        // data-hud-*: on the live overlay the hover line is its own clip rectangle (see HudOverlay).
        <span className="hud-row hud-row2" data-hud-hit="" data-hud-more="">
          <span className={hudTone('wtsd', st.wtsd)}>{fmtHudPct(st.wtsd)}</span>
          <span className="hud-sep">/</span>
          <span className={hudTone('wwsf', st.wwsf)}>{fmtHudPct(st.wwsf)}</span>
          <span className="hud-sep">/</span>
          <span className={hudTone('wsd', st.wsd)}>{fmtHudPct(st.wsd)}</span>
          <span className={`hud-n ${bbTone(st.bb_per_100)}`}>
            {st.bb_per_100 === null || !Number.isFinite(st.bb_per_100)
              ? '--'
              : `${st.bb_per_100.toFixed(1)}bb`}
          </span>
        </span>
      )}
    </>
  );
}
