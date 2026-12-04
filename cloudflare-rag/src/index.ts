interface Env {
  DB: D1Database;
  AI: Ai;
  RAG_API_KEY: string;
  EMBEDDING_MODEL?: string;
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

interface IndexRequest {
  videoId: string;
  title?: string;
  channelName?: string;
  contentHash: string;
  embeddingModel?: string;
  chunks: IncomingChunk[];
}

interface SearchRequest {
  query: string;
  queryVector?: number[];
  topK?: number;
  filters?: {
    category?: string;
    tag?: string;
    entityType?: string;
  };
}

interface StoredChunkRow {
  id: string;
  video_id: string;
  title: string;
  channel_name: string;
  kind: string;
  start_sec: number;
  end_sec: number;
  category: string;
  tags_json: string;
  entity_types_json: string;
  text: string;
  vec_int8: number[] | ArrayBuffer | Uint8Array;
  dims: number;
}

const DEFAULT_EMBEDDING_MODEL = '@cf/baai/bge-base-en-v1.5';
const MAX_CHUNKS_PER_VIDEO_RESULT = 3;

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Access-Control-Max-Age': '86400',
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...CORS_HEADERS,
    },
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
  return crypto.subtle.timingSafeEqual(a, b);
}

function quantizeInt8(vec: number[]): Int8Array {
  let normSq = 0;
  for (let i = 0; i < vec.length; i++) normSq += vec[i]! * vec[i]!;
  const norm = Math.sqrt(normSq) || 1;
  const out = new Int8Array(vec.length);
  for (let i = 0; i < vec.length; i++) {
    out[i] = Math.max(-127, Math.min(127, Math.round((vec[i]! / norm) * 127)));
  }
  return out;
}

