import {
  HttpError,
  LIMITS,
  VIDEO_ID_RE,
  VIDEO_ID_RULE,
  assertDims,
  base64ToInt8,
  buildCorsHeaders,
  buildFilterSql,
  buildQueryEmbeddingText,
  computeEmbedKey,
  constantTimeEqual,
  decodeInt8Blob,
  encodeSyncCursor,
  fuseRrf,
  isAllowedOrigin,
  isValidVideoId,
  parseSimilarityFloor,
  parseSyncPullParams,
  quantizeInt8,
  rankDense,
  resolveEmbeddingModel,
  sanitizeFtsQuery,
  validateIndexRequest,
  validateSearchRequest,
  type EmbeddingModelSpec,
  type RankedCandidate,
  type ValidChunk,
  type ValidIndexRequest,
  type VectorRow,
} from './lib';
import {
  VECTORIZE_DIMS,
  VECTORIZE_LAST_WRITE_KEY,
  VECTORIZE_MAX_TOP_K,
  VECTORIZE_PENDING_SUFFIX,
  VECTORIZE_SCORE_MARGIN,
  deleteSeqVectors,
  dequantizeInt8,
  parseBackfillParams,
  parseSettleMs,
  settlingUntil,
  readIndexShape,
  rememberIndexShape,
  indexShapeProblem,
  rowToSeqVector,
  seqFromVectorId,
  upsertSeqVectors,
  vectorizeShapeProblem,
  type DenseFallbackReason,
  type DenseReport,
  type SeqVector,
  type VectorizeLike,
  type VectorizeWriteReport,
} from './vectorize';

export type { VectorizeLike } from './vectorize';
import { analyticsConfigured, getCloudflareUsage } from './cf-analytics';
import { FRAME_LIMITS, extractFrameArtifactFromBody, type VisionAiLike } from './frame-artifact';

/*
 * Minimal structural types for the bindings this Worker uses. They are satisfied by the real
 * D1Database / Ai / ExecutionContext at runtime, and they let the handler be type-checked and
 * unit-tested outside the Workers runtime (tests/worker-*.test.ts use in-memory fakes).
 */
export interface D1StatementLike {
  bind(...values: unknown[]): D1StatementLike;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  /** D1 also returns `meta`; `size_after` is the database size in bytes after the query. */
  all<T = Record<string, unknown>>(): Promise<{ results?: T[]; meta?: { size_after?: number } }>;
}

export interface D1Like {
  prepare(query: string): D1StatementLike;
  batch(statements: D1StatementLike[]): Promise<unknown>;
}

export interface AiLike {
  /** Embeddings take { text }; the /frame-artifact vision call passes { messages, ... } (frame-artifact.ts). */
  run(model: string, inputs: { text: string[] } | Record<string, unknown>): Promise<unknown>;
}

export interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
}

export interface Env {
  DB: D1Like;
  AI: AiLike;
  RAG_API_KEY: string;
  /** Optional: must be one of SUPPORTED_EMBEDDING_MODELS (lib.ts). Defaults to bge-base-en-v1.5. */
  EMBEDDING_MODEL?: string;
  /** Optional Workers AI vision model for POST /frame-artifact (default in frame-artifact.ts). */
  VISION_MODEL?: string;
  /** Optional comma-separated exact origins allowed in addition to chrome-extension://<id>. */
  ALLOWED_ORIGINS?: string;
  /** Optional dense cosine floor (default 0.4). */
  MIN_DENSE_SIMILARITY?: string;
  /** Optional server-side GitHub backup secrets (zero PAT in browser!) */
  GITHUB_TOKEN?: string;
  GITHUB_REPO?: string;
  GITHUB_BRANCH?: string;
  GITHUB_FOLDER?: string;
  /**
   * Optional Vectorize (v2) index, 768 dimensions, cosine metric. When bound (and the embedding
   * model is 768-d), dense candidates come from Vectorize; D1 remains the source of truth.
   * When absent, the Worker behaves exactly as the D1-only version.
   */
  VECTORIZE?: VectorizeLike;
  /**
   * Optional: seconds after a Vectorize write during which dense search uses the D1 scan, because
   * Vectorize applies writes asynchronously (default 600; 0 disables the window).
   */
  VECTORIZE_SETTLE_SECONDS?: string;
  /** Optional secret: account API token with Account Analytics Read, for today's usage in GET /limits. */
  CF_ANALYTICS_TOKEN?: string;
  /** Optional var: the Cloudflare account ID the analytics query is scoped to. */
  CF_ACCOUNT_ID?: string;
}

interface IncomingChunk {
  id: string;
  videoId?: string;
  title?: string;
  channelName?: string;
  kind: 'overview' | 'chapter' | 'transcript' | 'frame';
  startSec: number;
  endSec: number;
  category?: string;
  tags?: string[];
  entityTypes?: string[];
  text: string;
  embedText?: string;
  vecInt8B64?: string;
}

interface ChunkDetailRow {
  id: string;
  video_id: string;
  title: string;
  channel_name: string;
  kind: string;
  start_sec: number;
  end_sec: number;
  category: string;
  tags_json: string;
  text: string;
}

const MAX_CHUNKS_PER_VIDEO_RESULT = 3;
/** Candidates kept per branch (dense and BM25) before fusion. */
const CANDIDATE_POOL = 32;
/** Embedding input cap per text (characters). */
const EMBED_INPUT_CHARS = 2000;
/** Unfiltered Vectorize searches over-fetch 2x the pool so stale or skipped ids do not starve it. */
const VECTORIZE_UNFILTERED_TOP_K = CANDIDATE_POOL * 2;

/**
 * The Vectorize binding to use for this model, or null: absent, a non-768-d model, or an index
 * whose describe() reports dimensions or a metric other than 768 / cosine (checked once per
 * isolate, see vectorizeShapeProblem). Null means every path uses D1 only.
 */
async function activeVectorize(env: Env, spec: EmbeddingModelSpec): Promise<VectorizeLike | null> {
  const state = await vectorizeState(env, spec);
  return 'index' in state ? state.index : null;
}

/** The usable binding, or why there is none (reported as `dense.reason` on /search). */
async function vectorizeState(
  env: Env,
  spec: EmbeddingModelSpec
): Promise<{ index: VectorizeLike } | { reason: DenseFallbackReason }> {
  if (!env.VECTORIZE) return { reason: 'no-binding' };
  if (spec.dims !== VECTORIZE_DIMS) return { reason: 'model-dims' };
  return (await vectorizeShapeProblem(env.VECTORIZE)) === null ? { index: env.VECTORIZE } : { reason: 'index-shape' };
}

async function selectVideoSeqs(env: Env, videoId: string): Promise<number[]> {
  const res = await env.DB.prepare('SELECT seq FROM chunks WHERE video_id = ?').bind(videoId).all<{ seq: number }>();
  return (res.results ?? []).map((r) => Number(r.seq));
}

/**
 * Record (in D1, migration 0004) that a Vectorize write is about to be sent, which opens the
 * settling window for every isolate. Called before the D1 write it accompanies, concurrently with a
 * query that path already runs. A failure is logged and does not block the write.
 */
