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

/** A hand of a GTO node, in the order of `MdaGtoSide.actions` (fold last). */
export interface MdaGtoHand {
  w: number;
  f: number[];
  /** EV of each action, bb (fold 0); missing for a node entered by hand. */
  ev?: number[];
}

/** A solver template node in the shape of an MDA spot (a raise to the stack is `All-in`). */
export interface MdaGtoSide {
  /** The pack's folder and node name. */
  path: string;
  hero: string;
  key: string;
  /** The pack's line with sizes. */
  line_key: string;
  line: MdaStep[];
  actions: MdaAction[];
  reach: number;
  hands: Record<string, MdaGtoHand>;
  /** A node entered by hand, shown instead of the template's. */
  manual?: MdaManualMeta;
}

/** Why a spot has no node: `no_node` (no such line), `allin` (a step is an all-in on one side and a
 *  raise on the other), `taken` (the node is `other_path`'s, with nearer sizes). */
export interface MdaGtoMiss {
  code: 'no_node' | 'allin' | 'taken';
  pos?: string;
  field_bb?: number;
  gto_bb?: number;
  field_allin?: boolean;
  other_path?: string;
}

export interface MdaGtoDiffRow {
  /** `F` fold, `C` call (check too), `R` raise (all-in too). */
  kind: 'F' | 'C' | 'R';
  /** % of the combos reaching the spot. */
  field: number;
  gto: number;
  /** `field - gto`, p.p. */
  diff: number;
}

export interface MdaGtoDiff {
  field_reach: number;
  gto_reach: number;
  rows: MdaGtoDiffRow[];
}

export interface MdaGtoAnswer {
  template_id: string;
  template_name: string;
  path: string;
  gto?: MdaGtoSide;
  diff?: MdaGtoDiff;
  /** Why the template has no node (also when a manual node is shown instead). */
  miss?: MdaGtoMiss;
  /** The template has a node for the spot (hidden when `gto` is a manual node). */
  template_node: boolean;
}

export interface MdaGtoCoverage {
  template_id: string;
  template_name: string;
  /** Spots of the set that have a GTO node: of the template or entered by hand. */
  paths: string[];
  /** Of `paths`, the spots whose node is entered by hand. */
  manual_paths: string[];
}

/** A GTO node entered by hand (bound to spots by `mkey` and the sizes of its line). */
export interface MdaManualMeta {
  id: string;
  mkey: string;
  line_key: string;
  hero: string;
  /** Where it was entered: the set's name and id, the spot's path. */
  origin_set: string;
  origin_set_id: string;
  origin_path: string;
  /** Where the ranges come from. */
  note: string;
  created_at: number;
  updated_at: number;
}

/** The texts a manual node was made from (`pass` is Call or Check). */
export interface MdaManualTexts {
  fold: string;
  pass: string;
  raise: string;
  allin: string;
  range: string;
}

export interface MdaManualAction {
  kind: MdaKind;
  size?: number;
}

export interface MdaManualNode extends MdaManualMeta {
  key: string;
  line: MdaStep[];
  /** Fold last. */
  actions: MdaManualAction[];
  /** Hand -> absolute weight of each action. */
  hands: Record<string, number[]>;
  texts: MdaManualTexts;
  all_reach: boolean;
}

export interface MdaManualBroken {
  id: string;
  message: string;
  origin_path?: string;
  origin_set?: string;
}

export interface MdaManualList {
  nodes: MdaManualMeta[];
  broken: MdaManualBroken[];
}

export interface MdaManualSave {
  id?: string;
  set: string;
  path: string;
  note: string;
  actions: MdaManualAction[];
  hands: Record<string, number[]>;
  texts: MdaManualTexts;
  all_reach: boolean;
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
  gtoCoverage: (set: string, template: string) =>
    req<MdaGtoCoverage>(`/api/mda/gto/coverage?set=${encodeURIComponent(set)}&template=${encodeURIComponent(template)}`),
  gtoSpot: (set: string, template: string, path: string) =>
    req<MdaGtoAnswer>(
      `/api/mda/gto/spot?set=${encodeURIComponent(set)}&template=${encodeURIComponent(template)}&path=${encodeURIComponent(path)}`
    ),
  manualList: () => req<MdaManualList>('/api/mda/manual'),
  manualGet: (id: string) => req<MdaManualNode>(`/api/mda/manual/${encodeURIComponent(id)}`),
  manualSave: (body: MdaManualSave) => req<MdaManualMeta>('/api/mda/manual', { method: 'POST', body: JSON.stringify(body) }),
  manualDelete: (id: string) => req<MdaManualList>(`/api/mda/manual/${encodeURIComponent(id)}`, { method: 'DELETE' }),
};
