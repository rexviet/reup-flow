/**
 * Wire types, mirrored byte-for-byte off the real API mappers -- NOT
 * guessed. Source of truth:
 *   services/downloader/src/jobs/jobs.mapper.ts   (JobResponse / JobDetailResponse)
 *   services/downloader/src/cookie/cookie.service.ts (CookieStatus)
 *   services/downloader/src/db/jobs.repository.ts (CANCELLABLE_STATUSES / RETRYABLE_STATUSES)
 *
 * `total_videos` is `number | null` on purpose (see JobResponse there): it is
 * NULL until the enumerate lane finishes at least one full pass
 * (`finishEnumerate` in jobs.repository.ts). Any fixture or mock in this
 * package that always fills it in with a number is testing an easier world
 * than the real API -- see phase-08 instructions §"Bài học đã trả giá".
 */
export interface JobResponse {
  job_id: string;
  sec_user_id: string;
  status: JobStatus;
  total_videos: number | null;
  enumerated_count: number;
  downloaded_count: number;
  failed_count: number;
  max_cursor: number;
  error: string | null;
  created_at: string;
  updated_at: string;
}

export interface JobDetailResponse extends JobResponse {
  profile_video_counts: Record<string, number>;
}

/**
 * `videos.status` / `jobs.status` are plain `text` columns on the backend
 * (db/schema.ts's deliberate choice -- new statuses were still being
 * discovered through phases 4-7), so this is documentation, not a runtime
 * enum the API enforces. Treat any string not in this list as "unknown" in
 * the UI rather than crashing.
 */
export type JobStatus =
  | 'pending'
  | 'enumerating'
  | 'downloading'
  | 'blocked'
  | 'failed'
  | 'cancelled'
  | 'completed';

/**
 * jobs.repository.ts's CANCELLABLE_STATUSES, copied here so the UI can grey
 * out a Cancel button before round-tripping to the API for a 409. This is a
 * UI convenience only -- the backend re-checks and is the actual authority;
 * if this list drifts from jobs.repository.ts the worst case is a stale
 * button state, not a wrong cancellation.
 */
export const CANCELLABLE_STATUSES: readonly JobStatus[] = ['pending', 'enumerating', 'downloading', 'blocked'];

/** jobs.repository.ts's RETRYABLE_STATUSES, same caveat as above. */
export const RETRYABLE_STATUSES: readonly JobStatus[] = ['blocked', 'failed', 'cancelled'];

export interface JobListResponse {
  items: JobResponse[];
  total: number;
  limit: number;
  offset: number;
}

/** cookie.service.ts's CookieStatus, returned by GET /internal/cookie/status. */
export interface CookieStatus {
  present: boolean;
  age_seconds: number | null;
  last_ok_at: string | null;
}

/**
 * `GET/POST /api/dashboard/*`. Source of truth:
 *   services/downloader/src/dashboard/{dashboard.service,dashboard.stage,dashboard.health,dashboard.actions,dashboard.media}.ts
 * Vietnamese strings (attention reasons, health reasons, skip reasons) are built by the server and shown as is.
 */
export const STAGES = [
  'download_queued',
  'downloading',
  'download_failed',
  'held',
  'queued',
  'localizing',
  'dispatch_failed',
  'run_failed',
  'skipped',
  'awaiting_review',
  'returned',
  'render_queued',
  'rendering',
  'render_failed',
  'rendered',
  'published',
] as const;
export type Stage = (typeof STAGES)[number];

export type LocalizingStep = 'prepare' | 'translate' | 'dub' | 'review' | 'unknown';

export interface DashboardSources {
  postgres: 'ok' | 'down';
  temporal: 'ok' | 'down';
}

export interface AttentionItem {
  code: string;
  reason: string;
  action: string;
}

export interface VideoListItem {
  aweme_id: string;
  sec_user_id: string;
  channel: string | null;
  desc: string | null;
  create_time: string;
  duration_ms: number | null;
  current_gen: number | null;
  stage: Stage;
  step?: LocalizingStep;
  unknown?: boolean;
  outbox_state: string | null;
  run_status: string | null;
  stage_since: string | null;
  updated_at: string | null;
  /** Revision of the review project being looked at; `approve` must send exactly this. */
  revision: string | null;
  mismatch_count: number | null;
  attention: AttentionItem[];
  collection: VideoCollectionRef;
  /** Episode number inside a 合集; null outside one. */
  mix_episode: number | null;
}