async function markVectorizeWrite(env: Env): Promise<void> {
  try {
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO worker_state (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = MAX(worker_state.value, excluded.value)`
      ).bind(VECTORIZE_LAST_WRITE_KEY, Date.now()),
    ]);
  } catch (err) {
    console.error('[chaptermind-rag] could not record the Vectorize write time (is migration 0004 applied?)', err);
  }
}

/** Time of the last recorded Vectorize write (ms), or null if none. Throws when the read fails. */
async function readLastVectorizeWrite(env: Env): Promise<number | null> {
  const row = await env.DB.prepare('SELECT value FROM worker_state WHERE key = ?')
    .bind(VECTORIZE_LAST_WRITE_KEY)
    .first<{ value: number }>();
  return row ? Number(row.value) : null;
}

const VECTORIZE_WRITE_ERROR ='Vector store was not updated; retry the sync or run POST /admin/vectorize-backfill.';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function timingSafeBearerCheck(authHeader: string | null, expectedSecret: string): Promise<boolean> {
  if (!expectedSecret || !authHeader) return false;
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match?.[1]) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(match[1].trim())),
    crypto.subtle.digest('SHA-256', enc.encode(expectedSecret.trim())),
  ]);
  // Workers expose crypto.subtle.timingSafeEqual; other runtimes (tests) use the JS fallback.
  const subtle = crypto.subtle as unknown as { timingSafeEqual?: (x: ArrayBuffer, y: ArrayBuffer) => boolean };
  return typeof subtle.timingSafeEqual === 'function' ? subtle.timingSafeEqual(a, b) : constantTimeEqual(a, b);
}

/** Read a JSON body, rejecting anything over maxBytes (413) or not JSON (400) (S-5). */
async function readJsonBody(request: Request, maxBytes: number): Promise<unknown> {
  const tooLarge = () => new HttpError(413, `Request body exceeds ${maxBytes} bytes.`);
  const declared = Number(request.headers.get('Content-Length'));
  if (Number.isFinite(declared) && declared > maxBytes) throw tooLarge();
  let text = '';
  if (request.body) {
    const reader = request.body.getReader();
    const decoder = new TextDecoder();
    const parts: string[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const bytes = value as Uint8Array;
      total += bytes.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw tooLarge();
      }
      parts.push(decoder.decode(bytes, { stream: true }));
    }
    parts.push(decoder.decode());
    text = parts.join('');
  }
  if (!text.trim()) throw new HttpError(400, 'Request body must be JSON.');
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new HttpError(400, 'Invalid JSON body.');
  }
}

async function embedTexts(env: Env, spec: EmbeddingModelSpec, texts: string[]): Promise<number[][]> {
  const vectors: number[][] = [];
  const batchSize = 32;
  for (let i = 0; i < texts.length; i += batchSize) {
    const slice = texts.slice(i, i + batchSize);
    const res = (await env.AI.run(spec.id, { text: slice })) as { data?: number[][] } | null;
    if (!Array.isArray(res?.data) || res.data.length !== slice.length) {
      throw new Error(`Workers AI embedding failed for batch ${i}`);
    }
    for (const vec of res.data) {
      // R-5: never store or compare vectors whose dimension differs from the pinned model.
      assertDims(Array.isArray(vec) ? vec.length : 0, spec, 'Workers AI embedding', 502);
    }
    vectors.push(...res.data);
  }
  return vectors;
}

function safeJsonArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

interface SyncPushItem {
  videoId: string;
  contentHash: string;
  entry: Record<string, unknown>;
  chunks?: IncomingChunk[];
}

async function handleHealth(env: Env): Promise<Response> {
  const spec = resolveEmbeddingModel(env.EMBEDDING_MODEL);
  const [stats, kbStats] = await Promise.all([
    env.DB.prepare(
      'SELECT COUNT(*) AS chunkCount, COUNT(DISTINCT video_id) AS videoCount, MAX(dims) AS dims, SUM(CASE WHEN dims != ? THEN 1 ELSE 0 END) AS staleDimChunkCount FROM chunks'
    )
      .bind(spec.dims)
      .first<{ chunkCount: number; videoCount: number; dims: number | null; staleDimChunkCount: number | null }>(),
    env.DB.prepare('SELECT COUNT(*) AS syncedVideos FROM kb_entries WHERE trashed_at IS NULL')
      .first<{ syncedVideos: number }>()
      .catch(() => ({ syncedVideos: 0 })),
  ]);

  return jsonResponse({
    ok: true,
    backend: 'cloudflare-d1',
    embeddingModel: spec.id,
    dims: stats?.dims ?? spec.dims,
    expectedDims: spec.dims,
    staleDimChunkCount: stats?.staleDimChunkCount ?? 0,
    videoCount: stats?.videoCount ?? 0,
    syncedVideos: kbStats?.syncedVideos ?? 0,
    chunkCount: stats?.chunkCount ?? 0,
    githubBackupConfigured: Boolean(env.GITHUB_TOKEN && env.GITHUB_REPO),
    // Only present when a VECTORIZE binding exists, so the D1-only response is unchanged.
    ...(env.VECTORIZE ? { vectorize: await vectorizeHealth(env, spec, stats) } : {}),
  });
}

async function vectorizeHealth(
  env: Env,
  spec: EmbeddingModelSpec,
  stats: { chunkCount: number; staleDimChunkCount: number | null } | null
): Promise<Record<string, unknown>> {
  const settleMs = parseSettleMs(env.VECTORIZE_SETTLE_SECONDS);
  const [pending, lastWrite] = await Promise.all([
    env.DB.prepare('SELECT COUNT(*) AS n FROM video_meta WHERE content_hash LIKE ?')
      .bind(`%${VECTORIZE_PENDING_SUFFIX}`)
      .first<{ n: number }>()
      .catch(() => null),
    // { at } when read (at may be null: no write recorded), null when the read failed.
    settleMs > 0
      ? readLastVectorizeWrite(env).then(
          (at) => ({ at }),
          (err: unknown) => {
            console.error('[chaptermind-rag] could not read the Vectorize write time (is migration 0004 applied?)', err);
            return null;
          }
        )
      : Promise.resolve({ at: null }),
  ]);
  const index = env.VECTORIZE!;
  let shape = readIndexShape(null);
  if (typeof index.describe === 'function') {
    try {
      shape = readIndexShape(await index.describe());
      // /health always describes afresh, so a recreated index is picked up here.
      rememberIndexShape(index, shape);
    } catch (err) {
      console.error('[chaptermind-rag] Vectorize describe failed', err);
    }
  }
  const inactiveReason =
    spec.dims !== VECTORIZE_DIMS
      ? `EMBEDDING_MODEL has ${spec.dims} dimensions; the Vectorize index is used only for ${VECTORIZE_DIMS}.`
      : indexShapeProblem(shape);
  const active = inactiveReason === null;
  // Rows whose dims match the model are exactly the rows D1 expects to find in Vectorize.
  const expectedVectorCount = active ? (stats?.chunkCount ?? 0) - (stats?.staleDimChunkCount ?? 0) : 0;
  const until = active && lastWrite ? settlingUntil(lastWrite.at, settleMs, Date.now()) : null;
  return {
    bound: true,
    active,
    ...(inactiveReason === null ? {} : { inactiveReason }),
    expectedVectorCount,
    indexVectorCount: shape.vectorCount,
    indexDims: shape.dimensions,
    ...(shape.metric !== null ? { indexMetric: shape.metric } : {}),
    pendingVideoCount: Number(pending?.n ?? 0),
    // Until then /search uses the D1 dense scan (recent writes may not be applied yet).
    settlingUntil: until === null ? null : new Date(until).toISOString(),
    // An unreadable write time counts as not in sync: search then uses the D1 scan too.
    inSync: active && lastWrite !== null && until === null && shape.vectorCount === expectedVectorCount,
  };
}

async function indexVideo(
  body: ValidIndexRequest,
  env: Env,
  spec: EmbeddingModelSpec
): Promise<{ skipped: boolean; chunkCount: number; vectorize?: VectorizeWriteReport }> {
  // Decode + dimension-check client-supplied vectors before anything is written or embedded (R-5).
  const int8Vectors: Array<Int8Array | undefined> = new Array(body.chunks.length);
  /** embed_key per chunk; null for client-supplied vectors (their provenance is unknown, never reused). */
  const embedKeys: Array<string | null> = new Array(body.chunks.length).fill(null);
  const embedInputs: Array<string | null> = new Array(body.chunks.length).fill(null);
  body.chunks.forEach((ch: ValidChunk, i) => {
    if (ch.vecInt8B64) {
      const vec = base64ToInt8(ch.vecInt8B64);
      assertDims(vec.length, spec, `chunks[${i}].vecInt8B64`);
      int8Vectors[i] = vec;
    } else {
      embedInputs[i] = ch.embedText.slice(0, EMBED_INPUT_CHARS);
    }
  });

  const existing = await env.DB.prepare(
    'SELECT content_hash, embedding_model, chunk_count FROM video_meta WHERE video_id = ?'
  )
    .bind(body.videoId)
    .first<{ content_hash: string; embedding_model: string; chunk_count: number }>();

  if (existing && existing.content_hash === body.contentHash && existing.embedding_model === spec.id) {
    return { skipped: true, chunkCount: existing.chunk_count };
  }

  // R-10: reuse the stored vector of every chunk whose (model, embed input) is unchanged.
  const pending = embedInputs.flatMap((input, i) => (input === null ? [] : [i]));
  if (pending.length > 0) {
    const keys = await Promise.all(pending.map((i) => computeEmbedKey(spec.id, embedInputs[i]!)));
    pending.forEach((i, k) => (embedKeys[i] = keys[k]!));
    const prior = await env.DB.prepare(
      'SELECT embed_key, vec_int8 FROM chunks WHERE video_id = ? AND dims = ? AND embed_key IS NOT NULL'
    )
      .bind(body.videoId, spec.dims)
      .all<{ embed_key: string; vec_int8: number[] | ArrayBuffer | ArrayBufferView }>();
    const reusable = new Map<string, Int8Array>();
    for (const row of prior.results ?? []) {
      const vec = decodeInt8Blob(row.vec_int8);
      if (vec.length === spec.dims) reusable.set(row.embed_key, vec);
    }

    // Embed each distinct missing input once (passages get no query prefix).
    const toEmbed = new Map<string, string>(); // embed_key -> input
    for (const i of pending) {
      const key = embedKeys[i]!;
      const hit = reusable.get(key);
      if (hit) int8Vectors[i] = hit;
      else toEmbed.set(key, embedInputs[i]!);
    }
    if (toEmbed.size > 0) {
      const keysToEmbed = [...toEmbed.keys()];
      const embedded = await embedTexts(env, spec, keysToEmbed.map((k) => toEmbed.get(k)!));
      keysToEmbed.forEach((k, j) => reusable.set(k, quantizeInt8(embedded[j]!)));
      for (const i of pending) int8Vectors[i] ??= reusable.get(embedKeys[i]!);
    }
  }

  const now = Date.now();
  // R-15: delete + inserts + video_meta run in ONE db.batch, which D1 executes as a single
  // transaction (and bills as a single query): on any failure the previous chunks stay in place.
  // chunks_fts is maintained by triggers on chunks (migration 0002, R-20).
  const stmts: D1StatementLike[] = [env.DB.prepare('DELETE FROM chunks WHERE video_id = ?').bind(body.videoId)];

  for (let i = 0; i < body.chunks.length; i++) {
    const ch = body.chunks[i]!;
    const vec = int8Vectors[i]!;
    const bytes = new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength);
    stmts.push(
      env.DB.prepare(
        `INSERT INTO chunks (
          id, video_id, title, channel_name, kind, start_sec, end_sec,
          category, tags_json, entity_types_json, text, embed_text,
          vec_int8, dims, content_hash, updated_at, embed_key
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        ch.id,
        body.videoId,
        ch.title,
        ch.channelName,
        ch.kind,
        Math.floor(ch.startSec || 0),
        Math.ceil(ch.endSec || 0),
        ch.category,
        JSON.stringify(ch.tags),
        JSON.stringify(ch.entityTypes),
        ch.text,
        ch.embedText,
        bytes,
        vec.length,
        body.contentHash,
        now,
        embedKeys[i]
      )
    );
  }

  stmts.push(
    env.DB.prepare(
      `INSERT INTO video_meta (video_id, content_hash, embedding_model, chunk_count, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(video_id) DO UPDATE SET
         content_hash = excluded.content_hash,
         embedding_model = excluded.embedding_model,
         chunk_count = excluded.chunk_count,
         updated_at = excluded.updated_at`
    ).bind(body.videoId, body.contentHash, spec.id, body.chunks.length, now)
  );

  const vectorIndex = await activeVectorize(env, spec);
  // The ids of the rows about to be replaced, read before the batch deletes them. The settling
  // window opens before D1 changes, so no search sees new D1 rows with a stale index outside it.
  const oldSeqs = vectorIndex
    ? (await Promise.all([selectVideoSeqs(env, body.videoId), markVectorizeWrite(env)]))[0]
    : [];

  await env.DB.batch(stmts);

  if (!vectorIndex) return { skipped: false, chunkCount: body.chunks.length };
  const vectorize = await syncVideoVectors(env, vectorIndex, body, int8Vectors, oldSeqs);
  return { skipped: false, chunkCount: body.chunks.length, vectorize };
}

