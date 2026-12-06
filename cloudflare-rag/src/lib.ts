/**
 * Pure helpers for the ChapterMind RAG Worker.
 *
 * Nothing in this file touches Cloudflare bindings or Workers-only globals, so it can be
 * unit-tested from the repo root with vitest (Node) and type-checked both by the Worker
 * tsconfig (workers-types) and the extension tsconfig (DOM lib).
 */

// ---------------------------------------------------------------------------
// Embedding model (R-5, R-14)
// ---------------------------------------------------------------------------

/** bge v1.5 retrieval instruction. Applied to queries only, never to indexed passages. */
export const BGE_QUERY_PREFIX = 'Represent this sentence for searching relevant passages: ';

export interface EmbeddingModelSpec {
  id: string;
  dims: number;
  queryPrefix: string;
}

/** The one pinned model id. `EMBEDDING_MODEL` may only select another entry of the allow-list below. */
export const DEFAULT_EMBEDDING_MODEL = '@cf/baai/bge-base-en-v1.5';

/**
 * Allow-list of embedding models. Every entry has a distinct dimension, so `WHERE dims = ?`
 * is enough to keep vectors from different models apart.
 */
export const SUPPORTED_EMBEDDING_MODELS: Readonly<Record<string, EmbeddingModelSpec>> = Object.freeze({
  '@cf/baai/bge-small-en-v1.5': { id: '@cf/baai/bge-small-en-v1.5', dims: 384, queryPrefix: BGE_QUERY_PREFIX },
  '@cf/baai/bge-base-en-v1.5': { id: '@cf/baai/bge-base-en-v1.5', dims: 768, queryPrefix: BGE_QUERY_PREFIX },
  '@cf/baai/bge-large-en-v1.5': { id: '@cf/baai/bge-large-en-v1.5', dims: 1024, queryPrefix: BGE_QUERY_PREFIX },
});

export class HttpError extends Error {
  readonly status: number;
  readonly publicMessage: string;
  constructor(status: number, publicMessage: string, detail?: string) {
    super(detail ?? publicMessage);
    this.name = 'HttpError';
    this.status = status;
    this.publicMessage = publicMessage;
  }
}

/** Resolve the server's embedding model. Unknown ids are a deploy misconfiguration (500, detail logged). */
export function resolveEmbeddingModel(envModel?: string | null): EmbeddingModelSpec {
  const id = (envModel ?? '').trim() || DEFAULT_EMBEDDING_MODEL;
  const spec = SUPPORTED_EMBEDDING_MODELS[id];
  if (!spec) {
    throw new HttpError(
      500,
      'Server embedding model is misconfigured.',
      `EMBEDDING_MODEL "${id}" is not in the allow-list (${Object.keys(SUPPORTED_EMBEDDING_MODELS).join(', ')})`
    );
  }
  return spec;
}

/** Prefix a query with the model's retrieval instruction (queries only). */
export function buildQueryEmbeddingText(query: string, spec: EmbeddingModelSpec): string {
  return `${spec.queryPrefix}${query}`;
}

/** Throw a 4xx/5xx when a vector does not have the model's dimension. */
export function assertDims(length: number, spec: EmbeddingModelSpec, label: string, status = 400): void {
  if (length !== spec.dims) {
    throw new HttpError(
      status,
      `${label} has ${length} dimensions; expected ${spec.dims} for ${spec.id}.`
    );
  }
}

// ---------------------------------------------------------------------------
// Vectors
// ---------------------------------------------------------------------------

/** L2-normalize and scalar-quantize a float embedding into Int8Array (-127..127). */
export function quantizeInt8(vec: ArrayLike<number>): Int8Array {
  let normSq = 0;
  for (let i = 0; i < vec.length; i++) normSq += vec[i]! * vec[i]!;
  const norm = Math.sqrt(normSq) || 1;
  const out = new Int8Array(vec.length);
  for (let i = 0; i < vec.length; i++) {
    out[i] = Math.max(-127, Math.min(127, Math.round((vec[i]! / norm) * 127)));
  }
  return out;
}

