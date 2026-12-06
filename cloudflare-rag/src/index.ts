import {
  HttpError,
  LIMITS,
  assertDims,
  base64ToInt8,
  buildCorsHeaders,
  buildFilterSql,
  buildQueryEmbeddingText,
  constantTimeEqual,
  fuseRrf,
  isAllowedOrigin,
  parseSimilarityFloor,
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

/*
 * Minimal structural types for the bindings this Worker uses. They are satisfied by the real
 * D1Database / Ai / ExecutionContext at runtime, and they let the handler be type-checked and
 * unit-tested outside the Workers runtime (tests/worker-*.test.ts use in-memory fakes).
 */
export interface D1StatementLike {
  bind(...values: unknown[]): D1StatementLike;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results?: T[] }>;
}

export interface D1Like {
  prepare(query: string): D1StatementLike;
  batch(statements: D1StatementLike[]): Promise<unknown>;
}

export interface AiLike {
  run(model: string, inputs: { text: string[] }): Promise<unknown>;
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
  /** Optional comma-separated exact origins allowed in addition to chrome-extension://<id>. */
  ALLOWED_ORIGINS?: string;
  /** Optional dense cosine floor (default 0.4). */
  MIN_DENSE_SIMILARITY?: string;
  /** Optional server-side GitHub backup secrets (zero PAT in browser!) */
  GITHUB_TOKEN?: string;
  GITHUB_REPO?: string;
  GITHUB_BRANCH?: string;
  GITHUB_FOLDER?: string;
}

interface IncomingChunk {
  id: string;
  videoId?: string;
  title?: string;
  channelName?: string;
  kind: 'overview' | 'chapter' | 'transcript';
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
  });
}

