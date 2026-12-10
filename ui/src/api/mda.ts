/**
 * MDA ranges of FreeBetRange (`/api/mda/*`, server: `crates/pd-server/src/mda_ranges.rs`).
 * Kept apart from `client.ts`, which follows upstream.
 */
import { ApiError } from './client';
import { getActiveUiLang } from '../i18n';

/** `F` fold, `C` call / limp, `R` raise, `A` all-in, `X` check. */
export type MdaKind = 'F' | 'C' | 'R' | 'A' | 'X';

export interface MdaStep {
  pos: string;
  act: MdaKind;
  bb?: number;
  hero?: boolean;
}

export interface MdaAction {
  /** The site's label: `Call`, `Raise 10`, `All-in`, `Fold`. */
  label: string;
  kind: MdaKind;
  size?: number;
  /** Combos of 1326 taking the action. */
  combos: number;
  /** `combos` in % of 1326 (as on the site). */
  pct: number;
  /** `combos` in % of the combos reaching the spot. */
  share: number;
}

export interface MdaCounts {
  check: number;
  call: number;
  raise: number;
  allin: number;
  fold: number;
  overall: number;
}

export interface MdaHand {
  /** Share of the hand class reaching the spot, 0..1. */
  w: number;
  /** Frequency of each action of the spot (fold last), 0..1. */
  f: number[];
  /** Raw sample: check, call, raise, all-in, fold, overall. */
  n?: [number, number, number, number, number, number];
}

export interface MdaSpotHead {
  path: string;
  name: string;
  level: number;
  hero: string;
  /** Hero and line by action type, as a GTO template node key. */
  key: string;
  /** `key` with all-ins as `A`. */
  mkey: string;
  line: MdaStep[];
  actions: MdaAction[];
  reach: number;
  /** Hands in the sample of the spot. */
  sample: number;
}

export interface MdaSpot extends Omit<MdaSpotHead, 'sample'> {
  line_key: string;
  tree_sizes?: number[];
  sample: MdaCounts;
  showdowns?: MdaCounts;
  hands: Record<string, MdaHand>;
}

export interface MdaIssue {
  path: string;
  reason: string;
}

export interface MdaSetMeta {
  id: string;
  name: string;
  player_type: string;
  limit: string;
  table_size: string;
  ante: string;
  rooms: string;
  list_name: string;
  saved_at: string;
  imported_at: number;
  source_file: string;
  spots: number;
  unrecognized: number;
}

export interface MdaSetsResponse {
  sets: MdaSetMeta[];
  imported?: { id: string; name: string; spots: number; replaced: boolean; issues: MdaIssue[] };
}

export interface MdaTree {
  meta: MdaSetMeta;
  spots: MdaSpotHead[];
  issues: MdaIssue[];
}

export interface MdaMatch {
  path: string;
  exact: boolean;
}

function authHeaders(): Record<string, string> {
  const tok = (window as unknown as { __H2N5_API_TOKEN__?: unknown }).__H2N5_API_TOKEN__;
  return typeof tok === 'string' && tok.length > 0 ? { 'X-H2N5-Token': tok } : {};
}

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { ...authHeaders(), ...(init?.body ? { 'Content-Type': 'application/json' } : {}) },
  });
  if (!res.ok) {
    let code = 'HTTP_ERROR';
    let message = getActiveUiLang() === 'en' ? `Server error (${res.status})` : `Ошибка сервера (${res.status})`;
    try {
      const p = (await res.json()) as { error?: { code?: string; message?: string } };
      if (p?.error?.code) code = p.error.code;
      if (p?.error?.message) message = p.error.message;
    } catch {
      /* keep the generic message */
    }
    throw new ApiError(res.status, code, message);
  }
  return (await res.json()) as T;
}

export const mdaApi = {
  sets: () => req<MdaSetsResponse>('/api/mda/sets'),
  importSet: (fileName: string, dataB64: string) =>
    req<MdaSetsResponse>('/api/mda/sets', { method: 'POST', body: JSON.stringify({ file_name: fileName, data_b64: dataB64 }) }),
  deleteSet: (id: string) => req<MdaSetsResponse>(`/api/mda/sets/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  tree: (id: string) => req<MdaTree>(`/api/mda/sets/${encodeURIComponent(id)}/tree`),
  spot: (id: string, path: string) =>
    req<MdaSpot>(`/api/mda/sets/${encodeURIComponent(id)}/spot?path=${encodeURIComponent(path)}`),
  match: (from: string, to: string, path: string) =>
    req<MdaMatch | null>(
      `/api/mda/match?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&path=${encodeURIComponent(path)}`
    ),
};