export function base64ToInt8(b64: string): Int8Array {
  let bin: string;
  try {
    bin = atob(b64.replace(/\s+/g, ''));
  } catch {
    throw new HttpError(400, 'vecInt8B64 is not valid base64.');
  }
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Int8Array(bytes.buffer);
}

/** Decode a D1 BLOB (D1 returns number[]; other drivers return ArrayBuffer / Uint8Array). */
export function decodeInt8Blob(blob: number[] | ArrayBuffer | ArrayBufferView | null | undefined): Int8Array {
  if (blob == null) return new Int8Array(0);
  if (blob instanceof ArrayBuffer) return new Int8Array(blob);
  if (ArrayBuffer.isView(blob)) return new Int8Array(blob.buffer, blob.byteOffset, blob.byteLength);
  if (Array.isArray(blob)) return new Int8Array(Uint8Array.from(blob).buffer);
  return new Int8Array(0);
}

/** Cosine similarity of two int8 vectors. Mismatched lengths throw instead of silently truncating (R-5). */
export function cosineInt8(a: Int8Array, b: Int8Array): number {
  if (a.length !== b.length) {
    throw new RangeError(`Vector dimension mismatch: ${a.length} vs ${b.length}`);
  }
  if (a.length === 0) return 0;
  let dot = 0;
  let magA = 0;
  let magB = 0;
  for (let i = 0; i < a.length; i++) {
    const av = a[i]!;
    const bv = b[i]!;
    dot += av * bv;
    magA += av * av;
    magB += bv * bv;
  }
  const denom = Math.sqrt(magA) * Math.sqrt(magB);
  return denom > 0 ? dot / denom : 0;
}

export interface VectorRow {
  id: string;
  video_id: string;
  vec_int8: number[] | ArrayBuffer | ArrayBufferView;
}

export interface RankedCandidate {
  id: string;
  videoId: string;
  similarity?: number;
}

/** Default dense similarity floor (R-11). Needs calibration against real bge scores. */
export const DEFAULT_MIN_DENSE_SIMILARITY = 0.4;

export function parseSimilarityFloor(raw?: string | null): number {
  if (raw == null || String(raw).trim() === '') return DEFAULT_MIN_DENSE_SIMILARITY;
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_MIN_DENSE_SIMILARITY;
  return Math.max(-1, Math.min(1, n));
}

/**
 * Score rows against the query, drop rows below the floor or with a different dimension,
 * and return the best `limit` candidates (highest similarity first).
 */