async function indexVideo(
  body: ValidIndexRequest,
  env: Env,
  spec: EmbeddingModelSpec
): Promise<{ skipped: boolean; chunkCount: number }> {
  // Decode + dimension-check client-supplied vectors before anything is written or embedded (R-5).
  const int8Vectors: Int8Array[] = new Array(body.chunks.length);
  const needEmbedIdx: number[] = [];
  const textsToEmbed: string[] = [];
  body.chunks.forEach((ch: ValidChunk, i) => {
    if (ch.vecInt8B64) {
      const vec = base64ToInt8(ch.vecInt8B64);
      assertDims(vec.length, spec, `chunks[${i}].vecInt8B64`);
      int8Vectors[i] = vec;
    } else {
      needEmbedIdx.push(i);
      textsToEmbed.push(ch.embedText.slice(0, EMBED_INPUT_CHARS));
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

  if (textsToEmbed.length > 0) {
    // Passages are embedded without the query prefix (bge instruction is for queries only).
    const embedded = await embedTexts(env, spec, textsToEmbed);
    for (let k = 0; k < needEmbedIdx.length; k++) {
      int8Vectors[needEmbedIdx[k]!] = quantizeInt8(embedded[k]!);
    }
  }

  const now = Date.now();
  const stmts: D1StatementLike[] = [
    env.DB.prepare('DELETE FROM chunks WHERE video_id = ?').bind(body.videoId),
    env.DB.prepare('DELETE FROM chunks_fts WHERE video_id = ?').bind(body.videoId),
  ];

  for (let i = 0; i < body.chunks.length; i++) {
    const ch = body.chunks[i]!;
    const vec = int8Vectors[i]!;
    const bytes = new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength);
    stmts.push(
      env.DB.prepare(
        `INSERT INTO chunks (
          id, video_id, title, channel_name, kind, start_sec, end_sec,
          category, tags_json, entity_types_json, text, embed_text,
          vec_int8, dims, content_hash, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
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
        now
      )
    );
    stmts.push(
      env.DB.prepare(
        'INSERT INTO chunks_fts (chunk_id, video_id, title, category, tags, text) VALUES (?, ?, ?, ?, ?, ?)'
      ).bind(ch.id, body.videoId, ch.title, ch.category, ch.tags.join(' '), ch.text)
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

  // D1 batch limit safety: run in chunks of 80 statements
  for (let i = 0; i < stmts.length; i += 80) {
    await env.DB.batch(stmts.slice(i, i + 80));
  }

  return { skipped: false, chunkCount: body.chunks.length };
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
        `SELECT chunks_fts.chunk_id AS id, c.video_id AS video_id
         FROM chunks_fts JOIN chunks c ON c.id = chunks_fts.chunk_id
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

  // R-16: the three independent steps run concurrently.
  const [queryVec, vectorRows, keywordHits] = await Promise.all([embedQuery(), loadVectors(), keywordSearch()]);

  const { ranked: denseHits, skippedDims } = rankDense(queryVec, vectorRows, {
    minSimilarity,
    limit: CANDIDATE_POOL,
  });
  if (skippedDims > 0) {
    console.warn(`[chaptermind-rag] skipped ${skippedDims} chunk(s) whose stored vector length != ${spec.dims}`);
  }

  const fused = fuseRrf(denseHits, keywordHits, {
    topK: req.topK,
    maxPerVideo: MAX_CHUNKS_PER_VIDEO_RESULT,
  });
  if (fused.length === 0) return jsonResponse({ ok: true, hits: [] });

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

  return jsonResponse({ ok: true, hits });
}

async function handleDeleteVideo(videoId: string, env: Env): Promise<Response> {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM chunks WHERE video_id = ?').bind(videoId),
    env.DB.prepare('DELETE FROM chunks_fts WHERE video_id = ?').bind(videoId),
    env.DB.prepare('DELETE FROM video_meta WHERE video_id = ?').bind(videoId),
  ]);
  return jsonResponse({ ok: true, deletedVideoId: videoId });
}

function slugify(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'video';
}

function renderEntryMarkdown(e: Record<string, unknown>): string {
  const title = String(e.title || 'Untitled');
  const videoId = String(e.videoId || '');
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

  const refRes = await fetch(`${api}/git/ref/heads/${encodeURIComponent(branch)}`, { headers });
  if (!refRes.ok) return;
  const refData = (await refRes.json()) as { object?: { sha?: string } };
  const headSha = refData.object?.sha;
  if (!headSha) return;

  const commitRes = await fetch(`${api}/git/commits/${headSha}`, { headers });
  if (!commitRes.ok) return;
  const commitData = (await commitRes.json()) as { tree?: { sha?: string } };
  const baseTreeSha = commitData.tree?.sha;
  if (!baseTreeSha) return;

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
      content: renderEntryMarkdown(item.entry),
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
  if (!newTreeRes.ok) return;
  const newTree = (await newTreeRes.json()) as { sha?: string };
  if (!newTree.sha) return;

  const newCommitRes = await fetch(`${api}/git/commits`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      message: `ChapterMind Cloud Sync (${changedItems.length} video(s))`,
      tree: newTree.sha,
      parents: [headSha],
    }),
  });
  if (!newCommitRes.ok) return;
  const newCommit = (await newCommitRes.json()) as { sha?: string };
  if (!newCommit.sha) return;

  await fetch(`${api}/git/refs/heads/${encodeURIComponent(branch)}`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ sha: newCommit.sha }),
  });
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

  // Validate every chunk payload up front (S-5). An entry whose chunks are invalid is still
  // synced, but not indexed, and is reported in `notIndexed` so one bad video cannot block the batch.
  const notIndexed: Array<{ videoId: string; error: string }> = [];
  const spec = resolveEmbeddingModel(env.EMBEDDING_MODEL);
  const validIndexBodies = new Map<SyncPushItem, ValidIndexRequest>();
  body.entries.forEach((item, i) => {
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

  for (const item of body.entries) {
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
  for (const item of indexTargets.values()) {
    if (item.entry.trashedAt) {
      await handleDeleteVideo(item.videoId, env);
    } else {
      const valid = validIndexBodies.get(item);
      if (valid) {
        await indexVideo(valid, env, spec);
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
    githubBackupQueued,
    serverTime: now,
  });
}

async function handleSyncPull(url: URL, env: Env): Promise<Response> {
  const since = Math.max(0, Number(url.searchParams.get('since') || 0) || 0);
  const [entryRows, profileRow] = await Promise.all([
    since > 0
      ? env.DB.prepare('SELECT entry_json FROM kb_entries WHERE updated_at > ? ORDER BY updated_at DESC')
          .bind(since)
          .all<{ entry_json: string }>()
      : env.DB.prepare('SELECT entry_json FROM kb_entries ORDER BY updated_at DESC').all<{
          entry_json: string;
        }>(),
    env.DB.prepare('SELECT profile_json, updated_at FROM kb_profile WHERE id = 1').first<{
      profile_json: string;
      updated_at: number;
    }>(),
  ]);

  const entries: unknown[] = [];
  for (const r of entryRows.results ?? []) {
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
  });
}

function newRequestId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }
}

async function route(request: Request, env: Env, ctx: ExecutionContextLike, url: URL): Promise<Response> {
  if (request.method === 'GET' && url.pathname === '/health') {
    return handleHealth(env);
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
  const delMatch = url.pathname.match(/^\/video\/([A-Za-z0-9_-]{4,32})$/);
  if (request.method === 'DELETE' && delMatch?.[1]) {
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
  try {
    return withCors(await route(request, env, ctx, url));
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
  }
}

export default {
  fetch: handleRequest,
};
