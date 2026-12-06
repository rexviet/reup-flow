import type {
  ActionRequest,
  ApproveResult,
  ActionResult,
  AutoQueueStatus,
  BatchMediaLink,
  ChannelListResponse,
  CollectionItem,
  CollectionListResponse,
  CollectionWatermark,
  CollectionWatermarkListResponse,
  RenderCostReport,
  SuggestionsQuery,
  SuggestionsResponse,
  CookieStatus,
  CoverPreview,
  CreateCollectionBody,
  CreateMatchBody,
  GlossaryResponse,
  GlossaryTerm,
  HealthReport,
  JobListResponse,
  JobResponse,
  MediaKind,
  MatchDetail,
  NotificationsPage,
  MediaLink,
  OutfitAcceptResult,
  OutfitClipsResult,
  OutfitCutResult,
  OutfitDeleteResult,
  OutfitEdgeResult,
  OutfitInputNodeType,
  OutfitJob,
  OutfitMediaLink,
  OutfitMediaRequest,
  OutfitNodePatch,
  OutfitNodeResult,
  OutfitPatch,
  OutfitProject,
  OutfitProjectFields,
  OutfitProjectSummary,
  OutfitPromptDefaults,
  OutfitRunResult,
  OutfitSlot,
  OutfitWorkNodeType,
  ProductInfo,
  ProductMatch,
  UpdateCollectionBody,
  VideoDetailResponse,
  VideoListQuery,
  VideoListResponse,
  WatermarkMeta,
} from './types';

/**
 * Thin fetch wrapper for the downloader API (services/downloader).
 *
 * `X-Api-Key` header name matches `API_KEY_HEADER` in
 * services/downloader/src/auth/api-key.guard.ts verbatim -- every route in
 * that service is behind the global `ApiKeyGuard`, `/internal/*` included.
 */

export class ApiError extends Error {
  /**
   * Each message of the response. A 400 from the zod pipe lists one `<field>: <message>`
   * per issue (zod-validation.pipe.ts); a form shows each beside the field it names.
   */
  public readonly messages: string[];

  constructor(
    public readonly status: number,
    message: string,
    messages: string[] = [message],
  ) {
    super(message);
    this.name = 'ApiError';
    this.messages = messages;
  }
}