function base64ToInt8(b64: string): Int8Array {
  const bin = atob(b64.replace(/\s+/g, ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Int8Array(bytes.buffer);
}

function toInt8Array(blob: number[] | ArrayBuffer | Uint8Array): Int8Array {
  if (blob instanceof Uint8Array) {
    return new Int8Array(blob.buffer, blob.byteOffset, blob.byteLength);
  }
  if (blob instanceof ArrayBuffer) {
    return new Int8Array(blob);
  }
  const u8 = new Uint8Array(blob);
  return new Int8Array(u8.buffer);
}

function cosineInt8(a: Int8Array, b: Int8Array): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let dot = 0;
  let magA = 0;
  let magB = 0;
  for (let i = 0; i < len; i++) {
    const av = a[i]!;
    const bv = b[i]!;
    dot += av * bv;
    magA += av * av;
    magB += bv * bv;
  }
  const denom = Math.sqrt(magA) * Math.sqrt(magB);
  return denom > 0 ? dot / denom : 0;
}

async function embedTexts(env: Env, model: string, texts: string[]): Promise<number[][]> {
  const vectors: number[][] = [];
  const batchSize = 32;
  for (let i = 0; i < texts.length; i += batchSize) {
    const slice = texts.slice(i, i + batchSize);
    const res = (await env.AI.run(model as Parameters<Ai['run']>[0], {
      text: slice,
    })) as { data?: number[][] };
    if (!Array.isArray(res?.data) || res.data.length !== slice.length) {
      throw new Error(`Workers AI embedding failed for batch ${i}`);
    }
    vectors.push(...res.data);
  }
  return vectors;
}

function sanitizeFtsQuery(raw: string): string {
  const tokens = raw
    .toLowerCase()
    .replace(/[^a-z0-9\s_-]+/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 2)
    .slice(0, 12);
  if (tokens.length === 0) return '';
  return tokens.map((t) => `"${t}"`).join(' OR ');
}

function matchesCategory(rowCat: string, filterCat?: string): boolean {
  if (!filterCat || filterCat === 'all') return true;
  const r = rowCat.trim().toLowerCase();
  if (filterCat === 'uncategorized') return !r;
  const f = filterCat.trim().toLowerCase();
  return r === f || r.startsWith(`${f} / `);
}

function safeJsonArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

async function handleHealth(env: Env): Promise<Response> {
  const model = env.EMBEDDING_MODEL || DEFAULT_EMBEDDING_MODEL;
  const stats = await env.DB.prepare(
    'SELECT COUNT(*) AS chunkCount, COUNT(DISTINCT video_id) AS videoCount, MAX(dims) AS dims FROM chunks'
  ).first<{ chunkCount: number; videoCount: number; dims: number | null }>();

  return jsonResponse({
    ok: true,
    backend: 'cloudflare-d1',
    embeddingModel: model,
    dims: stats?.dims ?? 768,
    videoCount: stats?.videoCount ?? 0,
    chunkCount: stats?.chunkCount ?? 0,
  });
}

async function handleIndex(request: Request, env: Env): Promise<Response> {
  const body = (await request.json()) as IndexRequest;
  if (!body?.videoId || !Array.isArray(body.chunks) || !body.contentHash) {
    return jsonResponse({ ok: false, error: 'Missing videoId, contentHash, or chunks.' }, 400);
  }

  const targetModel = body.embeddingModel || env.EMBEDDING_MODEL || DEFAULT_EMBEDDING_MODEL;

  const existing = await env.DB.prepare(
    'SELECT content_hash, embedding_model, chunk_count FROM video_meta WHERE video_id = ?'
  )
    .bind(body.videoId)
    .first<{ content_hash: string; embedding_model: string; chunk_count: number }>();

  if (
    existing &&
    existing.content_hash === body.contentHash &&
    existing.embedding_model === targetModel
  ) {
    return jsonResponse({
      ok: true,
      skipped: true,
      videoId: body.videoId,
      chunkCount: existing.chunk_count,
    });
  }

  // Embed any chunks that don't already carry pre-computed int8 vectors
  const needEmbedIdx: number[] = [];
  const textsToEmbed: string[] = [];
  const int8Vectors: Int8Array[] = new Array(body.chunks.length);

  for (let i = 0; i < body.chunks.length; i++) {
    const ch = body.chunks[i]!;
    if (ch.vecInt8B64) {
      int8Vectors[i] = base64ToInt8(ch.vecInt8B64);
    } else {
      needEmbedIdx.push(i);
      textsToEmbed.push((ch.embedText || ch.text).slice(0, 2000));
    }
  }

  if (textsToEmbed.length > 0) {
    const embedded = await embedTexts(env, targetModel, textsToEmbed);
    for (let k = 0; k < needEmbedIdx.length; k++) {
      int8Vectors[needEmbedIdx[k]!] = quantizeInt8(embedded[k]!);
    }
  }

  const now = Date.now();
  const stmts: D1PreparedStatement[] = [
    env.DB.prepare('DELETE FROM chunks WHERE video_id = ?').bind(body.videoId),
    env.DB.prepare('DELETE FROM chunks_fts WHERE video_id = ?').bind(body.videoId),
  ];

  for (let i = 0; i < body.chunks.length; i++) {
    const ch = body.chunks[i]!;
    const vec = int8Vectors[i]!;
    const bytes = new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength);
    const title = ch.title || body.title || '';
    const channelName = ch.channelName || body.channelName || '';
    const category = ch.category || '';
    const tags = Array.isArray(ch.tags) ? ch.tags : [];
    const entityTypes = Array.isArray(ch.entityTypes) ? ch.entityTypes : [];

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
        title,
        channelName,
        ch.kind,
        Math.floor(ch.startSec || 0),
        Math.ceil(ch.endSec || 0),
        category,
        JSON.stringify(tags),
        JSON.stringify(entityTypes),
        ch.text,
        ch.embedText || ch.text,
        bytes,
        vec.length,
        body.contentHash,
        now
      )
    );

    stmts.push(
      env.DB.prepare(
        'INSERT INTO chunks_fts (chunk_id, video_id, title, category, tags, text) VALUES (?, ?, ?, ?, ?, ?)'
      ).bind(ch.id, body.videoId, title, category, tags.join(' '), ch.text)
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
    ).bind(body.videoId, body.contentHash, targetModel, body.chunks.length, now)
  );

  // D1 batch limit safety: run in chunks of 80 statements
  for (let i = 0; i < stmts.length; i += 80) {
    await env.DB.batch(stmts.slice(i, i + 80));
  }

  return jsonResponse({
    ok: true,
    skipped: false,
    videoId: body.videoId,
    chunkCount: body.chunks.length,
    embeddingModel: targetModel,
  });
}

