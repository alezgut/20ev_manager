/* ============================================================================
 * PokerDesk Typed HTTP API Client (matched 100% to docs/API-CONTRACT.md)
 * ============================================================================ */

import { getActiveUiLang } from '../i18n';
import type {
  SessionHandsResponse,
  SessionsResponse,
  AddStatToPopupRequest,
  AddStatToPopupResponse,
  AliasDto,
  EtalonProfile,
  EtalonSummary,
  AliasImportH2nResponse,
  AliasMemberDto,
  AntiFraudPortraitResponse,
  AntiFraudProfileSummary,
  AntiFraudRunResponse,
  AntiFraudSimilarityResponse,
  AutoImportFolderConfig,
  AutoImportScanNowResponse,
  AutoImportStatusResponse,
  BackfillFormatsBuyinsResponse,
  BackfillTournamentsResponse,
  BatchDeleteAliasesResponse,
  BulochkaBadgeRecord,
  BulochkaEvaluateHandResponse,
  BulochkaCabinetState,
  BulochkaHandAskRecord,
  BulochkaHandStateResponse,
  BulochkaStatusDto,
  BulochkaStudySetRecord,
  BulochkaUploadRecord,
  CloudStudySyncResponse,
  SyncCabinetResponse,
  CohortDto,
  CohortRule,
  CompactJobStartResponse,
  CompactJobStatus,
  CompactReport,
  CustomStatDto,
  DatabaseInfo,
  DatabasesResponse,
  DeleteStarredFolderResponse,
  DetectedRoomFolderDto,
  ExportConfigResponse,
  ExportHandsFilterRequest,
  ExportHandsPreviewResponse,
  ExportHandsStartRequest,
  ExportJobStatusDto,
  FilterSpec,
  GlobalSettingsDto,
  H2nImportResponse,
  H2nScanResponse,
  HandDetailResponse,
  HandPreviewItemDto,
  HealthResponse,
  ImportConfigResponse,
  ImportJobStartResponse,
  ImportJobStatus,
  ImportReceipt,
  ListStudySetsResponse,
  ListVychitkaMistakesResponse,
  MoveStarredHandsResponse,
  PlayerGraphResponse,
  PlayerMarkDto,
  PlayerMarkKind,
  PlayersResponse,
  PopupCatalogDeleteResponse,
  PopupCatalogInstallResponse,
  PopupCatalogItemResponse,
  PopupCatalogLikeResponse,
  PopupCatalogListResponse,
  PopupCatalogPublishRequest,
  PopupCatalogSort,
  PopupCatalogUpdateRequest,
  PopupConflictPolicy,
  PopupDetailDto,
  PopupEvaluateResponse,
  SubjectInfoResponse,
  PopupStatsSearchResponse,
  PopupSummaryDto,
  RawPopupLayout,
  RawPopupResponse,
  UpsertPopupRequest,
  UpsertPopupResponse,
  PortableResearchReport,
  PotBucketDrill,
  PotHandsPageResult,
  PotsReportHandUidsResponse,
  PotHandsSort,
  PotsReportRequest,
  PotsReportResponse,
  PotTopHand,
  QuarantineResponse,
  ResearchCompareRequest,
  ResearchCompareResponse,
  ResearchFolderScope,
  ResearchFoldersResponse,
  ResearchPresetCodeResponse,
  ResearchPresetDto,
  ResearchRunDetail,
  ResearchRunSummary,
  ScanH2nAliasesResponse,
  ScriptRunResponse,
  SizingBucketsConfig,
  SpinAnalyticsReport,
  SpinReportRequest,
  MttEvReport,
  MttEvReportRequest,
  StartBrowserAuthResponse,
  StartStudySetRequest,
  StartStudySetResponse,
  StartVychitkaResponse,
  StarredFolderMutationResponse,
  StarredFoldersListResponse,
  StarredHandIdsResponse,
  StarredHandUpsertResponse,
  StarredHandsListResponse,
  StarredHandsRawResponse,
  StatCatalogResponse,
  StatsInspectRequest,
  StatsInspectResponse,
  StatsPreviewRequest,
  StatsPreviewResponse,
  StudyFoldersResponse,
  StudySetDetailResponse,
  StudySetPreviewRequest,
  StudySetPreviewResponse,
  SubjectSpec,
  UpdateStatusDto,
  UploadRecord,
  UpsertCustomStatRequest,
  UpsertResearchPresetRequest,
  VychitkaPreviewResponse,
  VychitkaSelectionRequest,
} from './types';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

function getApiAuthHeaders(): Record<string, string> {
  const tok =
    typeof window !== 'undefined'
      ? (window as unknown as { __H2N5_API_TOKEN__?: unknown }).__H2N5_API_TOKEN__
      : undefined;
  return typeof tok === 'string' && tok.length > 0 ? { 'X-H2N5-Token': tok } : {};
}

async function requestJson<T>(
  path: string,
  init?: RequestInit & { signal?: AbortSignal }
): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: {
      ...getApiAuthHeaders(),
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
  });

  if (!res.ok) {
    let code = 'HTTP_ERROR';
    let message =
      getActiveUiLang() === 'en'
        ? `Server error (${res.status})`
        : `Ошибка сервера (${res.status})`;
    try {
      const payload = (await res.json()) as {
        error?: { code?: string; message?: string };
      };
      if (payload?.error?.code) code = payload.error.code;
      if (payload?.error?.message) message = payload.error.message;
    } catch {
      const text = await res.text().catch(() => '');
      if (text) message = text.slice(0, 240);
    }
    throw new ApiError(res.status, code, message);
  }

  return (await res.json()) as T;
}

function buildQuery(params: Record<string, string | number | boolean | null | undefined>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') {
      sp.set(k, String(v));
    }
  }
  const str = sp.toString();
  return str ? `?${str}` : '';
}