export interface VideoListResponse {
  items: VideoListItem[];
  total: number;
  counts_by_stage: Record<Stage, number>;
  sources: DashboardSources;
}

export interface VideoListQuery {
  stage?: Stage;
  channel?: string;
  q?: string;
  from?: string;
  to?: string;
  attention?: boolean;
  /** A collection id. */
  collection?: string;
  limit?: number;
  offset?: number;
}

export interface ChannelItem {
  sec_user_id: string;
  nickname: string | null;
  auto_localize: boolean;
  /** Polled for new videos; each new one becomes a notification. */
  followed: boolean;
  last_synced_at: string | null;
  latest_job: {
    id: string;
    status: string;
    created_at: string;
    total_videos: number | null;
    downloaded_count: number;
    failed_count: number;
    error: string | null;
  } | null;
  total: number;
  counts_by_stage: Record<Stage, number>;
}

/**
 * `GET /api/notifications` (services/downloader/src/notifications/notifications.service.ts).
 * `video` refs an aweme id, `channel` a sec_user_id, `external` an https douyin.com URL.
 */
export type NotificationTargetType = 'video' | 'channel' | 'external';

export interface NotificationItem {
  id: string;
  kind: string;
  title: string;
  body: string;
  target: { type: NotificationTargetType | (string & {}); ref: string };
  created_at: string;
  read_at: string | null;
  resolved_at: string | null;
}

export interface NotificationsPage {
  items: NotificationItem[];
  /** Every unread notification, not only the ones on this page. */
  unread_count: number;
  /** Pass back as `before` for the next, older page; null on the last page. */
  next_cursor: string | null;
  /** Database clock when the page was read: what read-all must send back. */
  as_of: string;
}

export interface ChannelListResponse {
  items: ChannelItem[];
  sources: DashboardSources;
}

/** `GET`/`PUT /api/dashboard/auto-queue` (services/downloader/src/dashboard/auto-queue.controller.ts). */
export interface AutoQueueStatus {
  enabled: boolean;
  updated_at: string;
  in_flight: { aweme_id: string; generation: number; released_at: string } | null;
  held: number;
}

export type HealthState = 'ok' | 'degraded' | 'down' | 'unknown';
export interface HealthItem {
  status: HealthState;
  reason: string;
  pollers?: number;
}
/** GET /api/dashboard/render-cost: every number is null when Postgres is down. */
export interface RenderCostReport {
  videos: number | null;
  duration_ms: number | null;
  /** Every LLM request of the rendered videos, reruns included. */
  llm_cost_usd: number | null;
  /** null until something is rendered. */
  usd_per_minute: number | null;
  sources: { postgres: 'ok' | 'down' };
}

export interface HealthReport {
  generatedAt: string;
  postgres: HealthItem;
  redis: HealthItem;
  cookie: HealthItem;
  temporal: HealthItem;
  minio: HealthItem;
  voicestudio: HealthItem;
  queues: Record<'stt' | 'tts' | 'ingest' | 'media' | 'render' | 'llm' | 'io' | 'workflows', HealthItem>;
  host_worker: HealthItem;
  disk: HealthItem;
  /** Every machine that writes a heartbeat (dashboard.health.ts `hostWorkerViews`). */
  host_workers: HostWorkerView[];
}

export type OutdatedReason = 'no_version' | 'protocol' | 'version';

export interface HostWorkerView {
  name: string;
  alive: boolean;
  seen_at: string;
  /** Short git commit; `null` when the worker's code predates version reporting, `'unknown'` when git failed. */
  code_version: string | null;
  protocol: number | null;
  current: { aweme_id: string; generation: number | null; progress: string | null } | null;
  outdated: boolean;
  outdated_reason: OutdatedReason | null;
  /** The Mac review worker's code version, the one every machine should run. */
  latest_code_version: string | null;
}

export interface TimelineStep {
  id: string;
  activity: string;
  agentId: string;
  state: 'running' | 'retrying' | 'done' | 'failed' | 'cancelled';
  startedAt: string;
  endedAt?: string;
  attempt?: number;
  step: LocalizingStep;
}

export interface ReviewStatusView {
  generation: number;
  revision: string | null;
  cueCount: number | null;
  mismatchCount: number | null;
  dirty: boolean | null;
  checkedAt: string;
}