export function rankDense(
  query: Int8Array,
  rows: VectorRow[],
  opts: { minSimilarity: number; limit: number }
): { ranked: RankedCandidate[]; skippedDims: number } {
  const scored: RankedCandidate[] = [];
  let skippedDims = 0;
  for (const row of rows) {
    const vec = decodeInt8Blob(row.vec_int8);
    if (vec.length !== query.length) {
      skippedDims += 1;
      continue;
    }
    const sim = cosineInt8(query, vec);
    if (!(sim >= opts.minSimilarity)) continue;
    scored.push({ id: row.id, videoId: row.video_id, similarity: sim });
  }
  scored.sort((a, b) => (b.similarity ?? 0) - (a.similarity ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { ranked: scored.slice(0, Math.max(0, opts.limit)), skippedDims };
}

// ---------------------------------------------------------------------------
// Reciprocal Rank Fusion
// ---------------------------------------------------------------------------

export interface FusedCandidate {
  id: string;
  videoId: string;
  score: number;
  vectorRank: number | null;
  keywordRank: number | null;
  similarity: number | null;
}

/** Weighted RRF (0.65 dense + 0.35 BM25, k = 60) with a per-video diversity cap. */
export function fuseRrf(
  dense: RankedCandidate[],
  keyword: RankedCandidate[],
  opts: { topK: number; maxPerVideo: number; denseWeight?: number; keywordWeight?: number; k?: number }
): FusedCandidate[] {
  const denseWeight = opts.denseWeight ?? 0.65;
  const keywordWeight = opts.keywordWeight ?? 0.35;
  const k = opts.k ?? 60;
  const byId = new Map<string, FusedCandidate>();
  dense.forEach((c, idx) => {
    byId.set(c.id, {
      id: c.id,
      videoId: c.videoId,
      score: denseWeight / (k + idx + 1),
      vectorRank: idx + 1,
      keywordRank: null,
      similarity: c.similarity ?? null,
    });
  });
  keyword.forEach((c, idx) => {
    const existing = byId.get(c.id);
    const add = keywordWeight / (k + idx + 1);
    if (existing) {
      if (existing.keywordRank === null) {
        existing.keywordRank = idx + 1;
        existing.score += add;
      }
    } else {
      byId.set(c.id, {
        id: c.id,
        videoId: c.videoId,
        score: add,
        vectorRank: null,
        keywordRank: idx + 1,
        similarity: null,
      });
    }
  });
  const sorted = Array.from(byId.values()).sort(
    (a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
  const perVideo = new Map<string, number>();
  const out: FusedCandidate[] = [];
  for (const item of sorted) {
    const c = perVideo.get(item.videoId) ?? 0;
    if (c >= opts.maxPerVideo) continue;
    perVideo.set(item.videoId, c + 1);
    out.push(item);
    if (out.length >= opts.topK) break;
  }
  return out;
}

// ---------------------------------------------------------------------------
// FTS5 query sanitiser (R-13)
// ---------------------------------------------------------------------------

const FTS_STOPWORDS = new Set([
  'a', 'about', 'all', 'also', 'an', 'and', 'any', 'are', 'as', 'at', 'be', 'been', 'but', 'by',
  'can', 'could', 'did', 'do', 'does', 'for', 'from', 'had', 'has', 'have', 'he', 'her', 'his',
  'how', 'i', 'if', 'in', 'into', 'is', 'it', 'its', 'me', 'my', 'no', 'not', 'of', 'on', 'or',
  'our', 'she', 'should', 'so', 'some', 'than', 'that', 'the', 'their', 'them', 'then', 'there',
  'these', 'they', 'this', 'those', 'to', 'too', 'was', 'we', 'were', 'what', 'when', 'where',
  'which', 'who', 'whom', 'why', 'will', 'with', 'would', 'you', 'your',
]);

export const MAX_FTS_TOKENS = 12;

/**
 * Turn free text into a safe FTS5 MATCH expression: every token is a quoted string joined with OR,
 * so FTS5 operators (AND/OR/NOT/NEAR, *, ^, :, parentheses, quotes) in user input are inert.
 * Keeps Unicode letters/digits and `.`, `+`, `#` inside tokens ("GLM 5.4", "C++", "C#").
 * Returns '' when nothing searchable remains (caller must skip the FTS query).
 */
export function sanitizeFtsQuery(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const piece of raw.normalize('NFKC').toLowerCase().split(/[^\p{L}\p{N}_.+#-]+/u)) {
    const t = piece.replace(/^[._+#-]+/u, '').replace(/[._-]+$/u, '');
    if (!t || !/[\p{L}\p{N}]/u.test(t)) continue;
    if (FTS_STOPWORDS.has(t)) continue;
    if (t.length < 2 && !/\p{N}/u.test(t)) continue;
    if (seen.has(t)) continue;
    seen.add(t);
    tokens.push(t);
    if (tokens.length >= MAX_FTS_TOKENS) break;
  }
  if (tokens.length === 0) return '';
  return tokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(' OR ');
}

// ---------------------------------------------------------------------------
// Filters (R-12): one SQL fragment shared by the dense and BM25 branches
// ---------------------------------------------------------------------------

export interface SearchFilters {
  category?: string;
  tag?: string;
  entityType?: string;
}

function normalizeFilterValue(v: unknown, name: string, maxChars: number): string | undefined {
  if (v == null) return undefined;
  if (typeof v !== 'string') throw new HttpError(400, `filters.${name} must be a string.`);
  const t = v.trim();
  if (t.length > maxChars) throw new HttpError(400, `filters.${name} is too long.`);
  if (!t || t.toLowerCase() === 'all') return undefined;
  return t;
}

export function normalizeFilters(raw: unknown, maxChars = 200): SearchFilters {
  if (raw == null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new HttpError(400, 'filters must be an object.');
  const r = raw as Record<string, unknown>;
  const out: SearchFilters = {};
  const category = normalizeFilterValue(r.category, 'category', maxChars);
  const tag = normalizeFilterValue(r.tag, 'tag', maxChars);
  const entityType = normalizeFilterValue(r.entityType, 'entityType', maxChars);
  if (category) out.category = category;
  if (tag) out.tag = tag;
  if (entityType) out.entityType = entityType;
  return out;
}

/**
 * Build `AND ...` conditions over the `chunks` table (aliased) for the given filters.
 * Category semantics match the extension: exact match or hierarchical child ("Parent / Child"),
 * and "uncategorized" means an empty category.
 */
export function buildFilterSql(filters: SearchFilters, alias = 'c'): { sql: string; params: string[] } {
  const parts: string[] = [];
  const params: string[] = [];
  if (filters.category) {
    const cat = filters.category.trim().toLowerCase();
    if (cat === 'uncategorized') {
      parts.push(`trim(${alias}.category) = ''`);
    } else {
      parts.push(`(lower(trim(${alias}.category)) = ? OR instr(lower(trim(${alias}.category)), ?) = 1)`);
      params.push(cat, `${cat} / `);
    }
  }
  const jsonArrayHas = (column: string) =>
    `EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(${alias}.${column}) THEN ${alias}.${column} ELSE '[]' END) WHERE lower(json_each.value) = ?)`;
  if (filters.tag) {
    parts.push(jsonArrayHas('tags_json'));
    params.push(filters.tag.trim().toLowerCase());
  }
  if (filters.entityType) {
    parts.push(jsonArrayHas('entity_types_json'));
    params.push(filters.entityType.trim().toLowerCase());
  }
  return { sql: parts.map((p) => ` AND ${p}`).join(''), params };
}

// ---------------------------------------------------------------------------
// Limits and request validation (R-21, S-5)
// ---------------------------------------------------------------------------

/**
 * The one rule for video ids, shared by /index, /sync/push and DELETE /video/:id. YouTube ids are
 * 11 characters of [A-Za-z0-9_-]; the range leaves room for other sources without letting through
 * ':' (chunk ids are "<videoId>:<suffix>"), '/', '.', spaces or quotes, which end up in GitHub
 * backup paths and Markdown front matter. An id that cannot be deleted must not be indexable.
 */
export const VIDEO_ID_RE = /^[A-Za-z0-9_-]{4,32}$/;

export function isValidVideoId(v: unknown): v is string {
  return typeof v === 'string' && VIDEO_ID_RE.test(v);
}

export const VIDEO_ID_RULE = 'videoId must be 4-32 characters of A-Z, a-z, 0-9, "_" or "-".';

export const LIMITS = Object.freeze({
  /** /index and /sync/push carry full entries + chunks; the extension batches 3 videos per push. */
  maxWriteBodyBytes: 10 * 1024 * 1024,
  maxSearchBodyBytes: 64 * 1024,
  maxOtherBodyBytes: 16 * 1024,
  maxChunksPerVideo: 1000,
  maxChunkTextChars: 16_000,
  maxEmbedTextChars: 16_000,
  maxEntriesPerPush: 25,
  maxIdChars: 200,
  maxTitleChars: 1000,
  maxCategoryChars: 200,
  maxTagsPerChunk: 100,
  maxTagChars: 200,
  maxQueryChars: 2000,
  maxFilterChars: 200,
  minTopK: 1,
  maxTopK: 50,
  defaultTopK: 10,
});

/** Clamp topK into [minTopK, maxTopK]; non-numeric / NaN / missing values fall back to the default. */
export function clampTopK(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
  if (!Number.isFinite(n)) return LIMITS.defaultTopK;
  return Math.min(Math.max(Math.floor(n), LIMITS.minTopK), LIMITS.maxTopK);
}

function optString(v: unknown, name: string, maxChars: number): string {
  if (v == null) return '';
  if (typeof v !== 'string') throw new HttpError(400, `${name} must be a string.`);
  if (v.length > maxChars) throw new HttpError(413, `${name} exceeds ${maxChars} characters.`);
  return v;
}

function reqString(v: unknown, name: string, maxChars: number): string {
  const s = optString(v, name, maxChars);
  if (!s.trim()) throw new HttpError(400, `${name} is required.`);
  return s;
}

function stringList(v: unknown, name: string): string[] {
  if (v == null) return [];
  if (!Array.isArray(v)) throw new HttpError(400, `${name} must be an array.`);
  if (v.length > LIMITS.maxTagsPerChunk) throw new HttpError(413, `${name} has more than ${LIMITS.maxTagsPerChunk} items.`);
  return v
    .filter((x): x is string => typeof x === 'string')
    .map((x) => x.slice(0, LIMITS.maxTagChars));
}

function finiteOr(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

export interface ValidChunk {
  id: string;
  title: string;
  channelName: string;
  kind: string;
  startSec: number;
  endSec: number;
  category: string;
  tags: string[];
  entityTypes: string[];
  text: string;
  embedText: string;
  vecInt8B64?: string;
}

export interface ValidIndexRequest {
  videoId: string;
  title: string;
  channelName: string;
  contentHash: string;
  chunks: ValidChunk[];
}

/**
 * Validate an /index payload. Throws HttpError(400) for malformed input and HttpError(413) for
 * size-cap violations. A client-supplied `embeddingModel` is accepted only if it equals the
 * server model (R-5 / S-5): callers can no longer pick an arbitrary Workers AI model.
 */
export function validateIndexRequest(raw: unknown, spec: EmbeddingModelSpec): ValidIndexRequest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpError(400, 'Missing videoId, contentHash, or chunks.');
  }
  const b = raw as Record<string, unknown>;
  if (typeof b.videoId !== 'string' || !b.videoId || typeof b.contentHash !== 'string' || !b.contentHash || !Array.isArray(b.chunks)) {
    throw new HttpError(400, 'Missing videoId, contentHash, or chunks.');
  }
  // VIDEO_ID_RE also excludes ':', so one video's chunk ids ("<videoId>:<suffix>") can never
  // collide with another's (e.g. "abcd" and "abcd:x").
  if (!isValidVideoId(b.videoId)) throw new HttpError(400, VIDEO_ID_RULE);
  const videoId = b.videoId;
  const contentHash = reqString(b.contentHash, 'contentHash', LIMITS.maxIdChars);
  if (b.embeddingModel != null && b.embeddingModel !== '' && b.embeddingModel !== spec.id) {
    throw new HttpError(
      400,
      `embeddingModel "${String(b.embeddingModel).slice(0, 80)}" is not accepted; this server embeds with ${spec.id}.`
    );
  }
  if (b.chunks.length > LIMITS.maxChunksPerVideo) {
    throw new HttpError(413, `Too many chunks (${b.chunks.length}); the limit is ${LIMITS.maxChunksPerVideo} per video.`);
  }
  const title = optString(b.title, 'title', LIMITS.maxTitleChars);
  const channelName = optString(b.channelName, 'channelName', LIMITS.maxTitleChars);
  const seen = new Set<string>();
  const chunks: ValidChunk[] = b.chunks.map((rawChunk, i) => {
    if (!rawChunk || typeof rawChunk !== 'object' || Array.isArray(rawChunk)) {
      throw new HttpError(400, `chunks[${i}] must be an object.`);
    }
    const c = rawChunk as Record<string, unknown>;
    const id = reqString(c.id, `chunks[${i}].id`, LIMITS.maxIdChars);
    // R-15: ids are global primary keys; a chunk may only use its own video's id namespace.
    if (!id.startsWith(`${videoId}:`)) {
      throw new HttpError(400, `chunks[${i}].id must start with "${videoId.slice(0, 80)}:".`);
    }
    if (seen.has(id)) throw new HttpError(400, `Duplicate chunk id "${id.slice(0, 80)}".`);
    seen.add(id);
    // Over-long text is truncated, not rejected: the extension's chunker can emit one very long
    // cue as a single chunk, and refusing it would block that video (and its sync batch).
    const text = reqString(
      typeof c.text === 'string' ? c.text.slice(0, LIMITS.maxChunkTextChars) : c.text,
      `chunks[${i}].text`,
      LIMITS.maxChunkTextChars
    );
    const embedText = optString(
      typeof c.embedText === 'string' ? c.embedText.slice(0, LIMITS.maxEmbedTextChars) : c.embedText,
      `chunks[${i}].embedText`,
      LIMITS.maxEmbedTextChars
    );
    const kind = reqString(c.kind, `chunks[${i}].kind`, 32);
    const vecInt8B64 = c.vecInt8B64 == null || c.vecInt8B64 === '' ? undefined : optString(c.vecInt8B64, `chunks[${i}].vecInt8B64`, spec.dims * 2 + 16);
    const startSec = finiteOr(c.startSec, 0);
    return {
      id,
      title: optString(c.title, `chunks[${i}].title`, LIMITS.maxTitleChars) || title,
      channelName: optString(c.channelName, `chunks[${i}].channelName`, LIMITS.maxTitleChars) || channelName,
      kind,
      startSec,
      endSec: finiteOr(c.endSec, 0),
      category: optString(c.category, `chunks[${i}].category`, LIMITS.maxCategoryChars),
      tags: stringList(c.tags, `chunks[${i}].tags`),
      entityTypes: stringList(c.entityTypes, `chunks[${i}].entityTypes`),
      text,
      embedText: embedText || text,
      ...(vecInt8B64 ? { vecInt8B64 } : {}),
    };
  });
  return { videoId, title, channelName, contentHash, chunks };
}

// ---------------------------------------------------------------------------
// Per-chunk embedding key (R-10)
// ---------------------------------------------------------------------------

/**
 * Key under which a stored vector may be reused: sha256 over the model id and the exact text that
 * is (or would be) sent to Workers AI. Hex-encoded. Same key => same embedding input => same vector.
 */
export async function computeEmbedKey(modelId: string, embedInput: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${modelId}\n${embedInput}`));
  let hex = '';
  for (const b of new Uint8Array(digest)) hex += b.toString(16).padStart(2, '0');
  return hex;
}

// ---------------------------------------------------------------------------
// /sync/pull paging (R-19)
// ---------------------------------------------------------------------------

export const SYNC_PULL_MAX_LIMIT = 500;

export interface SyncPullCursor {
  updatedAt: number;
  videoId: string;
}

export interface SyncPullParams {
  since: number;
  /** Present only when the caller asked for paging (`limit` or `cursor`). */
  page?: { limit: number; after: SyncPullCursor | null };
}

export function encodeSyncCursor(c: SyncPullCursor): string {
  return `${c.updatedAt}:${c.videoId}`;
}

export function decodeSyncCursor(raw: string): SyncPullCursor {
  const m = /^(\d{1,16}(?:\.\d{1,6})?):(.{1,200})$/s.exec(raw);
  if (!m) throw new HttpError(400, 'cursor is malformed.');
  return { updatedAt: Number(m[1]), videoId: m[2]! };
}

/**
 * Parse `since`, `limit` and `cursor`. Without `limit`/`cursor` the legacy behaviour applies (every
 * entry newer than `since`, newest first), which is what src/shared/rag-client.ts relies on.
 */
export function parseSyncPullParams(params: URLSearchParams): SyncPullParams {
  const since = Math.max(0, Number(params.get('since') || 0) || 0);
  const rawLimit = params.get('limit');
  const rawCursor = params.get('cursor');
  if (rawLimit == null && rawCursor == null) return { since };
  const n = rawLimit == null || rawLimit.trim() === '' ? NaN : Number(rawLimit);
  const limit = Number.isFinite(n) ? Math.min(Math.max(Math.floor(n), 1), SYNC_PULL_MAX_LIMIT) : 100;
  const after = rawCursor ? decodeSyncCursor(rawCursor) : null;
  return { since, page: { limit, after } };
}

export interface ValidSearchRequest {
  query: string;
  topK: number;
  filters: SearchFilters;
  queryVector?: number[];
}

export function validateSearchRequest(raw: unknown, spec: EmbeddingModelSpec): ValidSearchRequest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new HttpError(400, 'Query is required.');
  const b = raw as Record<string, unknown>;
  if (b.query != null && typeof b.query !== 'string') throw new HttpError(400, 'query must be a string.');
  const query = (typeof b.query === 'string' ? b.query : '').trim().slice(0, LIMITS.maxQueryChars);
  if (!query) throw new HttpError(400, 'Query is required.');
  const out: ValidSearchRequest = {
    query,
    topK: clampTopK(b.topK),
    filters: normalizeFilters(b.filters, LIMITS.maxFilterChars),
  };
  if (Array.isArray(b.queryVector) && b.queryVector.length > 0) {
    assertDims(b.queryVector.length, spec, 'queryVector');
    if (!b.queryVector.every((x) => typeof x === 'number' && Number.isFinite(x))) {
      throw new HttpError(400, 'queryVector must contain only finite numbers.');
    }
    out.queryVector = b.queryVector as number[];
  }
  return out;
}

// ---------------------------------------------------------------------------
// CORS (S-4)
// ---------------------------------------------------------------------------

const EXTENSION_ORIGIN_RE = /^chrome-extension:\/\/[a-z]{32}$/;

/** Parse the optional comma-separated ALLOWED_ORIGINS var. Wildcards and "null" are ignored. */
export function parseAllowedOrigins(raw?: string | null): Set<string> {
  const out = new Set<string>();
  for (const part of (raw ?? '').split(',')) {
    const o = part.trim().replace(/\/+$/, '');
    if (!o || o === '*' || o.includes('*') || o.toLowerCase() === 'null') continue;
    out.add(o);
  }
  return out;
}

/** Allow Chromium extension origins (chrome-extension://<32-char id>) plus exact ALLOWED_ORIGINS entries. */
export function isAllowedOrigin(origin: string | null | undefined, allowedOriginsVar?: string | null): boolean {
  if (!origin) return false;
  if (EXTENSION_ORIGIN_RE.test(origin)) return true;
  return parseAllowedOrigins(allowedOriginsVar).has(origin);
}

/** CORS headers for an origin that already passed isAllowedOrigin. Never emits a wildcard. */
export function buildCorsHeaders(origin: string): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Credentials': 'true',
    Vary: 'Origin',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, CF-Access-Client-Id, CF-Access-Client-Secret',
    'Access-Control-Max-Age': '86400',
  };
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

/** Constant-time comparison of two equal-length digests. */
export function constantTimeEqual(a: ArrayBuffer, b: ArrayBuffer): boolean {
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i]! ^ y[i]!;
  return diff === 0;
}