/**
 * After a committed D1 re-index: upsert the new rows' vectors and delete the ids of the replaced
 * rows. A failure here never undoes the D1 write; it is reported and the video is marked pending so
 * the next /index or /sync/push of the same content is not skipped and retries this step.
 */
async function syncVideoVectors(
  env: Env,
  index: VectorizeLike,
  body: ValidIndexRequest,
  int8Vectors: Array<Int8Array | undefined>,
  oldSeqs: number[]
): Promise<VectorizeWriteReport> {
  let upserted = 0;
  let deleted = 0;
  try {
    const res = await env.DB.prepare('SELECT seq, id FROM chunks WHERE video_id = ?')
      .bind(body.videoId)
      .all<{ seq: number; id: string }>();
    const seqById = new Map((res.results ?? []).map((r) => [r.id, Number(r.seq)]));
    const rows: SeqVector[] = [];
    body.chunks.forEach((ch, i) => {
      const seq = seqById.get(ch.id);
      const vec = int8Vectors[i];
      if (seq !== undefined && vec) rows.push({ seq, videoId: body.videoId, vec });
    });
    const newSeqs = new Set(rows.map((r) => r.seq));
    upserted = await upsertSeqVectors(index, rows);
    // A reused seq was just overwritten by the upsert; only ids that no longer exist are deleted.
    deleted = await deleteSeqVectors(index, oldSeqs.filter((s) => !newSeqs.has(s)));
    return { updated: true, upserted, deleted };
  } catch (err) {
    console.error(`[chaptermind-rag] Vectorize update failed for video ${body.videoId}; D1 is updated`, err);
    try {
      await env.DB.batch([
        env.DB.prepare('UPDATE video_meta SET content_hash = ? WHERE video_id = ?').bind(
          `${body.contentHash}${VECTORIZE_PENDING_SUFFIX}`,
          body.videoId
        ),
      ]);
    } catch (markErr) {
      console.error('[chaptermind-rag] could not mark video as Vectorize-pending', markErr);
    }
    return { updated: false, upserted, deleted, error: VECTORIZE_WRITE_ERROR };
  }
}

async function handleIndex(request: Request, env: Env): Promise<Response> {
  const spec = resolveEmbeddingModel(env.EMBEDDING_MODEL);
  const body = validateIndexRequest(await readJsonBody(request, LIMITS.maxWriteBodyBytes), spec);
  const result = await indexVideo(body, env, spec);
  return jsonResponse({
    ok: true,
    skipped: result.skipped,
    videoId: body.videoId,
    chunkCount: result.chunkCount,
    ...(result.skipped ? {} : { embeddingModel: spec.id }),
    ...(result.vectorize ? { vectorize: result.vectorize } : {}),
  });
}