export interface RenderView {
  state: string;
  approved_revision: string;
  attempts: number;
  error: string | null;
  rendered_at: string | null;
  final_ready: boolean;
  srt_ready: boolean;
}

export interface PublicationView {
  generation: number;
  state: string;
  platform: string | null;
  postUrl: string | null;
  note: string | null;
  updatedAt: string;
}

export interface DecisionView {
  generation: number;
  decision: string;
  approvedRevision: string | null;
  confirmMismatch: boolean;
  note: string | null;
  decidedAt: string;
}

export interface GenerationView {
  generation: number;
  is_current: boolean;
  run: { status: string; updated_at: string; workflow_id: string; review_rounds: number; has_project: boolean } | null;
  open_workflow: boolean;
  decision: DecisionView | null;
  render: RenderView | null;
  publication: PublicationView | null;
  review_status: ReviewStatusView | null;
  llm_cost_usd: number;
}

export interface VideoDetailResponse {
  /** `null` when Postgres could not be read; `sources` says why. */
  video: {
    aweme_id: string;
    desc: string | null;
    create_time: string;
    duration_ms: number | null;
    download_status: string;
    download_attempts: number;
    download_error: string | null;
    mix_episode: number | null;
  } | null;
  collection?: VideoCollectionRef;
  channel?: { sec_user_id: string; nickname: string | null; auto_localize: boolean };
  current_gen?: number | null;
  stage?: Stage;
  step?: LocalizingStep;
  unknown?: boolean;
  attention?: AttentionItem[];
  generations?: GenerationView[];
  timeline?: TimelineStep[] | null;
  /** Reviewer verdict as the pipeline stored it; shape is the Reviewer's, shown loosely. */
  verdict?: unknown;
  llm_cost?: { total_usd: number; by_stage: Array<{ stage: string; calls: number; cost_usd: number }> };
  review_status?: ReviewStatusView | null;
  decision?: DecisionView | null;
  render?: RenderView | null;
  publication?: PublicationView | null;
  studio_request?: { generation: number; state: string; error: string | null; requestedAt: string; handledAt: string | null } | null;
  /** The newest save-to-folder request; null when the video was never saved. */
  folder_export?: FolderExportView | null;
  dashboard_actions?: Array<{ id: number; action: string; detail: unknown; created_at: string }>;
  sources: DashboardSources;
}

/**
 * A save-to-folder request as the Mac worker left it (services/localization/src/localization/
 * review_worker/folder_exports.py). `files` are relative to the Mac export root and `error` is a
 * fixed sentence, so neither carries a path of the Mac.
 */
export interface FolderExportView {
  generation: number;
  state: 'pending' | 'exporting' | 'done' | 'failed';
  target_subdir: string;
  file_stem: string;
  files: string[] | null;
  error: string | null;
  requested_at: string;
  handled_at: string | null;
}

export type DashboardActionName =
  | 'localize'
  | 'retry_download'
  | 'resume'
  | 'bypass_skip'
  | 'rerun'
  | 'approve'
  | 'return'
  | 'rerender'
  | 'mark_published'
  | 'mark_unpublished'
  | 'open_studio'
  | 'save_to_folder';

export interface ActionRequest {
  action: DashboardActionName;
  aweme_ids: string[];
  note?: string;
  post_url?: string;
  platform?: string;
  revision?: string;
  generation?: number;
  confirm_mismatch?: boolean;
}

export interface ActionResult {
  done: string[];
  skipped: Array<{ aweme_id: string; reason: string }>;
}

/**
 * `thumb` is the still of the source video: one per video, asked for a page at a time (`getThumbLinks`).
 * `product_cover` is a Douyin candidate's cover saved while matching; `GET /api/products/matches/:id`
 * signs it into each candidate's `cover_url`.
 */
export type MediaKind = 'source' | 'final' | 'srt' | 'poster' | 'thumb' | 'product_cover';
export interface MediaLink {
  kind: MediaKind;
  available: boolean;
  url?: string;
  expires_at?: string;
  /** Set by the server for a file that predates generations (the old `output/<aweme>.mp4`). */
  note?: string;
}

/**
 * One link of `POST /api/dashboard/media-links/batch`: signed without checking the file exists
 * (a thumbnail not made yet answers 404). `expires_at` is rounded to a 10-minute window, so the
 * URL stays the same, and cacheable, until then.
 */