/** Empty (the default build) means same origin: every request goes through the web nginx. */
export function baseUrl(): string {
  return (import.meta.env.VITE_API_BASE_URL ?? '').replace(/\/$/, '');
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${baseUrl()}${path}`, {
    ...init,
    headers: {
      'X-Api-Key': import.meta.env.VITE_API_KEY,
      // A FormData body gets its multipart boundary from the browser.
      ...(init?.body && !(init.body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
      ...init?.headers,
    },
  });

  if (!res.ok) {
    // Server error bodies are `{ message: string }` (Nest's default
    // exception filter) for every 4xx/5xx this API raises -- see
    // jobs.controller.ts's mapParserError and the various
    // BadRequestException/ConflictException/NotFoundException throws across
    // jobs.controller.ts and cookie.controller.ts. Fall back to the status
    // text if the body isn't JSON (a proxy error page, a dead upstream).
    // A validation 400 carries a list of messages instead (zod-validation.pipe.ts).
    let messages = [res.statusText];
    try {
      const body = (await res.json()) as { message?: unknown };
      if (typeof body.message === 'string') messages = [body.message];
      else if (Array.isArray(body.message) && body.message.length > 0 && body.message.every((m) => typeof m === 'string')) {
        messages = body.message as string[];
      }
    } catch {
      // not JSON -- keep statusText
    }
    throw new ApiError(res.status, messages.join('; '), messages);
  }

  // 200s with no body would break `.json()`; none of the routes this client
  // calls today return an empty body, but guard anyway rather than assume.
  const text = await res.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

export async function listJobs(limit = 20, offset = 0): Promise<JobListResponse> {
  return request<JobListResponse>(`/api/jobs?limit=${limit}&offset=${offset}`);
}

/**
 * A collection is sent only when one was picked: the API rejects `collection_id: null`, and
 * leaving it out lets the server choose (the video's 合集, else its channel).
 */
export async function createJob(url: string, autoLocalize?: boolean, collectionId?: string): Promise<{ job_id: string }> {
  return request<{ job_id: string }>('/api/jobs', {
    method: 'POST',
    body: JSON.stringify({
      url,
      ...(autoLocalize === undefined ? {} : { auto_localize: autoLocalize }),
      ...(collectionId === undefined ? {} : { collection_id: collectionId }),
    }),
  });
}

/** One video by its page URL; `localize: true` skips the hold. The collection follows `createJob`'s rule. */
export async function createVideo(
  url: string,
  localize?: boolean,
  collectionId?: string,
): Promise<{ aweme_id: string; status: string }> {
  return request<{ aweme_id: string; status: string }>('/api/videos', {
    method: 'POST',
    body: JSON.stringify({
      url,
      ...(localize === undefined ? {} : { localize }),
      ...(collectionId === undefined ? {} : { collection_id: collectionId }),
    }),
  });
}

export async function cancelJob(id: string): Promise<JobResponse> {
  return request<JobResponse>(`/api/jobs/${id}/cancel`, { method: 'POST' });
}

export async function retryJob(id: string): Promise<{ job: JobResponse; videos_reset: number }> {
  return request<{ job: JobResponse; videos_reset: number }>(`/api/jobs/${id}/retry`, { method: 'POST' });
}

export async function getCookieStatus(): Promise<CookieStatus> {
  return request<CookieStatus>('/internal/cookie/status');
}

function queryString(query: VideoListQuery | SuggestionsQuery): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query) as Array<[string, unknown]>) {
    if (value !== undefined && value !== '') params.set(key, String(value));
  }
  const text = params.toString();
  return text ? `?${text}` : '';
}

export async function getDashboardVideos(query: VideoListQuery = {}): Promise<VideoListResponse> {
  return request<VideoListResponse>(`/api/dashboard/videos${queryString(query)}`);
}

export async function getDashboardVideo(awemeId: string): Promise<VideoDetailResponse> {
  return request<VideoDetailResponse>(`/api/dashboard/videos/${encodeURIComponent(awemeId)}`);
}

/** Newest first; `before` is the `next_cursor` of the previous page. */
export async function getNotifications(query: { limit: number; before?: string }): Promise<NotificationsPage> {
  const params = new URLSearchParams({ limit: String(query.limit) });
  if (query.before !== undefined) params.set('before', query.before);
  return request<NotificationsPage>(`/api/notifications?${params.toString()}`);
}

export async function markNotificationRead(id: string): Promise<{ id: string; read_at: string }> {
  return request<{ id: string; read_at: string }>(`/api/notifications/${encodeURIComponent(id)}/read`, { method: 'POST' });
}

/** `asOf` is the `as_of` of the list the user saw (server clock), never the browser's clock. */
export async function markAllNotificationsRead(asOf: string): Promise<{ updated: number }> {
  return request<{ updated: number }>('/api/notifications/read-all', { method: 'POST', body: JSON.stringify({ as_of: asOf }) });
}

export async function getChannels(): Promise<ChannelListResponse> {
  return request<ChannelListResponse>('/api/dashboard/channels');
}

export async function getHealth(): Promise<HealthReport> {
  return request<HealthReport>('/api/dashboard/health');
}

export async function getRenderCost(): Promise<RenderCostReport> {
  return request<RenderCostReport>('/api/dashboard/render-cost');
}

export async function getAutoQueue(): Promise<AutoQueueStatus> {
  return request<AutoQueueStatus>('/api/dashboard/auto-queue');
}

/** Turning it on starts the next held video at once when none is running. */
export async function setAutoQueue(enabled: boolean): Promise<AutoQueueStatus> {
  return request<AutoQueueStatus>('/api/dashboard/auto-queue', { method: 'PUT', body: JSON.stringify({ enabled }) });
}

export async function runAction(body: ActionRequest): Promise<ActionResult> {
  return request<ActionResult>('/api/dashboard/actions', { method: 'POST', body: JSON.stringify(body) });
}

/** Signed, short-lived URLs; each is prefixed with the API base so it works from any origin setup. */
export async function getMediaLinks(awemeId: string, generation: number, kinds: MediaKind[]): Promise<MediaLink[]> {
  const res = await request<{ links: MediaLink[] }>('/api/dashboard/media-links', {
    method: 'POST',
    body: JSON.stringify({ aweme_id: awemeId, generation, kinds }),
  });
  return res.links.map((l) => (l.url ? { ...l, url: `${baseUrl()}${l.url}` } : l));
}

/** Thumbnail links of up to 100 videos (the server's limit), prefixed like `getMediaLinks`. */
export async function getThumbLinks(awemeIds: string[]): Promise<BatchMediaLink[]> {
  const res = await request<{ links: BatchMediaLink[] }>('/api/dashboard/media-links/batch', {
    method: 'POST',
    body: JSON.stringify({ aweme_ids: awemeIds, kinds: ['thumb'] }),
  });
  return res.links.map((l) => ({ ...l, url: `${baseUrl()}${l.url}` }));
}

export async function setAutoLocalize(secUserId: string, autoLocalize: boolean): Promise<void> {
  await request(`/api/profiles/${encodeURIComponent(secUserId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ auto_localize: autoLocalize }),
  });
}