async function handleSearch(request: Request, env: Env): Promise<Response> {
  const spec = resolveEmbeddingModel(env.EMBEDDING_MODEL);
  const req = validateSearchRequest(await readJsonBody(request, LIMITS.maxSearchBodyBytes), spec);
  const minSimilarity = parseSimilarityFloor(env.MIN_DENSE_SIMILARITY);
  // R-12: the same filter SQL is applied to the dense and the BM25 branch.
  const filter = buildFilterSql(req.filters, 'c');
  const ftsQuery = sanitizeFtsQuery(req.query);

  const embedQuery = async (): Promise<Int8Array> => {
    const vec =
      req.queryVector ?? (await embedTexts(env, spec, [buildQueryEmbeddingText(req.query, spec)]))[0]!;
    return quantizeInt8(vec);
  };

  // R-3 stopgap: only id, video_id and the vector are read for scoring; text is fetched for the top K.
  const loadVectors = async (): Promise<VectorRow[]> => {
    const res = await env.DB.prepare(
      `SELECT c.id AS id, c.video_id AS video_id, c.vec_int8 AS vec_int8 FROM chunks c WHERE c.dims = ?${filter.sql}`
    )
      .bind(spec.dims, ...filter.params)
      .all<VectorRow>();
    return res.results ?? [];
  };

  const keywordSearch = async (): Promise<RankedCandidate[]> => {
    if (!ftsQuery) return [];
    try {
      const res = await env.DB.prepare(
        `SELECT c.id AS id, c.video_id AS video_id
         FROM chunks_fts JOIN chunks c ON c.seq = chunks_fts.rowid
         WHERE chunks_fts MATCH ?${filter.sql}
         ORDER BY bm25(chunks_fts) LIMIT ${CANDIDATE_POOL}`
      )
        .bind(ftsQuery, ...filter.params)
        .all<{ id: string; video_id: string }>();
      return (res.results ?? []).map((r) => ({ id: r.id, videoId: r.video_id }));
    } catch (err) {
      // Keyword branch is best-effort: fall back to dense hits only.
      console.error('[chaptermind-rag] FTS query failed', err);
      return [];
    }
  };

  const rankRows = (queryVec: Int8Array, vectorRows: VectorRow[]): RankedCandidate[] => {
    const { ranked, skippedDims } = rankDense(queryVec, vectorRows, {
      minSimilarity,
      limit: CANDIDATE_POOL,
    });
    if (skippedDims > 0) {
      console.warn(`[chaptermind-rag] skipped ${skippedDims} chunk(s) whose stored vector length != ${spec.dims}`);
    }
    return ranked;
  };

  const vectorState = await vectorizeState(env, spec);

  /**
   * Dense candidates from Vectorize, re-scored against the int8 vectors in D1 so similarity,
   * floor and order are the same as the D1 scan. Category / tag / entity filters are not pushed
   * into Vectorize (hierarchical category prefixes and JSON-array membership have no clean
   * metadata-filter form); filtered queries over-fetch and the D1 lookup applies the same filter
   * SQL. Returns the reason when the D1 scan must be used instead: Vectorize threw, returned nothing
   * (empty or not backfilled), its candidates match no D1 row (the index is behind: stale ids
   * only), it returned its whole content but that does not cover every D1 chunk (out of sync), or
   * the over-fetched window may have cut off qualifying candidates.
   */
  const vectorizeDense = async (
    index: VectorizeLike,
    queryVec: Int8Array
  ): Promise<{ ranked: RankedCandidate[] } | { fallback: DenseFallbackReason }> => {
    const topK = filter.sql ? VECTORIZE_MAX_TOP_K : VECTORIZE_UNFILTERED_TOP_K;
    let matches: Array<{ id: string; score: number }>;
    try {
      const res = await index.query(dequantizeInt8(queryVec), { topK, returnValues: false, returnMetadata: 'none' });
      matches = Array.isArray(res?.matches) ? res.matches : [];
    } catch (err) {
      console.error('[chaptermind-rag] Vectorize query failed; falling back to the D1 dense scan', err);
      return { fallback: 'query-error' };
    }
    const seqs = [...new Set(matches.map((m) => seqFromVectorId(m.id)).filter((s): s is number => s !== null))];
    if (seqs.length === 0) {
      console.warn('[chaptermind-rag] Vectorize returned no usable matches; falling back to the D1 dense scan');
      return { fallback: 'no-matches' };
    }
    // seqs are integers parsed by seqFromVectorId, inlined to stay clear of D1's bound-parameter cap.
    // Every candidate row of the model's dimension is returned; the filter only decides whether its
    // vector is read (NULL = filtered out), so the checks below see the index before filtering.
    const lookup = env.DB.prepare(
      filter.sql
        ? `SELECT c.id AS id, c.video_id AS video_id, CASE WHEN 1${filter.sql} THEN c.vec_int8 END AS vec_int8 FROM chunks c WHERE c.seq IN (${seqs.join(', ')}) AND c.dims = ?`
        : `SELECT c.id AS id, c.video_id AS video_id, c.vec_int8 AS vec_int8 FROM chunks c WHERE c.seq IN (${seqs.join(', ')}) AND c.dims = ?`
    )
      .bind(...filter.params, spec.dims)
      .all<{ id: string; video_id: string; vec_int8: VectorRow['vec_int8'] | null }>();
    // Fewer matches than topK means Vectorize returned every vector it has: then it must cover
    // every D1 chunk of the model's dimension. Counted only for such small indexes.
    const wholeIndex = matches.length < topK;
    const [res, eligible] = await Promise.all([
      lookup,
      wholeIndex
        ? env.DB.prepare('SELECT COUNT(*) AS n FROM chunks WHERE dims = ?').bind(spec.dims).first<{ n: number }>()
        : Promise.resolve(null),
    ]);
    const candidates = res.results ?? [];
    if (candidates.length === 0) {
      console.warn('[chaptermind-rag] Vectorize candidates match no D1 rows (index behind D1); falling back to the D1 dense scan');
      return { fallback: 'stale-ids' };
    }
    if (eligible && candidates.length !== Number(eligible.n)) {
      console.warn(
        `[chaptermind-rag] Vectorize returned its whole index but it covers ${candidates.length} of ${Number(eligible.n)} D1 chunks (index out of sync); falling back to the D1 dense scan`
      );
      return { fallback: 'out-of-sync' };
    }
    const ranked = rankRows(
      queryVec,
      candidates.filter((r): r is VectorRow => r.vec_int8 != null)
    );
    const lowestScore = Math.min(...matches.map((m) => m.score));
    if (matches.length >= topK && ranked.length < CANDIDATE_POOL && lowestScore >= minSimilarity - VECTORIZE_SCORE_MARGIN) {
      // Every match was (or, given approximate scores, may have been) above the floor but filters /
      // stale ids left the pool short: matches past topK might qualify, so only the full scan gives
      // the same candidates as the D1 path.
      console.warn('[chaptermind-rag] Vectorize candidate window exhausted; falling back to the D1 dense scan');
      return { fallback: 'window-exhausted' };
    }
    return { ranked };
  };

  let denseHits: RankedCandidate[];
  let keywordHits: RankedCandidate[];
  /** Which dense path answered; sent as `dense` so a caller can tell Vectorize from the D1 scan. */
  let dense: DenseReport;
  if (!('index' in vectorState)) {
    // R-16: the three independent steps run concurrently.
    const [queryVec, vectorRows, kw] = await Promise.all([embedQuery(), loadVectors(), keywordSearch()]);
    denseHits = rankRows(queryVec, vectorRows);
    keywordHits = kw;
    dense = { source: 'd1-scan', reason: vectorState.reason };
  } else {
    const vectorIndex = vectorState.index;
    const settleMs = parseSettleMs(env.VECTORIZE_SETTLE_SECONDS);
    /** Why Vectorize must not be queried now (a recent write may still be pending), or null. */
    const settleReason = async (): Promise<{ reason: DenseFallbackReason; log: string } | null> => {
      if (settleMs <= 0) return null;
      try {
        const until = settlingUntil(await readLastVectorizeWrite(env), settleMs, Date.now());
        return until === null
          ? null
          : { reason: 'settling', log: `a Vectorize write may still be pending (settling until ${new Date(until).toISOString()})` };
      } catch (err) {
        console.error('[chaptermind-rag] could not read the Vectorize write time (is migration 0004 applied?)', err);
        return { reason: 'write-time-unknown', log: 'the last Vectorize write time is unknown' };
      }
    };
    const denseBranch = async (): Promise<{ hits: RankedCandidate[]; report: DenseReport }> => {
      // The write-time read runs concurrently with the query embedding: no extra round trip.
      const [queryVec, settling] = await Promise.all([embedQuery(), settleReason()]);
      if (settling !== null) {
        console.warn(`[chaptermind-rag] ${settling.log}; falling back to the D1 dense scan`);
        return { hits: rankRows(queryVec, await loadVectors()), report: { source: 'd1-scan', reason: settling.reason } };
      }
      const viaIndex = await vectorizeDense(vectorIndex, queryVec);
      if ('ranked' in viaIndex) return { hits: viaIndex.ranked, report: { source: 'vectorize' } };
      return { hits: rankRows(queryVec, await loadVectors()), report: { source: 'd1-scan', reason: viaIndex.fallback } };
    };
    const [branch, kw] = await Promise.all([denseBranch(), keywordSearch()]);
    denseHits = branch.hits;
    dense = branch.report;
    keywordHits = kw;
  }

  const fused = fuseRrf(denseHits, keywordHits, {
    topK: req.topK,
    maxPerVideo: MAX_CHUNKS_PER_VIDEO_RESULT,
  });
  if (fused.length === 0) return jsonResponse({ ok: true, hits: [], dense });

  const detailRes = await env.DB.prepare(
    `SELECT id, video_id, title, channel_name, kind, start_sec, end_sec, category, tags_json, text
     FROM chunks WHERE id IN (${fused.map(() => '?').join(', ')})`
  )
    .bind(...fused.map((f) => f.id))
    .all<ChunkDetailRow>();
  const rowById = new Map<string, ChunkDetailRow>((detailRes.results ?? []).map((r) => [r.id, r]));

  const hits = fused.flatMap((item) => {
    const row = rowById.get(item.id);
    if (!row) return [];
    return [
      {
        score: Number(item.score.toFixed(6)),
        vectorRank: item.vectorRank,
        keywordRank: item.keywordRank,
        similarity: item.similarity === null ? null : Number(item.similarity.toFixed(4)),
        chunk: {
          id: row.id,
          videoId: row.video_id,
          title: row.title,
          channelName: row.channel_name,
          kind: row.kind,
          startSec: row.start_sec,
          endSec: row.end_sec,
          category: row.category,
          tags: safeJsonArray(row.tags_json),
          text: row.text,
        },
      },
    ];
  });

  return jsonResponse({ ok: true, hits, dense });
}