export interface BatchMediaLink {
  aweme_id: string;
  kind: 'thumb';
  available: true;
  url: string;
  expires_at: string;
}

/**
 * `/api/collections`. Source of truth: services/downloader/src/collections/{collections.service,collections.schemas}.ts
 * and `PATCH /api/dashboard/videos/collection` in dashboard.actions.controller.ts.
 */
/** `product` is one Shopee product's own collection, made when its first Douyin video is approved. */
export type CollectionKind = 'channel' | 'mix' | 'manual' | 'product';

/** The collection a video sits in, as the dashboard list and detail return it. */
export interface VideoCollectionRef {
  id: string;
  name: string;
  kind: CollectionKind;
}

/** Every setting may be null, which means "use the shared default". */
export interface CollectionSettings {
  /** Background-music volume, whole % 10 to 200 of the automatic balance; null = 100. */
  bgm_volume_pct: number | null;
  /** Original voice under the dub, whole % 0 to 100 of the dub's loudness; null = the default (25). */
  original_voice_pct: number | null;
  /** `#rrggbb`; the server stores it lower case. */
  caption_text_color: string | null;
  cover_color: string | null;
  /** Whole percentage 0–100. */
  cover_opacity_pct: number | null;
  /** Shift of the cover box centre, whole % of frame height, −50 to 50 (positive = down); null = automatic. */
  cover_offset_pct: number | null;
  /** Cover box width, whole % of frame width, 20 to 100, centred; null = automatic. */
  cover_width_pct: number | null;
  /** Cover box height, whole % of frame height, 3 to 50; null = automatic. */
  cover_height_pct: number | null;
  /** Caption font size, whole % of frame height, 1 to 10; null = the default size. */
  caption_size_pct: number | null;
  /** Final render speed, whole % of the reviewed project, 50 to 300 (150 = 1.5x faster); null = 100. */
  render_speed_pct: number | null;
  /** A folder relative to the export root on the Mac. */
  save_subdir: string | null;
}

export interface CollectionItem extends CollectionSettings {
  id: string;
  kind: CollectionKind;
  external_id: string | null;
  name: string;
  channel: { sec_user_id: string; nickname: string | null } | null;
  video_count: number;
  created_at: string;
  updated_at: string;
}

export interface CollectionListResponse {
  items: CollectionItem[];
}

/** `GET /api/collections/:id/cover-preview`. Source of truth: services/downloader/src/collections/cover-preview.ts. */
export interface CoverPreview {
  aweme_id: string;
  generation: number;
  /** Frame size of the review project, in pixels. */
  width: number;
  height: number;
  /** The source subtitle band, in pixels; null when none was found. */
  source_region: { x: number; y: number; w: number; h: number } | null;
  /** A moment of the source video that shows its subtitles. */
  sample_ms: number;
  /** Short-lived signed link to the source video, already prefixed with the API base; null when it cannot be served. */
  source_url: string | null;
}

export type CreateCollectionBody = { name: string; sec_user_id?: string } & Partial<CollectionSettings>;
export type UpdateCollectionBody = { name?: string } & Partial<CollectionSettings>;

export interface GlossaryTerm {
  term_zh: string;
  term_vi: string;
  note: string | null;
  /** `dashboard` for a term a person set, `agent` for one the Localizer wrote. */
  source: 'dashboard' | 'agent';
  /** The video the agent learnt the term from; null for a dashboard term. */
  source_aweme_id: string | null;
  created_at: string;
}

export interface GlossaryResponse {
  items: GlossaryTerm[];
}

/** A watermark image of a collection: a region cut from a frame of one of its videos. */
export interface CollectionWatermark {
  id: string;
  /** The PNG, behind the API key: fetch it with `getWatermarkImage`, not as an `<img src>`. */
  image_url: string;
  image_sha256: string;
  /** Size of the frame it was cut from, in pixels. */
  frame_width: number;
  frame_height: number;
  /** Where it was cut; all four null for an uploaded file. */
  aweme_id: string | null;
  time_ms: number | null;
  x: number | null;
  y: number | null;
  w: number;
  h: number;
  created_at: string;
}

export interface CollectionWatermarkListResponse {
  items: CollectionWatermark[];
}