export const api = {
  /* 1. Health & Databases */
  health: () => requestJson<HealthResponse>('/api/health'),

  listDatabases: () => requestJson<DatabasesResponse>('/api/databases'),

  openOrCreateDatabase: (path: string, createIfMissing = true, activate = true) =>
    requestJson<DatabaseInfo>('/api/databases', {
      method: 'POST',
      body: JSON.stringify({ path, create_if_missing: createIfMissing, activate }),
    }),

  activateDatabase: (path: string) =>
    requestJson<DatabaseInfo>('/api/databases/active', {
      method: 'POST',
      body: JSON.stringify({ path }),
    }),

  deleteDatabase: (path: string) =>
    requestJson<{ ok: boolean; deleted: string; freed_bytes: number }>('/api/databases/delete', {
      method: 'POST',
      body: JSON.stringify({ path }),
    }),

  backfillTournaments: () =>
    requestJson<BackfillTournamentsResponse>('/api/databases/backfill-tournaments', {
      method: 'POST',
    }),

  backfillFormatsBuyins: () =>
    requestJson<BackfillFormatsBuyinsResponse>('/api/databases/backfill-formats-buyins', {
      method: 'POST',
    }),

  rebuildDatabaseSummary: () =>
    requestJson<{ ok: boolean; players_updated: number }>('/api/databases/rebuild-summary', {
      method: 'POST',
    }),

  getSettings: () => requestJson<GlobalSettingsDto>('/api/settings'),

  saveSettings: (payload: {
    h2n_config_dir?: string | null;
    antifraud_profiles_dir?: string | null;
    sizing_buckets?: SizingBucketsConfig | null;
    ui_language?: 'ru' | 'en';
    ui_theme?: 'dark' | 'light' | 'neon' | 'aqua';
    last_subject_by_db?: Record<string, unknown>;
    set_last_subject?: { db_path: string; subject: unknown };
    patch_ui_prefs?: Record<string, unknown>;
    import_rename_hero_enabled?: boolean;
    import_rename_hero_nick?: string;
    hero_nick_presets?: string[];
  }) =>
    requestJson<GlobalSettingsDto>('/api/settings', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  /* Native OS Explorer Dialogs */
  pickFolder: (opts?: { title?: string; initial_dir?: string }) =>
    requestJson<{ cancelled: boolean; path: string | null }>('/api/dialogs/pick-folder', {
      method: 'POST',
      body: JSON.stringify(opts ?? {}),
    }),

  pickFiles: (opts?: {
    title?: string;
    initial_dir?: string;
    multiple?: boolean;
    filters?: Array<{ name: string; extensions: string[] }>;
  }) =>
    requestJson<{ cancelled: boolean; paths: string[] }>('/api/dialogs/pick-files', {
      method: 'POST',
      body: JSON.stringify(opts ?? {}),
    }),

  saveFile: (opts?: {
    title?: string;
    initial_dir?: string;
    default_name?: string;
    filters?: Array<{ name: string; extensions: string[] }>;
  }) =>
    requestJson<{ cancelled: boolean; path: string | null }>('/api/dialogs/save-file', {
      method: 'POST',
      body: JSON.stringify(opts ?? {}),
    }),

  revealPath: (path: string) =>
    requestJson<{ ok: boolean }>('/api/dialogs/reveal-path', {
      method: 'POST',
      body: JSON.stringify({ path }),
    }),

  /* Portable Config Export / Import (`.pdpack.json`) */
  exportConfigPack: (payload: {
    popup_ids?: number[] | null;
    include_all_popups?: boolean;
    include_custom_stats?: boolean;
    auto_include_popup_custom_stats?: boolean;
    include_sizing_buckets?: boolean;
    include_research_presets?: boolean;
    preset_ids?: number[] | null;
    include_aliases?: boolean;
    alias_ids?: number[] | null;
    pack_name?: string | null;
    output_path?: string | null;
  }) =>
    requestJson<ExportConfigResponse>('/api/config/export', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  importConfigPack: (payload: {
    file_path?: string | null;
    pack?: Record<string, unknown> | null;
    import_popups?: boolean;
    import_custom_stats?: boolean;
    import_sizing_buckets?: boolean;
    import_research_presets?: boolean;
    import_aliases?: boolean;
    popup_conflict_policy?: PopupConflictPolicy;
    dry_run?: boolean;
  }) =>
    requestJson<ImportConfigResponse>('/api/config/import', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  createStarterPopup: () =>
    requestJson<PopupSummaryDto>('/api/popups/starter', {
      method: 'POST',
    }),

  createStarterSpinPopup: () =>
    requestJson<PopupSummaryDto>('/api/popups/starter-spin', {
      method: 'POST',
    }),

  /* 2. Import, Uploads, Rollback, Compaction & Quarantine */
  importHands: (path: string, storeRawText = true, paths?: string[], renameHeroTo?: string | null) =>
    requestJson<ImportReceipt>('/api/import', {
      method: 'POST',
      body: JSON.stringify({
        path,
        paths: paths ?? [],
        store_raw_text: storeRawText,
        rename_hero_to: renameHeroTo || undefined,
      }),
    }),

  startImportJob: (path: string, storeRawText = true, paths?: string[], renameHeroTo?: string | null) =>
    requestJson<ImportJobStartResponse>('/api/import/start', {
      method: 'POST',
      body: JSON.stringify({
        path,
        paths: paths ?? [],
        store_raw_text: storeRawText,
        rename_hero_to: renameHeroTo || undefined,
      }),
    }),

  listImportJobs: () => requestJson<{ jobs: ImportJobStatus[] }>('/api/import/jobs'),

  getImportJob: (jobId: string, signal?: AbortSignal) =>
    requestJson<ImportJobStatus>(`/api/import/jobs/${encodeURIComponent(jobId)}`, { signal }),

  cancelImportJob: (jobId: string) =>
    requestJson<{ job_id: string; cancelling?: boolean; status?: string }>(
      `/api/import/jobs/${encodeURIComponent(jobId)}/cancel`,
      { method: 'POST' }
    ),

  /* 2b. Background Auto-Import Watch Folders */
  getAutoImportStatus: () =>
    requestJson<AutoImportStatusResponse>('/api/auto-import/status'),

  updateAutoImportConfig: (payload: {
    enabled?: boolean;
    poll_interval_secs?: number;
    folders?: AutoImportFolderConfig[];
  }) =>
    requestJson<AutoImportStatusResponse>('/api/auto-import/config', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  upsertWatchFolder: (payload: {
    id?: string;
    path: string;
    label?: string;
    enabled?: boolean;
    target_db_path?: string | null;
    store_raw_text?: boolean;
    rename_hero_to?: string | null;
    auto_enable_master?: boolean;
  }) =>
    requestJson<AutoImportStatusResponse>('/api/auto-import/folders', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  deleteWatchFolder: (folderId: string) =>
    requestJson<AutoImportStatusResponse>(`/api/auto-import/folders/${encodeURIComponent(folderId)}`, {
      method: 'DELETE',
    }),

  scanAutoImportNow: (forceImmediate = true) =>
    requestJson<AutoImportScanNowResponse>('/api/auto-import/scan-now', {
      method: 'POST',
      body: JSON.stringify({ force_immediate: forceImmediate }),
    }),

  discoverRoomFolders: () =>
    requestJson<{ detected: DetectedRoomFolderDto[] }>('/api/auto-import/discover'),

  listUploads: () => requestJson<{ uploads: UploadRecord[] }>('/api/uploads'),

  rollbackUpload: (uploadId: number) =>
    requestJson<{ upload_id: number; rolled_back: boolean }>(`/api/uploads/${uploadId}/rollback`, {
      method: 'POST',
    }),

  compactDatabase: () =>
    requestJson<CompactReport>('/api/compact', {
      method: 'POST',
    }),

  startCompactJob: () =>
    requestJson<CompactJobStartResponse>('/api/compact/start', {
      method: 'POST',
    }),

  listCompactJobs: () => requestJson<{ jobs: CompactJobStatus[] }>('/api/compact/jobs'),

  getCompactJob: (jobId: string, signal?: AbortSignal) =>
    requestJson<CompactJobStatus>(`/api/compact/jobs/${encodeURIComponent(jobId)}`, { signal }),

  cancelCompactJob: (jobId: string) =>
    requestJson<{ job_id: string; cancelling?: boolean }>(
      `/api/compact/jobs/${encodeURIComponent(jobId)}/cancel`,
      { method: 'POST' }
    ),

  listQuarantine: (opts?: { upload_id?: number; limit?: number; offset?: number }) =>
    requestJson<QuarantineResponse>(`/api/quarantine${buildQuery(opts ?? {})}`),

  /* 3. Players, Aliases & Cohorts */
  listPlayers: (
    opts?: {
      player_id?: number;
      q?: string;
      room?: string;
      limit?: number;
      offset?: number;
      sort?: 'hands' | 'name' | 'net_bb' | 'ev_bb';
    },
    signal?: AbortSignal
  ) => requestJson<PlayersResponse>(`/api/players${buildQuery(opts ?? {})}`, { signal }),

  getSessions: (
    payload: { subject: SubjectSpec; filter?: FilterSpec | null; gap_minutes?: number },
    signal?: AbortSignal
  ) =>
    requestJson<SessionsResponse>('/api/sessions', {
      method: 'POST',
      body: JSON.stringify(payload),
      signal,
    }),

  getSessionHands: (
    payload: { subject: SubjectSpec; filter?: FilterSpec | null; from_utc: number; to_utc: number },
    signal?: AbortSignal
  ) =>
    requestJson<SessionHandsResponse>('/api/sessions/hands', {
      method: 'POST',
      body: JSON.stringify(payload),
      signal,
    }),

  getPlayerGraph: (
    payload: {
      subject: SubjectSpec;
      filter?: FilterSpec | null;
      max_points?: number;
      db_path?: string | null;
    },
    signal?: AbortSignal
  ) =>
    requestJson<PlayerGraphResponse>('/api/players/graph', {
      method: 'POST',
      body: JSON.stringify(payload),
      signal,
    }),

  getSpinReport: (payload: SpinReportRequest, signal?: AbortSignal) =>
    requestJson<SpinAnalyticsReport>('/api/research/spin-report', {
      method: 'POST',
      body: JSON.stringify(payload),
      signal,
    }),

  getMttEvReport: (payload: MttEvReportRequest, signal?: AbortSignal) =>
    requestJson<MttEvReport>('/api/research/mtt-ev-report', {
      method: 'POST',
      body: JSON.stringify(payload),
      signal,
    }),

  listAliases: () => requestJson<{ aliases: AliasDto[] }>('/api/aliases'),

  saveAlias: (payload: { alias_id?: number; name: string; members: AliasMemberDto[] }) =>
    requestJson<AliasDto>('/api/aliases', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  deleteAlias: (aliasId: number) =>
    requestJson<{ deleted: boolean; alias_id: number }>(`/api/aliases/${aliasId}`, {
      method: 'DELETE',
    }),

  batchDeleteAliases: (aliasIds: number[]) =>
    requestJson<BatchDeleteAliasesResponse>('/api/aliases/batch-delete', {
      method: 'POST',
      body: JSON.stringify({ alias_ids: aliasIds }),
    }),

  scanH2nAliases: (configPath?: string) =>
    requestJson<ScanH2nAliasesResponse>('/api/aliases/scan-h2n', {
      method: 'POST',
      body: JSON.stringify({ config_path: configPath?.trim() || null }),
    }),

  importH2nAliases: (configPath: string, aliasNames: string[] = []) =>
    requestJson<AliasImportH2nResponse>('/api/aliases/import-h2n', {
      method: 'POST',
      body: JSON.stringify({ config_path: configPath, alias_names: aliasNames }),
    }),

  listCohorts: () => requestJson<{ cohorts: CohortDto[] }>('/api/cohorts'),

  createCohort: (payload: {
    name: string;
    mode: 'explicit' | 'dynamic';
    player_ids?: number[];
    rule?: CohortRule | null;
  }) =>
    requestJson<CohortDto>('/api/cohorts', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  deleteCohort: (cohortId: number) =>
    requestJson<{ deleted: boolean; cohort_id: number }>(`/api/cohorts/${cohortId}`, {
      method: 'DELETE',
    }),

  /* 4. H2N3 Config Scanner & Importer */
  scanH2nConfig: (path?: string) =>
    requestJson<H2nScanResponse>('/api/h2n/scan', {
      method: 'POST',
      body: JSON.stringify({ path: path || null }),
    }),

  importH2nPopups: (payload: {
    config_path?: string | null;
    names?: string[];
    include_huds?: boolean;
    popupstudio_project_path?: string | null;
    popup_conflict_policy?: PopupConflictPolicy;
  }) =>
    requestJson<H2nImportResponse>('/api/h2n/import', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  /* 5. Popups & Evaluation & XLSX Export */
  listPopups: (signal?: AbortSignal) =>
    requestJson<{ popups: PopupSummaryDto[] }>('/api/popups', { signal }),

  getPopup: (popupId: number, signal?: AbortSignal) =>
    requestJson<PopupDetailDto>(`/api/popups/${popupId}`, { signal }),

  getPopupRaw: (popupId: number, slim = true, signal?: AbortSignal) =>
    requestJson<RawPopupResponse>(`/api/popups/${popupId}/raw${buildQuery({ slim })}`, {
      signal,
    }),

  createPopup: (payload: UpsertPopupRequest | RawPopupLayout) =>
    requestJson<UpsertPopupResponse>('/api/popups', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updatePopup: (popupId: number, payload: UpsertPopupRequest | RawPopupLayout) =>
    requestJson<UpsertPopupResponse>(`/api/popups/${popupId}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  duplicatePopup: (popupId: number, name?: string) =>
    requestJson<PopupSummaryDto>(`/api/popups/${popupId}/duplicate`, {
      method: 'POST',
      body: JSON.stringify(name ? { name } : {}),
    }),

  listPopupStats: (
    popupId: number,
    opts?: { q?: string; page_id?: string; limit?: number; offset?: number },
    signal?: AbortSignal
  ) =>
    requestJson<PopupStatsSearchResponse>(
      `/api/popups/${popupId}/stats${buildQuery(opts ?? {})}`,
      { signal }
    ),

  deletePopup: (popupId: number) =>
    requestJson<{ deleted: boolean; popup_id: number }>(`/api/popups/${popupId}`, {
      method: 'DELETE',
    }),

  evaluatePopup: (
    popupId: number,
    payload: {
      subject: SubjectSpec;
      filter?: FilterSpec | null;
      page_ids?: string[] | null;
      db_path?: string | null;
    },
    signal?: AbortSignal
  ) =>
    requestJson<PopupEvaluateResponse>(`/api/popups/${popupId}/evaluate`, {
      method: 'POST',
      body: JSON.stringify(payload),
      signal,
    }),

  etalonProfiles: (signal?: AbortSignal) =>
    requestJson<{ profiles: EtalonSummary[] }>('/api/etalon/profiles', { signal }),

  etalonProfile: (id: string, signal?: AbortSignal) =>
    requestJson<EtalonProfile>(`/api/etalon/profiles/${encodeURIComponent(id)}`, { signal }),

  buildEtalonProfile: (payload: {
    name: string;
    popup_id: number;
    db_path: string;
    alias_ids: number[];
    filter?: FilterSpec | null;
    replace_id?: string | null;
  }) =>
    requestJson<EtalonSummary>('/api/etalon/profiles', { method: 'POST', body: JSON.stringify(payload) }),

  deleteEtalonProfile: (id: string) =>
    requestJson<{ profiles: EtalonSummary[] }>(`/api/etalon/profiles/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),

  popupSubjectInfo: (
    payload: { subject: SubjectSpec; db_path?: string | null },
    signal?: AbortSignal
  ) =>
    requestJson<SubjectInfoResponse>('/api/popups/subject-info', {
      method: 'POST',
      body: JSON.stringify(payload),
      signal,
    }),

  exportPopupXlsx: async (
    popupId: number,
    popupName: string,
    payload: { subject: SubjectSpec; filter?: FilterSpec | null }
  ) => {
    const res = await fetch(`/api/popups/${popupId}/export-xlsx`, {
      method: 'POST',
      headers: {
        ...getApiAuthHeaders(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      throw new ApiError(
        res.status,
        'EXPORT_ERROR',
        getActiveUiLang() === 'en'
          ? `Failed to export .xlsx (${res.status})`
          : `Не удалось экспортировать .xlsx (${res.status})`
      );
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    const safeName = popupName.replace(/[\\/:*?"<>|]+/g, '_');
    a.download = `${safeName}.xlsx`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  },

  /* 6. Stats Catalog, Custom Stats, Inspector & Preview */
  getStatsCatalog: () => requestJson<StatCatalogResponse>('/api/stats/catalog'),

  listCustomStats: () => requestJson<{ stats: CustomStatDto[] }>('/api/stats/custom'),

  saveCustomStat: (payload: UpsertCustomStatRequest) =>
    requestJson<CustomStatDto>('/api/stats/custom', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  deleteCustomStat: (statId: string) =>
    requestJson<{ deleted: boolean; stat_id: string }>(
      `/api/stats/custom/${encodeURIComponent(statId)}`,
      { method: 'DELETE' }
    ),

  addStatToPopup: (payload: AddStatToPopupRequest) =>
    requestJson<AddStatToPopupResponse>('/api/popups/add-stat', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  inspectStat: (payload: StatsInspectRequest, signal?: AbortSignal) =>
    requestJson<StatsInspectResponse>('/api/stats/inspect', {
      method: 'POST',
      body: JSON.stringify(payload),
      signal,
    }),

  previewStat: (payload: StatsPreviewRequest, signal?: AbortSignal) =>
    requestJson<StatsPreviewResponse>('/api/stats/preview', {
      method: 'POST',
      body: JSON.stringify(payload),
      signal,
    }),

  /* 7. Hand Viewer & Detached Floating Hand Windows */
  getHand: (handUid: number, targetPlayerId?: number | null, signal?: AbortSignal) =>
    requestJson<HandDetailResponse>(
      `/api/hands/${handUid}${buildQuery({ target_player_id: targetPlayerId })}`,
      { signal }
    ),

  copyImageToClipboard: (payload: {
    width: number;
    height: number;
    rgba_base64: string;
    png_base64?: string;
  }) =>
    requestJson<{ ok: boolean; unsupported: boolean }>('/api/clipboard/image', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  getHandSummaries: (handUids: number[], targetPlayerId?: number | null, signal?: AbortSignal) =>
    requestJson<{ items: HandPreviewItemDto[] }>('/api/hands/summaries', {
      method: 'POST',
      body: JSON.stringify({ hand_uids: handUids, target_player_id: targetPlayerId ?? null }),
      signal,
    }),

  listStarredHandIds: (signal?: AbortSignal) =>
    requestJson<StarredHandIdsResponse>('/api/hands/starred/ids', { signal }),

  listStarredHands: (
    limit = 500,
    offset = 0,
    opts?: { folderId?: number | null; unfiled?: boolean },
    signal?: AbortSignal
  ) =>
    requestJson<StarredHandsListResponse>(
      `/api/hands/starred${buildQuery({
        limit,
        offset,
        folder_id: opts?.unfiled ? undefined : opts?.folderId,
        unfiled: opts?.unfiled ? true : undefined,
      })}`,
      { signal }
    ),

  upsertStarredHand: (
    handUid: number,
    payload: { target_player_id?: number | null; note?: string | null; folder_id?: number | null }
  ) =>
    requestJson<StarredHandUpsertResponse>(`/api/hands/${handUid}/star`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  listStarredFolders: (signal?: AbortSignal) =>
    requestJson<StarredFoldersListResponse>('/api/hands/starred/folders', { signal }),

  createStarredFolder: (name: string, color?: string) =>
    requestJson<StarredFolderMutationResponse>('/api/hands/starred/folders', {
      method: 'POST',
      body: JSON.stringify({ name, color: color ?? '' }),
    }),

  renameStarredFolder: (folderId: number, name: string, color?: string) =>
    requestJson<StarredFolderMutationResponse>(`/api/hands/starred/folders/${folderId}`, {
      method: 'PATCH',
      body: JSON.stringify(color === undefined ? { name } : { name, color }),
    }),

  deleteStarredFolder: (folderId: number) =>
    requestJson<DeleteStarredFolderResponse>(`/api/hands/starred/folders/${folderId}`, {
      method: 'DELETE',
    }),

  moveStarredHands: (handUids: number[], folderId: number | null) =>
    requestJson<MoveStarredHandsResponse>('/api/hands/starred/move', {
      method: 'POST',
      body: JSON.stringify({ hand_uids: handUids, folder_id: folderId }),
    }),

  deleteStarredHand: (handUid: number) =>
    requestJson<{ removed: boolean; total_starred: number }>(`/api/hands/${handUid}/star`, {
      method: 'DELETE',
    }),

  clearStarredHands: () =>
    requestJson<{ removed: number; total_starred: number }>('/api/hands/starred', {
      method: 'DELETE',
    }),

  exportStarredHandsRaw: (handUids?: number[]) =>
    requestJson<StarredHandsRawResponse>('/api/hands/starred/raw', {
      method: 'POST',
      body: JSON.stringify(handUids ? { hand_uids: handUids } : {}),
    }),

  previewHandsExport: (payload: ExportHandsFilterRequest, signal?: AbortSignal) =>
    requestJson<ExportHandsPreviewResponse>('/api/hands/export/preview', {
      method: 'POST',
      body: JSON.stringify(payload),
      signal,
    }),

  startHandsExport: (payload: ExportHandsStartRequest) =>
    requestJson<ExportJobStatusDto>('/api/hands/export/start', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  getHandsExportJob: (jobId: string, signal?: AbortSignal) =>
    requestJson<ExportJobStatusDto>(`/api/hands/export/jobs/${encodeURIComponent(jobId)}`, {
      signal,
    }),

  cancelHandsExportJob: (jobId: string) =>
    requestJson<{ job_id: string; cancelling: boolean; status: ExportJobStatusDto }>(
      `/api/hands/export/jobs/${encodeURIComponent(jobId)}/cancel`,
      { method: 'POST', body: JSON.stringify({}) }
    ),

  downloadHandsExport: async (
    payload: ExportHandsFilterRequest,
    signal?: AbortSignal
  ): Promise<{ blob: Blob; filename: string }> => {
    const res = await fetch('/api/hands/export/download', {
      method: 'POST',
      signal,
      headers: {
        ...getApiAuthHeaders(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      let code = 'HTTP_ERROR';
      let message =
        getActiveUiLang() === 'en'
          ? `Server error (${res.status})`
          : `Ошибка сервера (${res.status})`;
      try {
        const errBody = (await res.json()) as { error?: { code?: string; message?: string } };
        if (errBody?.error?.code) code = errBody.error.code;
        if (errBody?.error?.message) message = errBody.error.message;
      } catch {
        const text = await res.text().catch(() => '');
        if (text) message = text.slice(0, 240);
      }
      throw new ApiError(res.status, code, message);
    }
    const cd = res.headers.get('Content-Disposition') || '';
    const m = /filename="?([^";\r\n]+)"?/i.exec(cd);
    const filename =
      m?.[1] || (payload.output_mode && payload.output_mode !== 'single_txt' ? 'bulochka_hands.zip' : 'bulochka_hands.txt');
    const blob = await res.blob();
    return { blob, filename };
  },

  openHandWindow: (payload: {
    hand_uid: number;
    target_player_id?: number | null;
    hand_list?: number[];
    mode?: 'plain' | 'table' | 'both';
    unit?: 'bb' | 'cash';
    mask?: boolean;
    db_path?: string | null;
    title?: string;
  }) =>
    requestJson<{
      ok: boolean;
      native: boolean;
      window_id: number | null;
      query: string;
      width: number;
      height: number;
    }>('/api/windows/hand', {
      method: 'POST',
      body: JSON.stringify({
        hand_uid: payload.hand_uid,
        target_player_id: payload.target_player_id ?? null,
        hand_list: payload.hand_list ?? [],
        mode: payload.mode ?? 'plain',
        unit: payload.unit ?? 'bb',
        mask: Boolean(payload.mask),
        db_path: payload.db_path ?? null,
        title: payload.title,
      }),
    }),

  openPopupWindow: (payload: {
    popup_id: number;
    page_id?: string | null;
    subject_kind?: string | null;
    player_id?: number | null;
    alias_id?: number | null;
    cohort_id?: number | null;
    subject_label?: string | null;
    filter_json?: string | null;
    db_path?: string | null;
    /** Evaluate on `db_path` even when the main window has another database active. */
    db_pinned?: boolean;
    zoom?: number | null;
    zoom_mode?: 'fit' | 'fit-width' | null;
    title?: string | null;
  }) =>
    requestJson<{
      ok: boolean;
      native: boolean;
      window_id: number | null;
      query: string;
      width: number;
      height: number;
    }>('/api/windows/popup', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  /* Live table HUD (Winamax) */
  playerNotes: (signal?: AbortSignal) => requestJson<{ notes: Record<string, PlayerNote> }>('/api/notes', { signal }),
  /** Sets the colour tag; the text only when given (left out, the server keeps the current one). */
  putPlayerNote: (name: string, color: PlayerNoteColor | null, text?: string) =>
    requestJson<{ notes: Record<string, PlayerNote> }>('/api/notes', {
      method: 'PUT',
      body: JSON.stringify(text === undefined ? { name, color } : { name, color, text }),
    }),

  hudConfig: () => requestJson<HudConfig>('/api/hud/config'),

  saveHudConfig: (cfg: HudConfig) =>
    requestJson<HudConfig>('/api/hud/config', { method: 'PUT', body: JSON.stringify(cfg) }),

  hudTable: (tableName: string, signal?: AbortSignal) =>
    requestJson<HudTableResponse>('/api/hud/table', {
      method: 'POST',
      body: JSON.stringify({ table_name: tableName, room: 'winamax' }),
      signal,
    }),

  /** `activeDb`: the replayer reads the active database (its hands come from there), not the HUD-pinned one. */
  hudPlayers: (playerIds: number[], signal?: AbortSignal, activeDb = false) =>
    requestJson<{ players: { player_id: number; stats: HudSeatStats | null }[] }>('/api/hud/players', {
      method: 'POST',
      body: JSON.stringify({ player_ids: playerIds, active_db: activeDb }),
      signal,
    }),

  hudDynamic: (tableName: string, signal?: AbortSignal) =>
    requestJson<HudDynResponse>('/api/hud/dynamic', {
      method: 'POST',
      body: JSON.stringify({ table_name: tableName }),
      signal,
    }),

  hudDynamicReplay: (
    handUid: number,
    decisions: number,
    street: number,
    viewpointSeatNo: number | null,
    signal?: AbortSignal,
    activeDb = false
  ) =>
    requestJson<HudDynResponse>('/api/hud/dynamic-replay', {
      method: 'POST',
      body: JSON.stringify({
        hand_uid: handUid,
        decisions,
        street,
        viewpoint_seat_no: viewpointSeatNo,
        active_db: activeDb,
      }),
      signal,
    }),

  gtoTemplates: () => requestJson<GtoTemplatesResponse>('/api/gto/templates'),
  gtoImportTemplate: (fileName: string, dataB64: string) =>
    requestJson<GtoTemplatesResponse>('/api/gto/templates', {
      method: 'POST',
      body: JSON.stringify({ file_name: fileName, data_b64: dataB64 }),
    }),
  gtoActivateTemplate: (id: string) =>
    requestJson<GtoTemplatesResponse>('/api/gto/templates/active', {
      method: 'POST',
      body: JSON.stringify({ id }),
    }),
  gtoDeleteTemplate: (id: string) =>
    requestJson<GtoTemplatesResponse>(`/api/gto/templates/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  gtoTemplate: (id: string) => requestJson<GtoTemplateData>(`/api/gto/templates/${encodeURIComponent(id)}`),
  gtoReport: (subject: SubjectSpec, filter: FilterSpec | null, signal?: AbortSignal, chart?: GtoChartParams) =>
    requestJson<GtoReport>('/api/gto/report', {
      method: 'POST',
      body: JSON.stringify(
        chart ? { subject, filter, stage: chart.stage, villain: chart.villain, formats: chart.formats } : { subject, filter }
      ),
      signal,
    }),

  /** The table HUD card for a popup subject (player or alias) on the popup's database. */
  hudSubjectCard: (subject: SubjectSpec, dbPath: string | null, signal?: AbortSignal) =>
    requestJson<{ stats: HudSeatStats | null; detail: HudPlayerDetail | null }>('/api/hud/subject-card', {
      method: 'POST',
      body: JSON.stringify({ subject, db_path: dbPath }),
      signal,
    }),
  hudPlayerDetail: (playerId: number, signal?: AbortSignal, activeDb = false) =>
    requestJson<HudPlayerDetail>('/api/hud/player-detail', {
      method: 'POST',
      body: JSON.stringify({ player_id: playerId, active_db: activeDb }),
      signal,
    }),

  openBulochkaAskWindow: (payload: {
    src?: 'local' | 'cabinet' | 'study';
    hand_uid?: number | null;
    target_player_id?: number | null;
    alias_id?: number | null;
    cabinet_hand_id?: string | null;
    study_eval_key?: string | null;
    focus_dec_index?: number | null;
    db_path?: string | null;
    title?: string | null;
  }) =>
    requestJson<{
      ok: boolean;
      native: boolean;
      window_id: number | null;
      query: string;
      width: number;
      height: number;
    }>('/api/windows/bulochka-ask', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  getWindowZoom: () =>
    requestJson<{ ok: boolean; native: boolean; zoom: number }>('/api/windows/zoom'),

  setWindowZoom: (zoom: number) =>
    requestJson<{ ok: boolean; native: boolean; zoom: number }>('/api/windows/zoom', {
      method: 'POST',
      body: JSON.stringify({ zoom }),
    }),

  pinDetachedWindow: (windowId: number, alwaysOnTop: boolean) =>
    requestJson<{ ok: boolean }>(`/api/windows/${windowId}/pin`, {
      method: 'POST',
      body: JSON.stringify({ always_on_top: alwaysOnTop }),
    }),

  resizeDetachedWindow: (
    windowId: number,
    width: number,
    height: number,
    opts?: { mode?: 'plain' | 'table' | 'both' | 'popup' | string; auto_fit?: boolean }
  ) =>
    requestJson<{ ok: boolean }>(`/api/windows/${windowId}/resize`, {
      method: 'POST',
      body: JSON.stringify({
        width,
        height,
        mode: opts?.mode ?? null,
        auto_fit: Boolean(opts?.auto_fit),
      }),
    }),

  /* 8. Research & Scripts */
  listResearch: (opts?: { kind?: string; limit?: number; offset?: number }) =>
    requestJson<{ runs: ResearchRunSummary[]; folders: string[] }>(
      `/api/research${buildQuery(opts ?? {})}`
    ),

  compareResearch: (payload: ResearchCompareRequest, signal?: AbortSignal) =>
    requestJson<ResearchCompareResponse>('/api/research/compare', {
      method: 'POST',
      body: JSON.stringify(payload),
      signal,
    }),

  computePotsReport: (payload: PotsReportRequest, signal?: AbortSignal) =>
    requestJson<PotsReportResponse>('/api/research/pots-report', {
      method: 'POST',
      body: JSON.stringify(payload),
      signal,
    }),

  queryPotsReportHands: (
    payload: PotsReportRequest & {
      drill?: PotBucketDrill | null;
      sort?: PotHandsSort;
      offset?: number;
      limit?: number;
    },
    signal?: AbortSignal
  ) =>
    requestJson<PotHandsPageResult>('/api/research/pots-report/hands', {
      method: 'POST',
      body: JSON.stringify(payload),
      signal,
    }),

  queryPotsReportHandUids: (
    payload: PotsReportRequest & {
      drill?: PotBucketDrill | null;
      sort?: PotHandsSort;
      limit?: number;
      only_with_hole_cards?: boolean;
    },
    signal?: AbortSignal
  ) =>
    requestJson<PotsReportHandUidsResponse>('/api/research/pots-report/hand-uids', {
      method: 'POST',
      body: JSON.stringify(payload),
      signal,
    }),

  queryPotsReportTournamentHands: (
    payload: {
      subject?: SubjectSpec;
      player_id?: number | null;
      room_id: number;
      tournament_hash: string;
      limit?: number;
    },
    signal?: AbortSignal
  ) =>
    requestJson<{ eval_ms: number; total: number; hands: PotTopHand[] }>(
      '/api/research/pots-report/tournament-hands',
      {
        method: 'POST',
        body: JSON.stringify(payload),
        signal,
      }
    ),

  getResearchRun: (runId: number) => requestJson<ResearchRunDetail>(`/api/research/${runId}`),

  exportResearchRun: (runId: number) =>
    requestJson<PortableResearchReport>(`/api/research/${runId}/export`),

  importResearchRun: (payload: {
    report?: PortableResearchReport;
    json_text?: string;
    folder?: string;
    title?: string;
  }) =>
    requestJson<ResearchRunDetail>('/api/research/import', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  deleteResearchRun: (runId: number) =>
    requestJson<{ deleted: boolean; run_id: number }>(`/api/research/${runId}`, {
      method: 'DELETE',
    }),

  moveResearchRunFolder: (runId: number, folder: string) =>
    requestJson<{ updated: boolean; id: number; folder: string }>(
      `/api/research/${runId}/folder`,
      {
        method: 'PATCH',
        body: JSON.stringify({ folder }),
      }
    ),

  runResearchScript: (
    payload: {
      script_path: string;
      args?: string[];
      timeout_secs?: number;
      folder?: string;
      save_preset_name?: string | null;
      save_preset_description?: string | null;
      save_preset_folder?: string | null;
    },
    signal?: AbortSignal
  ) =>
    requestJson<ScriptRunResponse>('/api/research/run-script', {
      method: 'POST',
      body: JSON.stringify(payload),
      signal,
    }),

  listResearchPresets: (kind?: 'script' | 'compare_matrix' | 'pots_report' | 'pots_spot') =>
    requestJson<{ presets: ResearchPresetDto[]; folders: string[] }>(
      `/api/research/presets${buildQuery({ kind })}`
    ),

  saveResearchPreset: (payload: UpsertResearchPresetRequest) =>
    requestJson<ResearchPresetDto>('/api/research/presets', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  deleteResearchPreset: (presetId: number) =>
    requestJson<{ deleted: boolean; preset_id: number }>(
      `/api/research/presets/${presetId}`,
      { method: 'DELETE' }
    ),

  moveResearchPresetFolder: (presetId: number, folder: string) =>
    requestJson<{ updated: boolean; id: number; folder: string }>(
      `/api/research/presets/${presetId}/folder`,
      {
        method: 'PATCH',
        body: JSON.stringify({ folder }),
      }
    ),

  getResearchPresetCode: (presetId: number) =>
    requestJson<ResearchPresetCodeResponse>(`/api/research/presets/${presetId}/code`),

  runResearchPreset: (
    presetId: number,
    opts?: {
      args?: string[];
      timeout_secs?: number;
      folder?: string;
      approve_script_sha256?: string;
    },
    signal?: AbortSignal
  ) =>
    requestJson<ScriptRunResponse>(`/api/research/presets/${presetId}/run`, {
      method: 'POST',
      body: JSON.stringify(opts ?? {}),
      signal,
    }),

  listResearchFolders: (scope: ResearchFolderScope) =>
    requestJson<ResearchFoldersResponse>(`/api/research/folders${buildQuery({ scope })}`),

  createResearchFolder: (scope: ResearchFolderScope, folder: string) =>
    requestJson<ResearchFoldersResponse>('/api/research/folders', {
      method: 'POST',
      body: JSON.stringify({ scope, folder }),
    }),

  renameResearchFolder: (scope: ResearchFolderScope, old_folder: string, new_folder: string) =>
    requestJson<ResearchFoldersResponse>('/api/research/folders', {
      method: 'PUT',
      body: JSON.stringify({ scope, old_folder, new_folder }),
    }),

  deleteResearchFolder: (scope: ResearchFolderScope, folder: string) =>
    requestJson<ResearchFoldersResponse>('/api/research/folders', {
      method: 'DELETE',
      body: JSON.stringify({ scope, folder }),
    }),

  /* 9. AntiFraud & Marks */
  listAntifraudProfiles: (signal?: AbortSignal) =>
    requestJson<{ profiles: AntiFraudProfileSummary[] }>('/api/antifraud/profiles', { signal }),

  runAntifraud: (
    payload: {
      profile_id?: string;
      profile_path?: string | null;
      min_hands?: number;
      filter?: FilterSpec | null;
      custom_profile_json?: Record<string, unknown> | null;
    },
    signal?: AbortSignal
  ) =>
    requestJson<AntiFraudRunResponse>('/api/antifraud/run', {
      method: 'POST',
      body: JSON.stringify(payload),
      signal,
    }),

  getAntifraudPortrait: (playerId: number, filter?: FilterSpec | null, signal?: AbortSignal) =>
    requestJson<AntiFraudPortraitResponse>(`/api/antifraud/portrait/${playerId}`, {
      method: 'POST',
      body: JSON.stringify({ filter: filter ?? {} }),
      signal,
    }),

  runSimilarity: (
    payload: {
      player_ids?: number[];
      min_hands?: number;
      top_pairs?: number;
      include_detectors?: boolean;
      filter?: FilterSpec | null;
    },
    signal?: AbortSignal
  ) =>
    requestJson<AntiFraudSimilarityResponse>('/api/antifraud/similarity', {
      method: 'POST',
      body: JSON.stringify(payload),
      signal,
    }),

  listMarks: (room?: string) =>
    requestJson<{ marks: PlayerMarkDto[] }>(`/api/marks${buildQuery({ room })}`),

  saveMark: (payload: { room: string; player_name: string; mark: PlayerMarkKind; note: string }) =>
    requestJson<PlayerMarkDto | { deleted: boolean }>('/api/marks', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  /* 10. Native Bulochka.gg Integration */
  bulochkaStatus: (refresh = false, signal?: AbortSignal) =>
    requestJson<BulochkaStatusDto>(
      `/api/bulochka/status?refresh=${refresh ? 'true' : 'false'}`,
      { signal }
    ),

  bulochkaConnect: (payload: { api_key: string; base_url?: string | null }) =>
    requestJson<BulochkaStatusDto>('/api/bulochka/connect', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  bulochkaStartBrowserConnect: () =>
    requestJson<StartBrowserAuthResponse>(
      '/api/bulochka/connect/start-browser',
      { method: 'POST', body: JSON.stringify({}) }
    ),

  bulochkaPreferences: (payload: {
    ask_model?: string;
    ask_effort?: string;
    show_promo_without_key?: boolean;
    base_url?: string;
  }) =>
    requestJson<BulochkaStatusDto>('/api/bulochka/preferences', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  bulochkaDisconnect: () =>
    requestJson<BulochkaStatusDto>('/api/bulochka/disconnect', {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  bulochkaHandState: (
    handUid: number,
    targetPlayerId?: number | null,
    signal?: AbortSignal,
    aliasId?: number | null
  ) =>
    requestJson<BulochkaHandStateResponse>(
      `/api/bulochka/hands/${handUid}${buildQuery({
        target_player_id: targetPlayerId,
        alias_id: aliasId,
      })}`,
      { signal }
    ),

  bulochkaEvaluateHand: (
    handUid: number,
    payload?: { target_player_id?: number | null; alias_id?: number | null; force?: boolean }
  ) =>
    requestJson<BulochkaEvaluateHandResponse>(`/api/bulochka/hands/${handUid}/evaluate`, {
      method: 'POST',
      body: JSON.stringify(payload ?? {}),
    }),

  bulochkaAskHand: (
    handUid: number,
    payload: {
      target_player_id?: number | null;
      alias_id?: number | null;
      question?: string | null;
      model?: string | null;
      effort?: string | null;
      lang?: 'ru' | 'en';
      thread_id?: string | null;
      focus_dec_index?: number | null;
    }
  ) =>
    requestJson<BulochkaHandAskRecord>(`/api/bulochka/hands/${handUid}/ask`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  bulochkaGetAsk: (askId: string, signal?: AbortSignal) =>
    requestJson<BulochkaHandAskRecord>(`/api/bulochka/ask/${encodeURIComponent(askId)}`, {
      signal,
    }),

  bulochkaCabinetHand: (remoteHandId: string, signal?: AbortSignal) =>
    requestJson<HandDetailResponse>(
      `/api/bulochka/cabinet/hands/${encodeURIComponent(remoteHandId)}`,
      { signal }
    ),

  bulochkaCabinetHandState: (remoteHandId: string, signal?: AbortSignal) =>
    requestJson<BulochkaHandStateResponse>(
      `/api/bulochka/cabinet/hands/${encodeURIComponent(remoteHandId)}/state`,
      { signal }
    ),

  bulochkaCabinetHandAsk: (
    remoteHandId: string,
    payload: {
      question?: string | null;
      model?: string | null;
      effort?: string | null;
      lang?: 'ru' | 'en';
      thread_id?: string | null;
      focus_dec_index?: number | null;
      player?: string | null;
    }
  ) =>
    requestJson<BulochkaHandAskRecord>(
      `/api/bulochka/cabinet/hands/${encodeURIComponent(remoteHandId)}/ask`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    ),

  bulochkaStudyHand: (evalKey: string, signal?: AbortSignal) =>
    requestJson<HandDetailResponse>(
      `/api/bulochka/study-hands/${encodeURIComponent(evalKey)}`,
      { signal }
    ),

  bulochkaStudyHandState: (evalKey: string, signal?: AbortSignal) =>
    requestJson<BulochkaHandStateResponse>(
      `/api/bulochka/study-hands/${encodeURIComponent(evalKey)}/state`,
      { signal }
    ),

  bulochkaStudyHandAsk: (
    evalKey: string,
    payload: {
      question?: string | null;
      model?: string | null;
      effort?: string | null;
      lang?: 'ru' | 'en';
      thread_id?: string | null;
      focus_dec_index?: number | null;
      player?: string | null;
    }
  ) =>
    requestJson<BulochkaHandAskRecord>(
      `/api/bulochka/study-hands/${encodeURIComponent(evalKey)}/ask`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    ),

  bulochkaVychitkaPreview: (payload: VychitkaSelectionRequest, signal?: AbortSignal) =>
    requestJson<VychitkaPreviewResponse>('/api/bulochka/vychitka/preview', {
      method: 'POST',
      body: JSON.stringify(payload),
      signal,
    }),

  bulochkaVychitkaStart: (payload: VychitkaSelectionRequest) =>
    requestJson<StartVychitkaResponse>('/api/bulochka/vychitka/start', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  bulochkaVychitkaUploads: (signal?: AbortSignal) =>
    requestJson<{ uploads: BulochkaUploadRecord[] }>('/api/bulochka/vychitka/uploads', {
      signal,
    }),

  bulochkaVychitkaSync: (remoteId: string) =>
    requestJson<BulochkaUploadRecord>(
      `/api/bulochka/vychitka/sync/${encodeURIComponent(remoteId)}`,
      { method: 'POST', body: JSON.stringify({}) }
    ),

  bulochkaVychitkaCabinet: (signal?: AbortSignal) =>
    requestJson<{ cabinet: BulochkaCabinetState | null }>('/api/bulochka/vychitka/cabinet', {
      signal,
    }),

  bulochkaVychitkaSyncCabinet: (payload?: {
    force?: boolean;
    player?: string | null;
    import_missing_hands?: boolean | null;
  }) =>
    requestJson<SyncCabinetResponse>('/api/bulochka/vychitka/sync-cabinet', {
      method: 'POST',
      body: JSON.stringify(payload ?? {}),
    }),

  bulochkaVychitkaMistakes: (
    opts?: {
      scope?: 'cabinet' | 'db';
      hero_player_id?: number | null;
      hero_nick?: string | null;
      alias_id?: number | null;
      cohort_id?: number | null;
      player?: string | null;
      zone?: string;
      topic?: string;
      street?: string;
      only_unreviewed?: boolean;
      only_starred?: boolean;
      limit?: number;
      offset?: number;
    },
    signal?: AbortSignal
  ) =>
    requestJson<ListVychitkaMistakesResponse>(
      `/api/bulochka/vychitka/mistakes${buildQuery({
        scope: opts?.scope,
        hero_player_id: opts?.hero_player_id,
        hero_nick: opts?.hero_nick,
        alias_id: opts?.alias_id,
        cohort_id: opts?.cohort_id,
        player: opts?.player,
        zone: opts?.zone,
        topic: opts?.topic,
        street: opts?.street,
        only_unreviewed: opts?.only_unreviewed ? 'true' : undefined,
        only_starred: opts?.only_starred ? 'true' : undefined,
        limit: opts?.limit,
        offset: opts?.offset,
      })}`,
      { signal }
    ),

  bulochkaVychitkaMark: (payload: {
    hand_uid?: number;
    cabinet_hand_id?: string;
    study_eval_key?: string;
    hero_player_id?: number | null;
    reviewed?: boolean;
    starred?: boolean;
    player?: string | null;
  }) =>
    requestJson<{ updated: boolean }>('/api/bulochka/vychitka/mark', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  bulochkaBadges: (
    handUids: number[],
    heroPlayerId?: number | null,
    signal?: AbortSignal,
    aliasId?: number | null
  ) =>
    requestJson<{ badges: Record<string, BulochkaBadgeRecord> }>('/api/bulochka/badges', {
      method: 'POST',
      body: JSON.stringify({
        hand_uids: handUids,
        hero_player_id: heroPlayerId ?? null,
        alias_id: aliasId ?? null,
      }),
      signal,
    }),

  bulochkaStudyPreview: (payload: StudySetPreviewRequest, signal?: AbortSignal) =>
    requestJson<StudySetPreviewResponse>('/api/bulochka/study-sets/preview', {
      method: 'POST',
      body: JSON.stringify(payload),
      signal,
    }),

  bulochkaStudyStart: (payload: StartStudySetRequest) =>
    requestJson<StartStudySetResponse>('/api/bulochka/study-sets/start', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  bulochkaStudySets: (signal?: AbortSignal) =>
    requestJson<ListStudySetsResponse>('/api/bulochka/study-sets', { signal }),

  bulochkaStudySetDetail: (
    setId: string,
    opts?: { hero_player_id?: number | null; alias_id?: number | null; hero_nick?: string | null },
    signal?: AbortSignal
  ) =>
    requestJson<StudySetDetailResponse>(
      `/api/bulochka/study-sets/${encodeURIComponent(setId)}${buildQuery({
        hero_player_id: opts?.hero_player_id,
        alias_id: opts?.alias_id,
        hero_nick: opts?.hero_nick,
      })}`,
      { signal }
    ),

  bulochkaStudySetCancel: (setId: string) =>
    requestJson<{ cancelled: boolean; set: BulochkaStudySetRecord }>(
      `/api/bulochka/study-sets/${encodeURIComponent(setId)}/cancel`,
      { method: 'POST', body: JSON.stringify({}) }
    ),

  bulochkaStudySetDelete: (setId: string) =>
    requestJson<{ deleted: boolean }>(
      `/api/bulochka/study-sets/${encodeURIComponent(setId)}`,
      { method: 'DELETE' }
    ),

  bulochkaStudyFolders: () =>
    requestJson<StudyFoldersResponse>('/api/bulochka/study-folders'),

  bulochkaCreateStudyFolder: (folder: string) =>
    requestJson<StudyFoldersResponse>('/api/bulochka/study-folders', {
      method: 'POST',
      body: JSON.stringify({ folder }),
    }),

  bulochkaRenameStudyFolder: (oldFolder: string, newFolder: string) =>
    requestJson<StudyFoldersResponse>('/api/bulochka/study-folders', {
      method: 'PUT',
      body: JSON.stringify({ old_folder: oldFolder, new_folder: newFolder }),
    }),

  bulochkaDeleteStudyFolder: (folder: string) =>
    requestJson<StudyFoldersResponse>('/api/bulochka/study-folders', {
      method: 'DELETE',
      body: JSON.stringify({ folder }),
    }),

  bulochkaMoveStudySetFolder: (setId: string, folder: string) =>
    requestJson<{ updated: boolean; set_id: string; folder: string; folders: string[] }>(
      `/api/bulochka/study-sets/${encodeURIComponent(setId)}/folder`,
      { method: 'PATCH', body: JSON.stringify({ folder }) }
    ),

  bulochkaSyncStudySetsCloud: (force = false) =>
    requestJson<CloudStudySyncResponse>('/api/bulochka/study-sets/sync', {
      method: 'POST',
      body: JSON.stringify({ force }),
    }),

  /* Verified Signed Updates (Ed25519 + SHA-256) */
  getUpdateStatus: () => requestJson<UpdateStatusDto>('/api/updates/status'),

  checkForUpdates: () =>
    requestJson<UpdateStatusDto>('/api/updates/check', {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  downloadUpdate: () =>
    requestJson<UpdateStatusDto>('/api/updates/download', {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  launchUpdateInstaller: () =>
    requestJson<UpdateStatusDto>('/api/updates/launch-installer', {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  openUpdatesFolder: () =>
    requestJson<{ opened: boolean; path: string }>('/api/updates/open-folder', {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  setUpdatePreferences: (autoCheckUpdates: boolean) =>
    requestJson<UpdateStatusDto>('/api/updates/preferences', {
      method: 'POST',
      body: JSON.stringify({ auto_check_updates: autoCheckUpdates }),
    }),

  /* Free Community Popup Catalog (bulochka.gg) */
  listPopupCatalog: (
    params?: {
      q?: string;
      game_format?: string;
      table_size?: string;
      sort?: PopupCatalogSort;
      mine?: boolean;
      cursor?: string | null;
      limit?: number;
    },
    signal?: AbortSignal
  ) =>
    requestJson<PopupCatalogListResponse>(
      `/api/popups/catalog${buildQuery({
        q: params?.q?.trim() || undefined,
        game_format: params?.game_format && params.game_format !== 'all' ? params.game_format : undefined,
        table_size: params?.table_size && params.table_size !== 'all' ? params.table_size : undefined,
        sort: params?.sort || undefined,
        mine: params?.mine ? 1 : undefined,
        cursor: params?.cursor || undefined,
        limit: params?.limit,
      })}`,
      { signal }
    ),

  getCatalogPopup: (popupUid: string) =>
    requestJson<PopupCatalogItemResponse>(
      `/api/popups/catalog/${encodeURIComponent(popupUid)}`
    ),

  publishPopupToCatalog: (payload: PopupCatalogPublishRequest) =>
    requestJson<PopupCatalogItemResponse>('/api/popups/catalog', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updateCatalogPopup: (popupUid: string, payload: PopupCatalogUpdateRequest) =>
    requestJson<PopupCatalogItemResponse>(
      `/api/popups/catalog/${encodeURIComponent(popupUid)}`,
      {
        method: 'PUT',
        body: JSON.stringify(payload),
      }
    ),

  deleteCatalogPopup: (popupUid: string) =>
    requestJson<PopupCatalogDeleteResponse>(
      `/api/popups/catalog/${encodeURIComponent(popupUid)}`,
      { method: 'DELETE' }
    ),

  likeCatalogPopup: (popupUid: string, liked: boolean) =>
    requestJson<PopupCatalogLikeResponse>(
      `/api/popups/catalog/${encodeURIComponent(popupUid)}/like`,
      {
        method: 'POST',
        body: JSON.stringify({ liked }),
      }
    ),

  installCatalogPopup: (popupUid: string) =>
    requestJson<PopupCatalogInstallResponse>(
      `/api/popups/catalog/${encodeURIComponent(popupUid)}/install`,
      { method: 'POST', body: JSON.stringify({}) }
    ),
};

export interface HudConfig {
  enabled: boolean;
  hh_dirs: string[];
  popup_id: number | null;
  opacity: number;
  scale: number;
  dynamic_enabled: boolean;
  dynamic_popup_id: number | null;
  dynamic_min_hands: number;
  dynamic_hide_folded: boolean;
  /** Database the HUD reads; `null` = the active database of the main window. */
  db_path?: string | null;
}

/** One cell of a dynamic HUD table (hidden rows / columns already removed). */
export interface HudDynCell {
  row: number;
  col: number;
  col_span: number;
  text: string;
  fg?: string;
  bg?: string;
  font_size?: number;
  bold: boolean;
  opps?: number;
}

export interface HudDynPanel {
  page: string;
  /** Stable id of the table within the popup (page title + table index). */
  key: string;
  rows: number;
  cols: number;
  background?: string;
  cells: HudDynCell[];
}

export interface HudDynSeat {
  name: string;
  seat_no: number;
  position: string;
  folded: boolean;
  panels: HudDynPanel[];
}

export interface HudDynResponse {
  active: boolean;
  reason?: string;
  hand_id?: string;
  street: number;
  finished: boolean;
  seats: HudDynSeat[];
  /** Pasha's exploit line reached against a fish (heads-up postflop). */
  line?: HudLineHint;
}

export interface HudLineHint {
  name: string;
  seat_no: number;
  hero_line: string;
  villain_line: string;
  size: string;
  street: string;
  three_bet_pot: boolean;
  no?: number;
  note: string;
}

export type PlayerNoteColor = 'red' | 'orange' | 'yellow' | 'green' | 'blue' | 'purple';

export interface PlayerNote {
  color?: PlayerNoteColor;
  text: string;
  updated_at: number;
}

export interface HudSeatStats {
  hands: number;
  vpip: number | null;
  pfr: number | null;
  three_bet: number | null;
  wtsd: number | null;
  wwsf: number | null;
  wsd: number | null;
  bb_per_100: number | null;
  /** Postflop aggression frequency, once computed on the server (fish only). */
  afq?: number | null;
  /** Opponent type (from 100 hands): see `classify_archetype` on the server. */
  archetype?: HudArchetype | null;
}

/** One frequency stat of the HUD hover card; `pct` is null without opportunities. */
export interface HudDetailStat {
  pct: number | null;
  opps: number;
}

/** Extra stats for the HUD hover card (`POST /api/hud/player-detail`). */
export interface HudPlayerDetail {
  player_id: number;
  fold_to_3bet: HudDetailStat;
  cbet: HudDetailStat;
  fold_to_cbet: HudDetailStat;
  steal: HudDetailStat;
  check_raise: HudDetailStat;
  donk: HudDetailStat;
  four_bet: HudDetailStat;
  /** Made a 3-bet as first action, faced a 4-bet, folded (FOLD_TO_4BET). */
  fold_to_4bet: HudDetailStat;
  /** Open-raise from the button (RFI BTN). */
  btn_steal: HudDetailStat;
  /** BB against a button open with no callers. */
  bb_fold_vs_btn: HudDetailStat;
  bb_3bet_vs_btn: HudDetailStat;
  /** Preflop against the active GTO template (empty without one). */
  gto?: GtoGroupSummary[];
}

/* GTO preflop templates (.fbrange2) and deviation reports */
export type GtoStyle = 'nit' | 'passive' | 'gto' | 'aggro' | 'super_aggro' | 'low';
export type GtoGroup = 'open' | 'vs_open' | 'vs_3bet' | 'other';
/** `gto`: solver pack (6-max cash); `chart`: hand-drawn charts (e.g. MTT). Missing: `gto`. */
export type GtoTemplateKind = 'gto' | 'chart';
/** Groups of a chart template report (the pack's scenarios). */
export type GtoChartGroup = 'rfi' | 'iso' | 'bb_def' | 'bvb' | 'vs_open' | 'squeeze' | 'vs_3bet';
export type GtoChartStage = 'early' | 'late' | 'prebubble';
export type GtoChartVillain = 'reg' | 'fish';

/** Tournament formats of a chart report: all, regular MTT, or bounty (PKO and mystery bounty). */
export type GtoChartFormats = 'all' | 'mtt' | 'bounty';

export interface GtoChartParams {
  stage: GtoChartStage;
  villain: GtoChartVillain;
  formats: GtoChartFormats;
}

/** The spot of a chart, read from the pack's folders and the chart name. */
export interface GtoChartSpot {
  scenario: 'rfi' | 'iso' | 'bb_def' | 'vs_open' | 'squeeze' | 'vs_3bet' | 'bvb_limp' | 'bvb_raise';
  group: GtoChartGroup;
  heroes: string[];
  villains: string[];
  callers: string[];
  /** Stack as the pack writes it: point (from = to) or range (`to` null: "+"). */
  stack_from: number;
  stack_to: number | null;
  stack_point: boolean;
  /** Effective stacks (bb) the chart covers; `stack_hi` exclusive, null: no limit. */
  stack_lo: number;
  stack_hi: number | null;
  stage: GtoChartStage | null;
  opp: GtoChartVillain | null;
  open_min: number | null;
  open_max: number | null;
  section: string;
  /** The pack's colour of each action ('' for the unpainted rest). */
  colors: string[];
}

export interface GtoGroupSummary {
  group: GtoGroup;
  n: number;
  raise_pct: number;
  gto_raise_pct: number;
  fold_pct: number;
  gto_fold_pct: number;
  style: GtoStyle;
  /** Chart templates: decisions with known cards and those of them not by the chart. */
  judged?: number;
  off_chart?: number;
}

export interface GtoTemplateMeta {
  id: string;
  name: string;
  source_file: string;
  imported_at: number;
  nodes: number;
  kind?: GtoTemplateKind;
}

export interface GtoTemplatesResponse {
  active: string | null;
  /** The GTO template the HUD uses (never a chart template). */
  hud_active?: string | null;
  templates: GtoTemplateMeta[];
  /** Only after an import: what was imported and the charts that could not be read. */
  imported?: { id: string; kind: GtoTemplateKind; nodes: number; unrecognized: string[] };
}

export interface GtoHandData {
  w: number;
  f: number[];
  ev: number[];
}

export interface GtoNodeData {
  key: string;
  path: string;
  name: string;
  hero: string;
  line: string;
  actions: string[];
  kinds: string[];
  sizes: (number | null)[];
  mix: number[];
  reach: number;
  hands: Record<string, GtoHandData>;
  /** Chart templates only. */
  chart?: GtoChartSpot;
}

export interface GtoTemplateData {
  id: string;
  name: string;
  source_file: string;
  imported_at: number;
  kind?: GtoTemplateKind;
  nodes: GtoNodeData[];
  /** Chart templates: stages and villain types the pack has charts for. */
  stages?: GtoChartStage[];
  villains?: GtoChartVillain[];
  unrecognized?: string[];
}

export interface GtoHandRow {
  /** Count per template action, then `other`. */
  cnt: number[];
  ev_loss: number;
  /** Sum of the hands' all-in adjusted results (bb); mean = ev_bb / count. */
  ev_bb: number;
  /** Chart templates: decisions not by the chart. */
  off_chart?: number;
}

export interface GtoNodeReport {
  key: string;
  path: string;
  name: string;
  hero: string;
  group: GtoGroup;
  actions: string[];
  kinds: string[];
  gto_mix: number[];
  gto_sizes: (number | null)[];
  n: number;
  /** % per template action, then `other`. */
  player_mix: number[];
  style: GtoStyle;
  avg_size_bb: number | null;
  known: number;
  ev_loss: number;
  hands: Record<string, GtoHandRow>;
  /** Chart templates. */
  spot?: GtoChartSpot;
  judged?: number;
  off_chart?: number;
  off_chart_pct?: number;
  /** Chart templates: key of the template node; the row `key` can be `node key@seat`. */
  chart_key?: string;
  /** Chart templates: the seat the chart is drawn for when `hero` is another seat judged by it. */
  chart_hero?: string;
}

export interface GtoLeakRow {
  key: string;
  spot: string;
  hand: string;
  n: number;
  played: string;
  gto_freq: number;
  ev_loss: number;
  /** Chart templates: how many of the `n` decisions were not by the chart. */
  off_chart?: number;
  /** Chart templates: key of the template node (`key` is the report row). */
  chart_key?: string;
}

export interface GtoReport {
  template_id: string;
  template_name: string;
  subject_label: string;
  hands_scanned: number;
  hands_matched: number;
  decisions: number;
  off_template: number;
  skipped: Record<string, number>;
  ev_loss_total: number;
  nodes: GtoNodeReport[];
  groups: GtoGroupSummary[];
  leaks: GtoLeakRow[];
  eval_ms: number;
  template_kind?: GtoTemplateKind;
  /** Chart templates. */
  judged_total?: number;
  off_chart_total?: number;
  off_reasons?: Record<string, number>;
  stage?: GtoChartStage;
  villain?: GtoChartVillain;
  /** Chart templates: the format switch and hands by format class (`mtt`, `bounty`, `other`). */
  formats?: GtoChartFormats;
  formats_n?: Record<string, number>;
}

export type HudArchetype =
  | 'maniac'
  | 'passive_phone'
  | 'aggro_phone'
  | 'passive_folder'
  | 'aggro_folder'
  | 'lag'
  | 'tag'
  | 'nit'
  | 'tight_passive';

export interface HudSeat {
  seat_no: number;
  name: string;
  stack_bb: number | null;
  is_hero: boolean;
  is_button: boolean;
  anonymous: boolean;
  /** `stats` cover only the current sitting at this seat (incognito tables). */
  sitting_stats?: boolean;
  player_id: number | null;
  stats: HudSeatStats | null;
}

export interface HudTableResponse {
  found: boolean;
  reason: string | null;
  room: string;
  table_name: string;
  hand_id: string | null;
  table_max: number;
  button_seat: number;
  hero_seat: number | null;
  anonymous_table: boolean;
  file_name: string | null;
  file_age_secs: number | null;
  seats: HudSeat[];
}