async function deleteVideo(videoId: string, env: Env): Promise<VectorizeWriteReport | undefined> {
  const vectorIndex = await activeVectorize(env, resolveEmbeddingModel(env.EMBEDDING_MODEL));
  // Vector ids are derived from chunks.seq, so they are looked up before the rows are deleted.
  const seqs = vectorIndex ? (await Promise.all([selectVideoSeqs(env, videoId), markVectorizeWrite(env)]))[0] : [];
  await env.DB.batch([
    // chunks_fts rows are removed by the chunks delete trigger (migration 0002).
    env.DB.prepare('DELETE FROM chunks WHERE video_id = ?').bind(videoId),
    env.DB.prepare('DELETE FROM video_meta WHERE video_id = ?').bind(videoId),
  ]);
  if (!vectorIndex) return undefined;
  try {
    return { updated: true, upserted: 0, deleted: await deleteSeqVectors(vectorIndex, seqs) };
  } catch (err) {
    // Left-over vectors are harmless: their seq no longer resolves to a D1 row, so search skips
    // them, and a later chunk that reuses the seq overwrites the vector on upsert.
    console.error(`[chaptermind-rag] Vectorize delete failed for video ${videoId}; D1 rows are deleted`, err);
    return { updated: false, upserted: 0, deleted: 0, error: VECTORIZE_WRITE_ERROR };
  }
}

async function handleDeleteVideo(videoId: string, env: Env): Promise<Response> {
  const vectorize = await deleteVideo(videoId, env);
  return jsonResponse({ ok: true, deletedVideoId: videoId, ...(vectorize ? { vectorize } : {}) });
}

/**
 * POST /admin/vectorize-backfill?cursor=<seq>&limit=<n>: upsert the stored int8 vectors of up to
 * `limit` chunks (ascending chunks.seq after `cursor`) into Vectorize. Idempotent (same ids, same
 * values); call again with `nextCursor` until it is null.
 */
async function handleVectorizeBackfill(url: URL, env: Env): Promise<Response> {
  const spec = resolveEmbeddingModel(env.EMBEDDING_MODEL);
  if (!env.VECTORIZE) throw new HttpError(400, 'No VECTORIZE binding is configured.');
  if (spec.dims !== VECTORIZE_DIMS) {
    throw new HttpError(400, `Vectorize is only used with a ${VECTORIZE_DIMS}-dimension embedding model.`);
  }
  const shapeProblem = await vectorizeShapeProblem(env.VECTORIZE);
  if (shapeProblem) throw new HttpError(400, shapeProblem);
  const vectorIndex = env.VECTORIZE;
  const params = parseBackfillParams(url.searchParams);
  if ('error' in params) throw new HttpError(400, params.error);
  const [res] = await Promise.all([
    env.DB.prepare('SELECT seq, video_id, vec_int8 FROM chunks WHERE seq > ? AND dims = ? ORDER BY seq ASC LIMIT ?')
      .bind(params.after, spec.dims, params.limit + 1)
      .all<{ seq: number; video_id: string; vec_int8: number[] | ArrayBuffer | ArrayBufferView }>(),
    markVectorizeWrite(env),
  ]);
  let rows = res.results ?? [];
  const more = rows.length > params.limit;
  if (more) rows = rows.slice(0, params.limit);
  const vectors = rows.flatMap((r) => rowToSeqVector(r, spec.dims) ?? []);
  const upserted = await upsertSeqVectors(vectorIndex, vectors);
  const last = rows[rows.length - 1];
  return jsonResponse({
    ok: true,
    scanned: rows.length,
    upserted,
    nextCursor: more && last ? String(last.seq) : null,
  });
}

function slugify(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'video';
}