/**
 * What is sent with a PNG of `w`×`h`: the frame it belongs to, and for a region cut on the
 * dashboard where it was cut. An uploaded file leaves the four cut fields out.
 */
export interface WatermarkMeta {
  frame_width: number;
  frame_height: number;
  w: number;
  h: number;
  aweme_id?: string;
  time_ms?: number;
  x?: number;
  y?: number;
}

/**
 * `/api/products`. Source of truth: services/downloader/src/products/{products.controller,suggestions,
 * matches.service,products.schemas}.ts.
 */
export interface MarketSummary {
  total_products: number | null;
  total_shops: number | null;
  hhi: number | null;
  blue_ocean_score: number | null;
  /** Share of the niche addlivetag tracked over the last 30 days (0–1). */
  coverage: number | null;
}

export interface ProductSuggestion {
  item_id: string;
  shop_id: string | null;
  name: string;
  shop_name: string | null;
  image_url: string | null;
  link: string | null;
  cat_id: number | null;
  rating: number | null;
  price: number;
  sold30d: number;
  /** null when not trusted (fewer than 7 tracked days) or not reported. */
  growth: number | null;
  days_tracked: number | null;
  commission_rate: number;
  commission_per_order: number;
  /** log1p(sold30d) × commission_per_order × (growth_factor ?? 1). */
  score: number;
  score_parts: { sales_factor: number; commission_per_order: number; growth_factor: number | null };
}

export interface SuggestionsResponse {
  market: MarketSummary;
  suggestions: ProductSuggestion[];
}

export interface SuggestionsQuery {
  q: string;
  price_min?: number;
  price_max?: number;
  limit?: number;
}

/** `POST /api/products/lookup`. */
export interface ProductInfo {
  item_id: string;
  shop_id: string | null;
  name: string;
  category: string | null;
  price: number | null;
  image_url: string | null;
  link: string | null;
  sales: number | null;
  rating: number | null;
  commission: number | null;
  commission_rate: number | null;
}

/** `POST /api/products/matches`: `image_url` must be a Shopee image, `link` an https URL. */
export interface CreateMatchBody {
  item_id: string;
  shop_id?: string | null;
  name: string;
  category?: string;
  price?: number;
  image_url: string;
  link?: string;
}

export type MatchState = 'pending' | 'running' | 'done' | 'failed';

export interface MatchProduct {
  name?: string;
  category?: string | null;
  price?: number | null;
  image_url?: string;
  link?: string | null;
}