async function handleSearch(request: Request, env: Env): Promise<Response> {
  const body = (await request.json()) as SearchRequest;
  const query = (body?.query ?? '').trim();
  if (!query) {
    return jsonResponse({ ok: false, error: 'Query is required.' }, 400);
  }

  const topK = Math.min(Math.max(Math.floor(body.topK ?? 10), 1), 30);
  const filters = body.filters ?? {};
  const model = env.EMBEDDING_MODEL || DEFAULT_EMBEDDING_MODEL;

  const queryVecFloat =
    Array.isArray(body.queryVector) && body.queryVector.length > 0
      ? body.queryVector
      : (await embedTexts(env, model, [query]))[0]!;
  const queryVec = quantizeInt8(queryVecFloat);

  // 1. Load candidate chunks (with optional SQL category prefix filter)
  let rows: StoredChunkRow[];
  if (filters.category && filters.category !== 'all' && filters.category !== 'uncategorized') {
    const cat = filters.category.trim();
    const res = await env.DB.prepare(
      'SELECT id, video_id, title, channel_name, kind, start_sec, end_sec, category, tags_json, entity_types_json, text, vec_int8, dims FROM chunks WHERE lower(category) = lower(?) OR lower(category) LIKE lower(?)'
    )
      .bind(cat, `${cat} / %`)
      .all<StoredChunkRow>();
    rows = res.results ?? [];
  } else {
    const res = await env.DB.prepare(
      'SELECT id, video_id, title, channel_name, kind, start_sec, end_sec, category, tags_json, entity_types_json, text, vec_int8, dims FROM chunks'
    ).all<StoredChunkRow>();
    rows = res.results ?? [];
  }

  const tagFilter = filters.tag && filters.tag !== 'all' ? filters.tag.trim().toLowerCase() : '';
  const entityFilter =
    filters.entityType && filters.entityType !== 'all'
      ? filters.entityType.trim().toLowerCase()
      : '';

  const filtered = rows.filter((row) => {
    if (!matchesCategory(row.category, filters.category)) return false;
    if (tagFilter) {
      const tags = safeJsonArray(row.tags_json).map((t) => t.toLowerCase());
      if (!tags.includes(tagFilter)) return false;
    }
    if (entityFilter) {
      const types = safeJsonArray(row.entity_types_json).map((t) => t.toLowerCase());
      if (!types.includes(entityFilter)) return false;
    }
    return true;
  });

  // 2. Dense int8 Cosine ranking
  const vecRanked = filtered
    .map((row) => ({
      row,
      sim: cosineInt8(queryVec, toInt8Array(row.vec_int8)),
    }))
    .sort((a, b) => b.sim - a.sim)
    .slice(0, 32);

  const vecRankById = new Map<string, number>();
  vecRanked.forEach((item, idx) => vecRankById.set(item.row.id, idx + 1));

  // 3. FTS5 BM25 keyword ranking
  const kwRankById = new Map<string, number>();
  const ftsQuery = sanitizeFtsQuery(query);
  if (ftsQuery) {
    try {
      const ftsRes = await env.DB.prepare(
        'SELECT chunk_id FROM chunks_fts WHERE chunks_fts MATCH ? ORDER BY bm25(chunks_fts) LIMIT 32'
      )
        .bind(ftsQuery)
        .all<{ chunk_id: string }>();
      (ftsRes.results ?? []).forEach((r, idx) => kwRankById.set(r.chunk_id, idx + 1));
    } catch {
      // Malformed FTS query fallback: rely on dense vector hits
    }
  }

  // 4. Reciprocal Rank Fusion (0.65 dense + 0.35 BM25) + per-video diversity cap
  const rowById = new Map<string, StoredChunkRow>(filtered.map((r) => [r.id, r]));
  const candidateIds = new Set<string>([...vecRankById.keys(), ...kwRankById.keys()]);

  const fused = Array.from(candidateIds)
    .map((id) => {
      const row = rowById.get(id);
      if (!row) return null;
      const vRank = vecRankById.get(id);
      const kRank = kwRankById.get(id);
      const score =
        (vRank ? 0.65 / (60 + vRank) : 0) + (kRank ? 0.35 / (60 + kRank) : 0);
      return { row, score, vectorRank: vRank ?? null, keywordRank: kRank ?? null };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null)
    .sort((a, b) => b.score - a.score);

  const perVideoCount = new Map<string, number>();
  const hits = [];
  for (const item of fused) {
    const c = perVideoCount.get(item.row.video_id) ?? 0;
    if (c >= MAX_CHUNKS_PER_VIDEO_RESULT) continue;
    perVideoCount.set(item.row.video_id, c + 1);
    hits.push({
      score: Number(item.score.toFixed(6)),
      vectorRank: item.vectorRank,
      keywordRank: item.keywordRank,
      chunk: {
        id: item.row.id,
        videoId: item.row.video_id,
        title: item.row.title,
        channelName: item.row.channel_name,
        kind: item.row.kind,
        startSec: item.row.start_sec,
        endSec: item.row.end_sec,
        category: item.row.category,
        tags: safeJsonArray(item.row.tags_json),
        text: item.row.text,
      },
    });
    if (hits.length >= topK) break;
  }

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

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const authorized = await timingSafeBearerCheck(
      request.headers.get('Authorization'),
      env.RAG_API_KEY
    );
    if (!authorized) {
      return jsonResponse({ ok: false, error: 'Unauthorized' }, 401);
    }

    const url = new URL(request.url);
    try {
      if (request.method === 'GET' && url.pathname === '/health') {
        return await handleHealth(env);
      }
      if (request.method === 'POST' && url.pathname === '/index') {
        return await handleIndex(request, env);
      }
      if (request.method === 'POST' && url.pathname === '/search') {
        return await handleSearch(request, env);
      }
      const delMatch = url.pathname.match(/^\/video\/([A-Za-z0-9_-]{4,32})$/);
      if (request.method === 'DELETE' && delMatch?.[1]) {
        return await handleDeleteVideo(delMatch[1], env);
      }
      return jsonResponse({ ok: false, error: 'Not found' }, 404);
    } catch (err) {
      return jsonResponse(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        500
      );
    }
  },
} satisfies ExportedHandler<Env>;