/** `videoId` is the validated sync item id (VIDEO_ID_RE), never the free-form entry.videoId. */
function renderEntryMarkdown(videoId: string, e: Record<string, unknown>): string {
  const title = String(e.title || 'Untitled');
  const channel = String(e.channelName || '');
  const tldr = String(e.tldr || '');
  const category = typeof e.category === 'string' && e.category.trim() ? e.category.trim() : '';
  const tags = Array.isArray(e.tags) ? e.tags.map((t) => `  - ${String(t)}`).join('\n') : '  - youtube-ai';
  const chapters = Array.isArray(e.chapters)
    ? (e.chapters as Array<{ title?: string; startTime?: number; summary?: string }>)
        .map((c) => {
          const sec = Math.max(0, Math.floor(c.startTime || 0));
          const ts = `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
          return `- [${ts}](https://youtu.be/${videoId}?t=${sec}) **${c.title || 'Chapter'}**${c.summary ? ` — ${c.summary}` : ''}`;
        })
        .join('\n')
    : '';
  return [
    '---',
    `video_id: "${videoId}"`,
    `title: "${title.replace(/"/g, '\\"')}"`,
    `channel: "${channel.replace(/"/g, '\\"')}"`,
    ...(category ? [`category: "${category.replace(/"/g, '\\"')}"`] : []),
    'tags:',
    tags || '  - youtube-ai',
    '---',
    '',
    `# ${title}`,
    '',
    '## TL;DR',
    tldr || '_No summary._',
    '',
    '## Chapters',
    chapters || '_No chapters._',
    '',
  ].join('\n');
}

/** Single atomic Git Tree commit to GitHub (zero PAT in browser, 10x faster than Contents API). */
async function commitToGithubAtomic(
  env: Env,
  changedItems: SyncPushItem[],
  allActiveEntries: Array<Record<string, unknown>>,
  trashed: Array<{ videoId: string; trashedAt: number }>,
  profile: Record<string, unknown> | null
): Promise<void> {
  if (!env.GITHUB_TOKEN || !env.GITHUB_REPO || changedItems.length === 0) return;
  const repo = env.GITHUB_REPO.trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '');
  const branch = (env.GITHUB_BRANCH || 'main').trim();
  const folder = (env.GITHUB_FOLDER || 'knowledge-base').trim().replace(/^\/+|\/+$/g, '');
  const headers = {
    Authorization: `Bearer ${env.GITHUB_TOKEN.trim()}`,
    Accept: 'application/vnd.github+json',
    'Content-Type': 'application/json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'ChapterMind-Cloudflare-Sync',
  };
  const api = `https://api.github.com/repos/${repo}`;

  // R-18: every step throws on failure so the caller's catch logs it (it used to return silently).
  const refRes = await fetch(`${api}/git/ref/heads/${encodeURIComponent(branch)}`, { headers });
  if (!refRes.ok) throw new Error(`GitHub backup: reading ref failed (${refRes.status})`);
  const refData = (await refRes.json()) as { object?: { sha?: string } };
  const headSha = refData.object?.sha;
  if (!headSha) throw new Error('GitHub backup: ref has no sha');

  const commitRes = await fetch(`${api}/git/commits/${headSha}`, { headers });
  if (!commitRes.ok) throw new Error(`GitHub backup: reading head commit failed (${commitRes.status})`);
  const commitData = (await commitRes.json()) as { tree?: { sha?: string } };
  const baseTreeSha = commitData.tree?.sha;
  if (!baseTreeSha) throw new Error('GitHub backup: head commit has no tree');

  const treeEntries: Array<{ path: string; mode: string; type: string; content: string }> = [];
  for (const item of changedItems) {
    if (item.entry.trashedAt) continue;
    treeEntries.push({
      path: `${folder}/videos/${item.videoId}.json`,
      mode: '100644',
      type: 'blob',
      content: JSON.stringify(item.entry, null, 2),
    });
    treeEntries.push({
      path: `${folder}/notes/${item.videoId}-${slugify(String(item.entry.title || 'video'))}.md`,
      mode: '100644',
      type: 'blob',
      content: renderEntryMarkdown(item.videoId, item.entry),
    });
  }

  const indexDoc = {
    version: 2,
    updatedAt: Date.now(),
    ...(profile ?? {}),
    trashedVideos: trashed,
    videos: allActiveEntries.map((e) => ({
      videoId: e.videoId,
      title: e.title,
      channelName: e.channelName,
      category: e.category,
      tags: e.tags,
      updatedAt: e.updatedAt,
    })),
  };
  treeEntries.push({
    path: `${folder}/index.json`,
    mode: '100644',
    type: 'blob',
    content: JSON.stringify(indexDoc, null, 2),
  });

  const newTreeRes = await fetch(`${api}/git/trees`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ base_tree: baseTreeSha, tree: treeEntries }),
  });
  if (!newTreeRes.ok) throw new Error(`GitHub backup: creating tree failed (${newTreeRes.status})`);
  const newTree = (await newTreeRes.json()) as { sha?: string };
  if (!newTree.sha) throw new Error('GitHub backup: created tree has no sha');

  const newCommitRes = await fetch(`${api}/git/commits`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      message: `ChapterMind Cloud Sync (${changedItems.length} video(s))`,
      tree: newTree.sha,
      parents: [headSha],
    }),
  });
  if (!newCommitRes.ok) throw new Error(`GitHub backup: creating commit failed (${newCommitRes.status})`);
  const newCommit = (await newCommitRes.json()) as { sha?: string };
  if (!newCommit.sha) throw new Error('GitHub backup: created commit has no sha');

  const updateRes = await fetch(`${api}/git/refs/heads/${encodeURIComponent(branch)}`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ sha: newCommit.sha }),
  });
  if (!updateRes.ok) throw new Error(`GitHub backup: updating ref failed (${updateRes.status})`);
}

interface SyncPushRequest {
  entries: SyncPushItem[];
  profile?: Record<string, unknown>;
  backupToGithub?: boolean;
}

function isIndexableItem(item: SyncPushItem): boolean {
  return Boolean(
    item?.videoId &&
      item.contentHash &&
      item.entry &&
      typeof item.entry === 'object' &&
      !item.entry.trashedAt &&
      Array.isArray(item.chunks) &&
      item.chunks.length > 0
  );
}