export interface ProductMatch {
  id: string;
  item_id: string;
  shop_id: string | null;
  product: MatchProduct;
  state: MatchState;
  attempts: number;
  error: string | null;
  queries: string[] | null;
  tokens: { brand: string[]; model: string[] } | null;
  crop: { query: string | null; boxes: number; top_score: number | null; fallback: boolean } | null;
  collection_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface MatchCandidate {
  aweme_id: string;
  rank: number;
  score: number;
  /** 2 = a model token in the caption, 1 = only a brand token, 0 = neither. Ranks before `image_score`. */
  text_tier: number;
  /** SigLIP cosine between the cover and the product crop; null when the cover could not be read. */
  image_score: number | null;
  matched_tokens: string[];
  desc: string;
  duration_s: number | null;
  likes: number | null;
  author: string;
  query: string;
  url: string;
  cover_url: string | null;
  cover_expires_at: string | null;
  approved_at: string | null;
}

export interface MatchDetail extends ProductMatch {
  candidates: MatchCandidate[];
}

export interface ApproveResult {
  collection_id: string;
  results: Array<{ aweme_id: string; status?: string; error?: string; http_status?: number }>;
}

// ---- outfit tool (services/downloader/src/outfit) ----

export type OutfitJobKind = 'image' | 'video' | 'frame' | 'concat';
export type OutfitJobState = 'pending' | 'running' | 'done' | 'failed' | 'cancelled';
export type OutfitTransition = 'cut' | 'flash';

export type OutfitInputNodeType = 'character' | 'outfit' | 'background';
export type OutfitWorkNodeType = 'image' | 'video' | 'frame' | 'concat';
export type OutfitNodeType = OutfitInputNodeType | OutfitWorkNodeType;
/** The input slots of a node (outfit-graph.ts SLOT_RULES). */
export type OutfitSlot = 'subject' | 'outfit' | 'background' | 'image' | 'video' | 'clip';

/** What ffprobe measured on the output, plus the server's mime type. */
export interface OutfitOutputMeta {
  width?: number;
  height?: number;
  duration?: number;
  fps?: number;
  mime?: string;
}

/**
 * One generation or ffmpeg run of a node. `input` is frozen at enqueue time: `inputs` are
 * storage keys (an upload is `outfit/<project>/uploads/<node>.<ext>`, an output
 * `outfit/<project>/<job>/<upload>/output.<ext>`, so each names the node or job it came from),
 * a join adds `clips` and `transition`.
 */
export interface OutfitJob {
  id: string;
  project_id: string;
  node_id: string;
  kind: OutfitJobKind;
  provider: string | null;
  input: {
    prompt?: string;
    inputs?: string[];
    seconds?: number;
    size?: string;
    clips?: Array<{ video_key: string; cut_seconds: number | null }>;
    transition?: OutfitTransition;
  };
  state: OutfitJobState;
  attempts: number;
  output_meta: OutfitOutputMeta | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}

/** One node of the canvas. `output_job_id` is the variant it passes downstream (a frame node: its frame). */
export interface OutfitNode {
  id: string;
  type: OutfitNodeType;
  x: number;
  y: number;
  prompt: string | null;
  cut_seconds: number | null;
  transition: OutfitTransition | null;
  output_job_id: string | null;
  created_at: string;
  updated_at: string;
}

/** A wire into one input slot; `position` orders a join's clips (0 elsewhere). */
export interface OutfitEdge {
  id: string;
  source_id: string;
  target_id: string;
  slot: OutfitSlot;
  position: number;
}

export interface OutfitProjectFields {
  id: string;
  name: string;
  image_provider: string;
  video_provider: string;
  video_seconds: number;
  video_size: string;
  created_at: string;
  updated_at: string;
}

export interface OutfitProject extends OutfitProjectFields {
  nodes: OutfitNode[];
  edges: OutfitEdge[];
  /** Every job of every node, newest first. */
  jobs: OutfitJob[];
}

export interface OutfitProjectSummary {
  id: string;
  name: string;
  node_count: number;
  created_at: string;
  updated_at: string;
}

export type OutfitPatch = Partial<Pick<OutfitProjectFields, 'name' | 'image_provider' | 'video_provider'>>;

/** None of these resets anything. */
export type OutfitNodePatch = Partial<Pick<OutfitNode, 'x' | 'y' | 'prompt' | 'transition'>>;

/** What a downstream reset cleared on one node, upstream first. */
export interface OutfitResetEntry {
  node_id: string;
  /** `output`: the chosen variant (a frame node's frame); `cut`: a frame node's cut. */
  cleared: Array<'output' | 'cut'>;
  cancelled_job_ids: string[];
}

export interface OutfitNodeResult {
  node: OutfitNode;
  reset: OutfitResetEntry[];
}

export interface OutfitEdgeResult {
  edge: OutfitEdge;
  reset: OutfitResetEntry[];
}

export interface OutfitDeleteResult {
  deleted: boolean;
  files?: number;
  reset: OutfitResetEntry[];
}

export interface OutfitClipsResult {
  edges: OutfitEdge[];
  reset: OutfitResetEntry[];
}

export interface OutfitRunResult {
  job: OutfitJob;
  reset: OutfitResetEntry[];
}

export interface OutfitAcceptResult {
  job: OutfitJob;
  node: OutfitNode;
  reset: OutfitResetEntry[];
}

export interface OutfitCutResult {
  node: OutfitNode;
  frame_job: OutfitJob | null;
  reset: OutfitResetEntry[];
}

/** The default prompts by name (default-prompts.ts); a node's "Prompt mặc định" picks one for its wiring. */
export type OutfitPromptName = 'start_original' | 'start_original_bg' | 'start' | 'start_bg' | 'swap' | 'swap_bg' | 'dance' | 'dance_bg';
export type OutfitPromptDefaults = Record<OutfitPromptName, string>;

/** A job's output by job id; an uploaded image by its input node's id. */
export interface OutfitMediaRequest {
  kind: 'outfit_job' | 'outfit_upload';
  id: string;
}

export interface OutfitMediaLink extends OutfitMediaRequest {
  available: boolean;
  url?: string;
  expires_at?: string;
}