export async function setFollowed(secUserId: string, followed: boolean): Promise<void> {
  await request(`/api/profiles/${encodeURIComponent(secUserId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ followed }),
  });
}

export async function listCollections(): Promise<CollectionListResponse> {
  return request<CollectionListResponse>('/api/collections');
}

/** Always a manual collection. */
export async function createCollection(body: CreateCollectionBody): Promise<CollectionItem> {
  return request<CollectionItem>('/api/collections', { method: 'POST', body: JSON.stringify(body) });
}

/** A `null` setting returns it to the shared default; a key left out stays as it is. */
export async function updateCollection(id: string, body: UpdateCollectionBody): Promise<CollectionItem> {
  return request<CollectionItem>(`/api/collections/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(body) });
}

/** Only an empty collection; a 409 says what still uses it. Its glossary goes with it. */
export async function deleteCollection(id: string): Promise<void> {
  await request<void>(`/api/collections/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

/** A frame of one of the collection's videos to preview the cover box on; 404 when it has none with a review project. */
export async function getCoverPreview(id: string): Promise<CoverPreview> {
  const res = await request<CoverPreview>(`/api/collections/${encodeURIComponent(id)}/cover-preview`);
  return res.source_url ? { ...res, source_url: `${baseUrl()}${res.source_url}` } : res;
}

const watermarksPath = (collectionId: string): string => `/api/collections/${encodeURIComponent(collectionId)}/watermarks`;

export async function listWatermarks(collectionId: string): Promise<CollectionWatermarkListResponse> {
  return request<CollectionWatermarkListResponse>(watermarksPath(collectionId));
}

/** Sends the PNG as the body and `meta` as the query. At most 10 per collection (409). */
export async function addWatermark(collectionId: string, meta: WatermarkMeta, png: Blob): Promise<CollectionWatermark> {
  const query = new URLSearchParams(
    Object.entries(meta)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => [k, String(v)]),
  );
  return request<CollectionWatermark>(`${watermarksPath(collectionId)}?${query}`, {
    method: 'POST',
    body: png,
    headers: { 'Content-Type': 'image/png' },
  });
}

export async function deleteWatermark(collectionId: string, watermarkId: string): Promise<void> {
  await request<void>(`${watermarksPath(collectionId)}/${encodeURIComponent(watermarkId)}`, { method: 'DELETE' });
}

/** The PNG of `image_url`, fetched with the API key (an `<img src>` cannot send it). */
export async function getWatermarkImage(imageUrl: string): Promise<Blob> {
  const res = await fetch(`${baseUrl()}${imageUrl}`, { headers: { 'X-Api-Key': import.meta.env.VITE_API_KEY } });
  if (!res.ok) throw new ApiError(res.status, res.statusText || `HTTP ${res.status}`);
  return res.blob();
}

const glossaryPath = (collectionId: string): string => `/api/collections/${encodeURIComponent(collectionId)}/glossary`;

export async function getGlossary(collectionId: string): Promise<GlossaryResponse> {
  return request<GlossaryResponse>(glossaryPath(collectionId));
}

/** Adds or replaces the term keyed by `termZh`; it becomes a dashboard term the agent never overwrites. */
export async function putGlossaryTerm(
  collectionId: string,
  termZh: string,
  body: { term_vi: string; note?: string | null },
): Promise<GlossaryTerm> {
  return request<GlossaryTerm>(`${glossaryPath(collectionId)}/${encodeURIComponent(termZh)}`, {
    method: 'PUT',
    body: JSON.stringify(body),
  });
}

export async function deleteGlossaryTerm(collectionId: string, termZh: string): Promise<void> {
  await request<void>(`${glossaryPath(collectionId)}/${encodeURIComponent(termZh)}`, { method: 'DELETE' });
}

/** Puts 1 to 100 videos in a collection by hand; the intake never moves them back. */
export async function moveCollection(awemeIds: string[], collectionId: string): Promise<ActionResult> {
  return request<ActionResult>('/api/dashboard/videos/collection', {
    method: 'PATCH',
    body: JSON.stringify({ aweme_ids: awemeIds, collection_id: collectionId }),
  });
}

/** Scored Shopee products of a niche (addlivetag). An addlivetag failure arrives as its own status and words. */
export async function getProductSuggestions(query: SuggestionsQuery): Promise<SuggestionsResponse> {
  return request<SuggestionsResponse>(`/api/products/suggestions${queryString(query)}`);
}

/** One product by Shopee link (short links included). */
export async function lookupProduct(url: string): Promise<ProductInfo> {
  return request<ProductInfo>('/api/products/lookup', { method: 'POST', body: JSON.stringify({ url }) });
}

/** Opens a Douyin match request, or answers the one already open for this product. */
export async function createProductMatch(body: CreateMatchBody): Promise<ProductMatch> {
  return request<ProductMatch>('/api/products/matches', { method: 'POST', body: JSON.stringify(body) });
}

/** Newest first; at most 100 (the server's limit). */
export async function listProductMatches(limit = 100): Promise<{ items: ProductMatch[] }> {
  return request<{ items: ProductMatch[] }>(`/api/products/matches?limit=${limit}`);
}

/** The request with its ranked candidates; each signed cover link is prefixed like `getMediaLinks`. */
export async function getProductMatch(id: string): Promise<MatchDetail> {
  const res = await request<MatchDetail>(`/api/products/matches/${encodeURIComponent(id)}`);
  return {
    ...res,
    candidates: res.candidates.map((c) => (c.cover_url ? { ...c, cover_url: `${baseUrl()}${c.cover_url}` } : c)),
  };
}

/** Queues the ticked videos into the product's collection with localization on; one result per video. */
export async function approveProductMatch(id: string, awemeIds: string[]): Promise<ApproveResult> {
  return request<ApproveResult>(`/api/products/matches/${encodeURIComponent(id)}/approve`, {
    method: 'POST',
    body: JSON.stringify({ aweme_ids: awemeIds }),
  });
}

// ---- outfit tool (`#/outfit`) ----

const outfitPath = '/api/dashboard/outfit';
const enc = encodeURIComponent;

export async function listOutfitProjects(): Promise<{ items: OutfitProjectSummary[] }> {
  return request<{ items: OutfitProjectSummary[] }>(`${outfitPath}/projects`);
}

export async function getOutfitProject(id: string): Promise<OutfitProject> {
  return request<OutfitProject>(`${outfitPath}/projects/${enc(id)}`);
}

export interface NewOutfitProject {
  name: string;
  character: File;
  /** In the order the outfits are worn. */
  outfits: File[];
  background?: File | null;
}

/**
 * One multipart call: `outfits` repeated in order. The server seeds the graph: the character in
 * her own outfit first, then one swap segment per outfit, and a join.
 */
export async function createOutfitProject(p: NewOutfitProject): Promise<OutfitProject> {
  const form = new FormData();
  form.append('name', p.name);
  form.append('character', p.character);
  for (const outfit of p.outfits) form.append('outfits', outfit);
  if (p.background) form.append('background', p.background);
  return request<OutfitProject>(`${outfitPath}/projects`, { method: 'POST', body: form });
}

/** Name or providers; jobs already queued keep what they were given. */
export async function patchOutfitProject(id: string, body: OutfitPatch): Promise<OutfitProjectFields> {
  return request<OutfitProjectFields>(`${outfitPath}/projects/${enc(id)}`, { method: 'PATCH', body: JSON.stringify(body) });
}

export async function deleteOutfitProject(id: string): Promise<void> {
  await request<void>(`${outfitPath}/projects/${enc(id)}`, { method: 'DELETE' });
}

export async function getOutfitPromptDefaults(): Promise<OutfitPromptDefaults> {
  return request<OutfitPromptDefaults>(`${outfitPath}/prompt-defaults`);
}

/** An `image`, `video`, `frame` or `concat` node; a prompted one without `prompt` gets the server's default. */
export async function createOutfitWorkNode(
  projectId: string,
  body: { type: OutfitWorkNodeType; x: number; y: number; prompt?: string },
): Promise<OutfitNodeResult> {
  return request<OutfitNodeResult>(`${outfitPath}/projects/${enc(projectId)}/nodes`, { method: 'POST', body: JSON.stringify(body) });
}

/** A `character`, `outfit` or `background` node with its image, as multipart. */
export async function createOutfitInputNode(
  projectId: string,
  body: { type: OutfitInputNodeType; x: number; y: number; file: File },
): Promise<OutfitNodeResult> {
  const form = new FormData();
  form.append('type', body.type);
  form.append('x', String(body.x));
  form.append('y', String(body.y));
  form.append('file', body.file);
  return request<OutfitNodeResult>(`${outfitPath}/projects/${enc(projectId)}/nodes`, { method: 'POST', body: form });
}

/** Position, prompt or transition; resets nothing. */
export async function patchOutfitNode(nodeId: string, body: OutfitNodePatch): Promise<OutfitNodeResult> {
  return request<OutfitNodeResult>(`${outfitPath}/nodes/${enc(nodeId)}`, { method: 'PATCH', body: JSON.stringify(body) });
}

/** 409 while the node has an open job; otherwise what it fed is reset. */
export async function deleteOutfitNode(nodeId: string): Promise<OutfitDeleteResult> {
  return request<OutfitDeleteResult>(`${outfitPath}/nodes/${enc(nodeId)}`, { method: 'DELETE' });
}

/** Resets the target and everything downstream of it. */
export async function createOutfitEdge(
  projectId: string,
  body: { source_id: string; target_id: string; slot: OutfitSlot },
): Promise<OutfitEdgeResult> {
  return request<OutfitEdgeResult>(`${outfitPath}/projects/${enc(projectId)}/edges`, { method: 'POST', body: JSON.stringify(body) });
}

export async function deleteOutfitEdge(edgeId: string): Promise<OutfitDeleteResult> {
  return request<OutfitDeleteResult>(`${outfitPath}/edges/${enc(edgeId)}`, { method: 'DELETE' });
}

/** The full new order of a join's clip edges. */
export async function setOutfitClipOrder(nodeId: string, edgeIds: string[]): Promise<OutfitClipsResult> {
  return request<OutfitClipsResult>(`${outfitPath}/nodes/${enc(nodeId)}/clips`, {
    method: 'PUT',
    body: JSON.stringify({ edge_ids: edgeIds }),
  });
}

/** The only call that queues paid work: one job of an image, video or join node. */
export async function runOutfitNode(nodeId: string): Promise<OutfitRunResult> {
  return request<OutfitRunResult>(`${outfitPath}/nodes/${enc(nodeId)}/run`, { method: 'POST' });
}

/** A frame node's cut; queues its (free) frame job. `null` removes the cut and the frame. */
export async function setOutfitCut(nodeId: string, seconds: number | null): Promise<OutfitCutResult> {
  return request<OutfitCutResult>(`${outfitPath}/nodes/${enc(nodeId)}/cut`, { method: 'PUT', body: JSON.stringify({ seconds }) });
}

/** 409 for a variant built from inputs that are no longer the node's inputs. */
export async function acceptOutfitJob(jobId: string): Promise<OutfitAcceptResult> {
  return request<OutfitAcceptResult>(`${outfitPath}/jobs/${enc(jobId)}/accept`, { method: 'POST' });
}

export async function cancelOutfitJob(jobId: string): Promise<OutfitJob> {
  return request<OutfitJob>(`${outfitPath}/jobs/${enc(jobId)}/cancel`, { method: 'POST' });
}

/** Signed links for job outputs and uploads (at most 200 per call), prefixed like `getMediaLinks`. */
export async function getOutfitMediaLinks(items: OutfitMediaRequest[]): Promise<OutfitMediaLink[]> {
  const res = await request<{ links: OutfitMediaLink[] }>('/api/dashboard/media-links/outfit', {
    method: 'POST',
    body: JSON.stringify({ items }),
  });
  return res.links.map((l) => (l.url ? { ...l, url: `${baseUrl()}${l.url}` } : l));
}