async function handleSyncPush(request: Request, env: Env, ctx: ExecutionContextLike): Promise<Response> {
  const body = (await readJsonBody(request, LIMITS.maxWriteBodyBytes)) as SyncPushRequest | null;
  if (!body || typeof body !== 'object' || !Array.isArray(body.entries)) {
    return jsonResponse({ ok: false, error: 'entries array is required.' }, 400);
  }
  if (body.entries.length > LIMITS.maxEntriesPerPush) {
    throw new HttpError(413, `Too many entries (${body.entries.length}); the limit is ${LIMITS.maxEntriesPerPush} per request.`);
  }
  if (body.profile != null && (typeof body.profile !== 'object' || Array.isArray(body.profile))) {
    throw new HttpError(400, 'profile must be an object.');
  }

  // An entry whose videoId breaks VIDEO_ID_RE is neither stored nor indexed (it could never be
  // deleted, and the id reaches GitHub paths and Markdown); it is reported in `rejected` and the
  // rest of the batch goes through, like an entry with invalid chunks below.
  const rejected: Array<{ videoId: string; error: string }> = [];
  const entries: Array<{ item: SyncPushItem; i: number }> = [];
  body.entries.forEach((item, i) => {
    if (item && typeof item === 'object' && item.videoId != null && !isValidVideoId(item.videoId)) {
      rejected.push({ videoId: String(item.videoId).slice(0, 64), error: `entries[${i}]: ${VIDEO_ID_RULE}` });
      return;
    }
    entries.push({ item, i });
  });

  // Validate every chunk payload up front (S-5). An entry whose chunks are invalid is still
  // synced, but not indexed, and is reported in `notIndexed` so one bad video cannot block the batch.
  const notIndexed: Array<{ videoId: string; error: string }> = [];
  const spec = resolveEmbeddingModel(env.EMBEDDING_MODEL);
  const validIndexBodies = new Map<SyncPushItem, ValidIndexRequest>();
  entries.forEach(({ item, i }) => {
    if (!isIndexableItem(item)) return;
    try {
      validIndexBodies.set(
        item,
        validateIndexRequest(
          {
            videoId: item.videoId,
            title: String(item.entry.title || ''),
            channelName: String(item.entry.channelName || ''),
            contentHash: item.contentHash,
            chunks: item.chunks,
          },
          spec
        )
      );
    } catch (err) {
      if (!(err instanceof HttpError)) throw err;
      notIndexed.push({ videoId: String(item.videoId).slice(0, 64), error: `entries[${i}]: ${err.publicMessage}` });
    }
  });

  const now = Date.now();
  const [existingRows, indexedRows] = await Promise.all([
    env.DB.prepare('SELECT video_id, content_hash FROM kb_entries').all<{
      video_id: string;
      content_hash: string;
    }>(),
    env.DB.prepare('SELECT video_id, content_hash FROM video_meta').all<{
      video_id: string;
      content_hash: string;
    }>(),
  ]);
  const existingHashes = new Map<string, string>(
    (existingRows.results ?? []).map((r) => [r.video_id, r.content_hash])
  );
  const indexedHashes = new Map<string, string>(
    (indexedRows.results ?? []).map((r) => [r.video_id, r.content_hash])
  );

  let syncedCount = 0;
  let skippedCount = 0;
  let indexedCount = 0;
  const changedItems: SyncPushItem[] = [];
  const itemsToIndex: SyncPushItem[] = [];
  const upserts: D1StatementLike[] = [];

  for (const { item } of entries) {
    if (!item?.videoId || !item.contentHash || !item.entry) continue;
    const entryUnchanged = existingHashes.get(item.videoId) === item.contentHash;
    const indexUnchanged = Boolean(item.entry.trashedAt) || indexedHashes.get(item.videoId) === item.contentHash;
    if (!indexUnchanged) {
      itemsToIndex.push(item);
    }
    if (entryUnchanged) {
      skippedCount += 1;
      continue;
    }
    const trashedAt = typeof item.entry.trashedAt === 'number' ? item.entry.trashedAt : null;
    const updatedAt = typeof item.entry.updatedAt === 'number' ? item.entry.updatedAt : now;
    upserts.push(
      env.DB.prepare(
        `INSERT INTO kb_entries (video_id, content_hash, entry_json, trashed_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(video_id) DO UPDATE SET
           content_hash = excluded.content_hash,
           entry_json = excluded.entry_json,
           trashed_at = excluded.trashed_at,
           updated_at = excluded.updated_at`
      ).bind(item.videoId, item.contentHash, JSON.stringify(item.entry), trashedAt, updatedAt)
    );
    changedItems.push(item);
    syncedCount += 1;
  }

  if (body.profile && typeof body.profile === 'object') {
    upserts.push(
      env.DB.prepare(
        `INSERT INTO kb_profile (id, profile_json, updated_at) VALUES (1, ?, ?)
         ON CONFLICT(id) DO UPDATE SET profile_json = excluded.profile_json, updated_at = excluded.updated_at`
      ).bind(JSON.stringify(body.profile), now)
    );
  }

  for (let i = 0; i < upserts.length; i += 80) {
    await env.DB.batch(upserts.slice(i, i + 80));
  }

  // Auto-index changed or previously-unindexed active entries into D1 RAG (or delete trashed ones)
  const indexTargets = new Map<string, SyncPushItem>();
  for (const item of [...changedItems, ...itemsToIndex]) indexTargets.set(item.videoId, item);
  /** Videos whose D1 write succeeded but whose Vectorize update did not (VECTORIZE bound only). */
  const vectorizeNotUpdated: string[] = [];
  for (const item of indexTargets.values()) {
    if (item.entry.trashedAt) {
      const report = await deleteVideo(item.videoId, env);
      if (report && !report.updated) vectorizeNotUpdated.push(item.videoId);
    } else {
      const valid = validIndexBodies.get(item);
      if (valid) {
        const result = await indexVideo(valid, env, spec);
        if (result.vectorize && !result.vectorize.updated) vectorizeNotUpdated.push(item.videoId);
        indexedCount += 1;
      }
    }
  }

  const githubBackupQueued = Boolean(
    body.backupToGithub !== false && env.GITHUB_TOKEN && env.GITHUB_REPO && changedItems.length > 0
  );
  if (githubBackupQueued) {
    const allRows = await env.DB.prepare('SELECT entry_json, trashed_at, video_id FROM kb_entries').all<{
      entry_json: string;
      trashed_at: number | null;
      video_id: string;
    }>();
    const active: Array<Record<string, unknown>> = [];
    const trashed: Array<{ videoId: string; trashedAt: number }> = [];
    for (const r of allRows.results ?? []) {
      if (r.trashed_at) {
        trashed.push({ videoId: r.video_id, trashedAt: r.trashed_at });
      } else {
        try {
          active.push(JSON.parse(r.entry_json) as Record<string, unknown>);
        } catch {}
      }
    }
    ctx.waitUntil(
      commitToGithubAtomic(env, changedItems, active, trashed, body.profile ?? null).catch((err) => {
        console.error('[chaptermind-rag] GitHub backup failed:', err);
      })
    );
  }

  return jsonResponse({
    ok: true,
    syncedCount,
    skippedCount,
    indexedCount,
    ...(notIndexed.length > 0 ? { notIndexed } : {}),
    ...(rejected.length > 0 ? { rejected } : {}),
    ...(vectorizeNotUpdated.length > 0 ? { vectorizeNotUpdated } : {}),
    githubBackupQueued,
    serverTime: now,
  });
}

async function handleSyncPull(url: URL, env: Env): Promise<Response> {
  const { since, page } = parseSyncPullParams(url.searchParams);
  type PullRow = { entry_json: string; updated_at: number; video_id: string };
  let entryQuery: Promise<{ results?: PullRow[] }>;
  if (page) {
    // R-19 paging: stable ascending order on (updated_at, video_id); fetch one extra row to detect more.
    const after = page.after;
    entryQuery = env.DB.prepare(
      `SELECT entry_json, updated_at, video_id FROM kb_entries
       WHERE updated_at > ?${after ? ' AND (updated_at > ? OR (updated_at = ? AND video_id > ?))' : ''}
       ORDER BY updated_at ASC, video_id ASC LIMIT ?`
    )
      .bind(since, ...(after ? [after.updatedAt, after.updatedAt, after.videoId] : []), page.limit + 1)
      .all<PullRow>();
  } else {
    entryQuery = (
      since > 0
        ? env.DB.prepare(
            'SELECT entry_json, updated_at, video_id FROM kb_entries WHERE updated_at > ? ORDER BY updated_at DESC'
          ).bind(since)
        : env.DB.prepare('SELECT entry_json, updated_at, video_id FROM kb_entries ORDER BY updated_at DESC')
    ).all<PullRow>();
  }
  const [entryRowsRaw, profileRow] = await Promise.all([
    entryQuery,
    env.DB.prepare('SELECT profile_json, updated_at FROM kb_profile WHERE id = 1').first<{
      profile_json: string;
      updated_at: number;
    }>(),
  ]);

  let rows = entryRowsRaw.results ?? [];
  let nextCursor: string | null = null;
  if (page && rows.length > page.limit) {
    rows = rows.slice(0, page.limit);
    const last = rows[rows.length - 1]!;
    nextCursor = encodeSyncCursor({ updatedAt: Number(last.updated_at), videoId: last.video_id });
  }

  const entries: unknown[] = [];
  for (const r of rows) {
    try {
      entries.push(JSON.parse(r.entry_json));
    } catch {}
  }
  let profile: Record<string, unknown> | null = null;
  if (profileRow?.profile_json) {
    try {
      profile = JSON.parse(profileRow.profile_json) as Record<string, unknown>;
    } catch {}
  }

  return jsonResponse({
    ok: true,
    entries,
    profile,
    serverTime: Date.now(),
    // Paged mode only (additive; legacy callers never send limit/cursor).
    ...(page ? { nextCursor } : {}),
  });
}

/** UTC day key (YYYY-MM-DD); Workers AI's daily allocation resets at 00:00 UTC. */
export function utcDay(now = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10);
}

/**
 * Adds `calls` to today's Workers AI counter with one upsert. Never throws: the counter is
 * informational and must not fail the request that made the calls (or a database without
 * migration 0004).
 */
export async function recordAiCalls(env: Pick<Env, 'DB'>, calls: number, now = Date.now()): Promise<void> {
  if (!(calls > 0)) return;
  try {
    await env.DB.prepare(
      `INSERT INTO ai_usage_daily (day, calls, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(day) DO UPDATE SET calls = calls + excluded.calls, updated_at = excluded.updated_at
       RETURNING calls`
    )
      .bind(utcDay(now), Math.floor(calls), now)
      .first();
  } catch (err) {
    console.warn('[chaptermind-rag] Workers AI counter not updated:', err instanceof Error ? err.message : String(err));
  }
}

/** Wraps the AI binding so every env.AI.run call of one request is counted. */
function countingEnv(env: Env, usage: { aiCalls: number }): Env {
  // No binding: leave it missing so routes can answer 503 instead of failing inside the wrapper.
  if (!env.AI) return env;
  return {
    ...env,
    AI: {
      run(model, inputs) {
        usage.aiCalls += 1;
        return env.AI.run(model, inputs);
      },
    },
  };
}

interface GithubCoreLimit {
  limit: number;
  remaining: number;
  used: number;
  /** epoch seconds */
  reset: number;
}

/** GET https://api.github.com/rate_limit does not count against the limit. The token never leaves the Worker. */
async function fetchGithubRateLimit(token: string): Promise<{ core?: GithubCoreLimit; error?: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5_000);
  try {
    const res = await fetch('https://api.github.com/rate_limit', {
      headers: {
        Authorization: `Bearer ${token.trim()}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'ChapterMind-Cloudflare-Sync',
      },
      signal: controller.signal,
    });
    if (!res.ok) return { error: `GitHub answered HTTP ${res.status}` };
    const body = (await res.json()) as { resources?: { core?: Partial<GithubCoreLimit> } };
    const c = body.resources?.core;
    const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    const limit = num(c?.limit);
    const remaining = num(c?.remaining);
    if (limit === null || remaining === null) return { error: 'GitHub reply had no core limit' };
    return { core: { limit, remaining, used: num(c?.used) ?? limit - remaining, reset: num(c?.reset) ?? 0 } };
  } catch (err) {
    return { error: err instanceof Error && err.name === 'AbortError' ? 'GitHub did not answer in time' : 'GitHub request failed' };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * GET /limits: only what the Worker can truly know. Database size comes from D1's own `meta.size_after`;
 * Workers AI usage is this Worker's call counter (neurons are not reported to the binding).
 * Daily request and row quotas are account-wide and not visible to a binding; when CF_ANALYTICS_TOKEN
 * and CF_ACCOUNT_ID are set they come from the GraphQL Analytics API (cf-analytics.ts) as
 * `cloudflareUsage`. Without them the reply is unchanged (no `cloudflareUsage` field).
 */
async function handleLimits(env: Env): Promise<Response> {
  const day = utcDay();
  const [counts, ai, github, cloudflareUsage] = await Promise.all([
    env.DB.prepare(
      `SELECT (SELECT COUNT(*) FROM video_meta) AS videoCount,
              (SELECT COUNT(*) FROM chunks) AS chunkCount,
              (SELECT COUNT(*) FROM kb_entries) AS kbEntryCount`
    ).all<{ videoCount: number; chunkCount: number; kbEntryCount: number }>(),
    env.DB.prepare('SELECT calls FROM ai_usage_daily WHERE day = ?')
      .bind(day)
      .first<{ calls: number }>()
      .then((row) => ({ available: true, calls: Number(row?.calls ?? 0) }))
      .catch(() => ({ available: false, calls: null as number | null })),
    env.GITHUB_TOKEN && env.GITHUB_REPO ? fetchGithubRateLimit(env.GITHUB_TOKEN) : Promise.resolve(null),
    analyticsConfigured(env) ? getCloudflareUsage(env) : Promise.resolve(null),
  ]);
  const row = counts.results?.[0];
  const size = counts.meta?.size_after;
  return jsonResponse({
    ok: true,
    version: 1,
    serverTime: Date.now(),
    d1: {
      sizeBytes: typeof size === 'number' && Number.isFinite(size) ? size : null,
      videoCount: Number(row?.videoCount ?? 0),
      chunkCount: Number(row?.chunkCount ?? 0),
      kbEntryCount: Number(row?.kbEntryCount ?? 0),
    },
    workersAi: {
      day,
      calls: ai.calls,
      counterAvailable: ai.available,
      neuronsReported: false,
    },
    github: github ? { configured: true, ...github } : { configured: false },
    ...(cloudflareUsage ? { cloudflareUsage } : {}),
  });
}

function newRequestId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }
}

/** Preview (v0.4 Phase 5): the image is only passed to env.AI; nothing is stored. */
async function handleFrameArtifact(request: Request, env: Env): Promise<Response> {
  const body = await readJsonBody(request, FRAME_LIMITS.maxBodyBytes);
  const result = await extractFrameArtifactFromBody(body, env.AI as VisionAiLike | undefined, env.VISION_MODEL);
  return jsonResponse({ ok: true, ...result });
}

async function route(request: Request, env: Env, ctx: ExecutionContextLike, url: URL): Promise<Response> {
  if (request.method === 'GET' && url.pathname === '/health') {
    return handleHealth(env);
  }
  if (request.method === 'GET' && url.pathname === '/limits') {
    return handleLimits(env);
  }
  if (request.method === 'POST' && url.pathname === '/sync/push') {
    return handleSyncPush(request, env, ctx);
  }
  if (request.method === 'GET' && url.pathname === '/sync/pull') {
    return handleSyncPull(url, env);
  }
  if (request.method === 'POST' && url.pathname === '/index') {
    return handleIndex(request, env);
  }
  if (request.method === 'POST' && url.pathname === '/search') {
    return handleSearch(request, env);
  }
  if (request.method === 'POST' && url.pathname === '/admin/vectorize-backfill') {
    return handleVectorizeBackfill(url, env);
  }
  if (request.method === 'POST' && url.pathname === '/frame-artifact') {
    return handleFrameArtifact(request, env);
  }
  const delMatch = url.pathname.match(/^\/video\/([^/]+)$/);
  if (request.method === 'DELETE' && delMatch?.[1] && VIDEO_ID_RE.test(delMatch[1])) {
    return handleDeleteVideo(delMatch[1], env);
  }
  return jsonResponse({ ok: false, error: 'Not found' }, 404);
}

export async function handleRequest(request: Request, env: Env, ctx: ExecutionContextLike): Promise<Response> {
  const origin = request.headers.get('Origin');
  // S-4: only extension origins (and ALLOWED_ORIGINS) get CORS headers; others are refused outright.
  // Requests without an Origin (curl, GitHub Actions, extension service worker GETs) are unaffected.
  if (origin && !isAllowedOrigin(origin, env.ALLOWED_ORIGINS)) {
    return jsonResponse({ ok: false, error: 'Origin not allowed' }, 403);
  }
  const corsHeaders = origin ? buildCorsHeaders(origin) : {};
  const withCors = (res: Response): Response => {
    if (!origin) return res;
    const h = new Headers(res.headers);
    for (const [k, v] of Object.entries(corsHeaders)) h.set(k, v);
    return new Response(res.body, { status: res.status, headers: h });
  };

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  const authorized = await timingSafeBearerCheck(request.headers.get('Authorization'), env.RAG_API_KEY);
  if (!authorized) {
    return withCors(jsonResponse({ ok: false, error: 'Unauthorized' }, 401));
  }

  const url = new URL(request.url);
  const usage = { aiCalls: 0 };
  try {
    return withCors(await route(request, countingEnv(env, usage), ctx, url));
  } catch (err) {
    if (err instanceof HttpError && err.status < 500) {
      return withCors(jsonResponse({ ok: false, error: err.publicMessage }, err.status));
    }
    // S-14: log the detail, return a generic message plus a request id for correlation.
    const requestId = newRequestId();
    console.error(`[chaptermind-rag] ${requestId} ${request.method} ${url.pathname} failed:`, err);
    const status = err instanceof HttpError ? err.status : 500;
    const error = err instanceof HttpError ? err.publicMessage : 'Internal error';
    return withCors(jsonResponse({ ok: false, error, requestId }, status));
  } finally {
    // One upsert per request, after the response; it can never fail the request.
    if (usage.aiCalls > 0) ctx.waitUntil(recordAiCalls(env, usage.aiCalls));
  }
}

export default {
  fetch: handleRequest,
};
