import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleRequest, type AiLike, type D1Like, type D1StatementLike, type Env } from '../cloudflare-rag/src/index';
import { BGE_QUERY_PREFIX, LIMITS, quantizeInt8 as quantizeVec } from '../cloudflare-rag/src/lib';
import { resetCloudflareUsageCache } from '../cloudflare-rag/src/cf-analytics';
import { deleteVideoFromRag, indexEntryToRag, pullCloudSync, pushCloudSync, searchRag, searchSpaceRag } from '../src/shared/rag-client';
import type { KnowledgeEntry } from '../src/shared/types';

/*
 * Fetch-handler tests with in-memory fakes:
 *  - D1: backed by node:sqlite (real SQLite with FTS5 + json_each) with every migration in
 *        cloudflare-rag/migrations/ applied in order, so the Worker's SQL (and the FTS triggers) run
 *        for real. BLOBs are returned as number[] like D1 does. db.batch is one transaction, like D1.
 *  - AI: deterministic bag-of-words "embedding" (hashing trick) that records every input.
 * The suite is skipped on runtimes without node:sqlite.
 */

type SqliteDb = {
  exec(sql: string): void;
  prepare(sql: string): {
    all(...p: unknown[]): Record<string, unknown>[];
    get(...p: unknown[]): Record<string, unknown> | undefined;
    run(...p: unknown[]): unknown;
  };
};

let DatabaseSync: (new (path: string) => SqliteDb) | null = null;
/** Migration files in apply order (wrangler applies `migrations/*.sql` in file-name order). */
let migrations: Array<{ name: string; sql: string }> = [];
let readRepoFile: (rel: string) => string = () => '';
try {
  const sqliteMod = (await import('node:sqlite' as string)) as { DatabaseSync: new (path: string) => SqliteDb };
  const fsMod = (await import('node:fs' as string)) as {
    readFileSync(p: URL, enc: string): string;
    readdirSync(p: URL): string[];
  };
  DatabaseSync = sqliteMod.DatabaseSync;
  const dir = new URL('../cloudflare-rag/migrations/', import.meta.url);
  migrations = fsMod
    .readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((name) => ({ name, sql: fsMod.readFileSync(new URL(name, dir), 'utf8') }));
  readRepoFile = (rel) => fsMod.readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
} catch {
  DatabaseSync = null;
}

function applyMigrations(db: SqliteDb, upTo = Infinity): void {
  for (const m of migrations) {
    if (Number.parseInt(m.name, 10) > upTo) break;
    db.exec(m.sql);
  }
}

const DIMS = 768;
const API_KEY = 'test-key-123';
const EXT_ORIGIN = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
const BASE = 'https://rag.example.workers.dev';

interface FakeD1 extends D1Like {
  sqlLog: string[];
  batchCalls: number;
  onAll?: (sql: string) => Promise<void> | void;
  /** Throw from inside a batch when this returns true (simulates a D1 statement failure). */
  failOn?: (sql: string, params: unknown[]) => boolean;
  raw: SqliteDb;
}

function normalizeRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) out[k] = v instanceof Uint8Array ? Array.from(v) : v;
  return out;
}

function createFakeD1(existing?: SqliteDb): FakeD1 {
  const db = existing ?? new DatabaseSync!(':memory:');
  if (!existing) applyMigrations(db);
  const fake: FakeD1 = {
    sqlLog: [],
    batchCalls: 0,
    raw: db,
    prepare(sql: string): D1StatementLike {
      const make = (params: unknown[]): D1StatementLike & { runSync(): void } => ({
        bind: (...values: unknown[]) => make(values),
        async all<T>() {
          fake.sqlLog.push(sql);
          if (fake.onAll) await fake.onAll(sql);
          return { results: db.prepare(sql).all(...params).map(normalizeRow) as T[] };
        },
        async first<T>() {
          fake.sqlLog.push(sql);
          const row = db.prepare(sql).get(...params);
          return (row ? normalizeRow(row) : null) as T | null;
        },
        runSync() {
          fake.sqlLog.push(sql);
          if (fake.failOn?.(sql, params)) throw new Error('D1_ERROR: injected failure');
          db.prepare(sql).run(...params);
        },
      });
      return make([]);
    },
    async batch(statements: D1StatementLike[]) {
      fake.batchCalls += 1;
      db.exec('BEGIN');
      try {
        for (const s of statements) (s as unknown as { runSync(): void }).runSync();
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
      return [];
    },
  };
  return fake;
}

function hashWord(w: string): number {
  let h = 2166136261;
  for (let i = 0; i < w.length; i++) h = Math.imul(h ^ w.charCodeAt(i), 16777619);
  return (h >>> 0) % DIMS;
}

function fakeEmbed(text: string, dims = DIMS): number[] {
  const body = text.startsWith(BGE_QUERY_PREFIX) ? text.slice(BGE_QUERY_PREFIX.length) : text;
  const v = new Array<number>(dims).fill(0);
  for (const w of body.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    if (['the', 'a', 'and', 'of', 'to', 'video', 'channel', 'chapter', 'category', 'tags'].includes(w)) continue;
    v[hashWord(w) % dims]! += 1;
  }
  return v;
}

interface FakeAi extends AiLike {
  calls: Array<{ model: string; text: string[] }>;
  dims: number;
  delayMs: number;
  timeline: string[];
}

function createFakeAi(): FakeAi {
  const ai: FakeAi = {
    calls: [],
    dims: DIMS,
    delayMs: 0,
    timeline: [],
    async run(model: string, inputs: { text: string[] }) {
      ai.calls.push({ model, text: inputs.text });
      ai.timeline.push('ai:start');
      if (ai.delayMs) await new Promise((r) => setTimeout(r, ai.delayMs));
      ai.timeline.push('ai:end');
      return { shape: [inputs.text.length, ai.dims], data: inputs.text.map((t) => fakeEmbed(t, ai.dims)) };
    },
  };
  return ai;
}

const ctx = { waitUntil: (_p: Promise<unknown>) => {} };

function req(path: string, init: { method?: string; body?: unknown; rawBody?: string; origin?: string; auth?: string | null } = {}): Request {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (init.auth !== null) headers.Authorization = `Bearer ${init.auth ?? API_KEY}`;
  if (init.origin) headers.Origin = init.origin;
  const method = init.method ?? (init.body !== undefined || init.rawBody !== undefined ? 'POST' : 'GET');
  return new Request(`${BASE}${path}`, {
    method,
    headers,
    ...(init.rawBody !== undefined ? { body: init.rawBody } : init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
}

async function call(env: Env, path: string, init: Parameters<typeof req>[1] = {}) {
  const res = await handleRequest(req(path, init), env, ctx);
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { res, json, text };
}

function chunk(videoId: string, i: number, text: string, extra: Record<string, unknown> = {}) {
  return { id: `${videoId}:tx:${i}`, kind: 'transcript', startSec: i * 60, endSec: i * 60 + 60, text, ...extra };
}

async function indexVideo(env: Env, videoId: string, chunks: unknown[], extra: Record<string, unknown> = {}) {
  const r = await call(env, '/index', { body: { videoId, contentHash: `h-${videoId}`, title: `Video ${videoId}`, chunks, ...extra } });
  expect(r.res.status, r.text).toBe(200);
  return r;
}

describe.skipIf(!DatabaseSync)('worker fetch handler (in-memory D1 + AI fakes)', () => {
  let db: FakeD1;
  let ai: FakeAi;
  let env: Env;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    db = createFakeD1();
    ai = createFakeAi();
    env = { DB: db, AI: ai, RAG_API_KEY: API_KEY };
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    errorSpy.mockRestore();
    warnSpy.mockRestore();
  });

  describe('auth', () => {
    it('rejects missing and wrong bearer tokens with 401', async () => {
      expect((await call(env, '/health', { auth: null })).res.status).toBe(401);
      expect((await call(env, '/health', { auth: 'nope' })).res.status).toBe(401);
      expect((await call(env, '/search', { auth: 'nope', body: { query: 'x' } })).res.status).toBe(401);
      expect(ai.calls).toHaveLength(0);
    });

    it('accepts the right key and reports the pinned model', async () => {
      const r = await call(env, '/health');
      expect(r.res.status).toBe(200);
      expect(r.json).toMatchObject({ ok: true, embeddingModel: '@cf/baai/bge-base-en-v1.5', dims: 768, chunkCount: 0 });
    });
  });

  describe('CORS origin allow-list (S-4)', () => {
    it('refuses a foreign origin and sends no CORS headers', async () => {
      const r = await call(env, '/health', { origin: 'https://evil.example' });
      expect(r.res.status).toBe(403);
      expect(r.res.headers.get('Access-Control-Allow-Origin')).toBeNull();
      expect(r.res.headers.get('Access-Control-Allow-Credentials')).toBeNull();
      const pre = await handleRequest(
        new Request(`${BASE}/search`, { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } }),
        env,
        ctx
      );
      expect(pre.status).toBe(403);
      expect(pre.headers.get('Access-Control-Allow-Origin')).toBeNull();
    });

    it('echoes an extension origin with credentials, on success, 401 and preflight', async () => {
      const ok = await call(env, '/health', { origin: EXT_ORIGIN });
      expect(ok.res.status).toBe(200);
      expect(ok.res.headers.get('Access-Control-Allow-Origin')).toBe(EXT_ORIGIN);
      expect(ok.res.headers.get('Access-Control-Allow-Credentials')).toBe('true');
      const unauth = await call(env, '/health', { origin: EXT_ORIGIN, auth: 'bad' });
      expect(unauth.res.status).toBe(401);
      expect(unauth.res.headers.get('Access-Control-Allow-Origin')).toBe(EXT_ORIGIN);
      const pre = await handleRequest(new Request(`${BASE}/search`, { method: 'OPTIONS', headers: { Origin: EXT_ORIGIN } }), env, ctx);
      expect(pre.status).toBe(204);
      expect(pre.headers.get('Access-Control-Allow-Origin')).toBe(EXT_ORIGIN);
      expect(pre.headers.get('Access-Control-Allow-Headers')).toContain('Authorization');
    });

    it('honours ALLOWED_ORIGINS but never a wildcard', async () => {
      env.ALLOWED_ORIGINS = 'https://dash.example.com, *';
      const ok = await call(env, '/health', { origin: 'https://dash.example.com' });
      expect(ok.res.status).toBe(200);
      expect(ok.res.headers.get('Access-Control-Allow-Origin')).toBe('https://dash.example.com');
      expect((await call(env, '/health', { origin: 'https://random.example' })).res.status).toBe(403);
    });

    it('serves requests without an Origin header (curl / GitHub Action) without CORS headers', async () => {
      const r = await call(env, '/health');
      expect(r.res.status).toBe(200);
      expect(r.res.headers.get('Access-Control-Allow-Origin')).toBeNull();
    });
  });

  describe('payload caps (S-5)', () => {
    it('rejects an oversized search body with 413 before embedding', async () => {
      const r = await call(env, '/search', { rawBody: JSON.stringify({ query: 'x', pad: 'y'.repeat(LIMITS.maxSearchBodyBytes) }) });
      expect(r.res.status).toBe(413);
      expect(ai.calls).toHaveLength(0);
    });

    it('rejects too many chunks with 413 and truncates over-long chunk text', async () => {
      const many = Array.from({ length: LIMITS.maxChunksPerVideo + 1 }, (_, i) => chunk('v1_vid', i, 'hello'));
      expect((await call(env, '/index', { body: { videoId: 'v1_vid', contentHash: 'h', chunks: many } })).res.status).toBe(413);
      const long = [chunk('v1_vid', 0, 'x'.repeat(LIMITS.maxChunkTextChars + 1))];
      expect(ai.calls).toHaveLength(0);
      expect((await call(env, '/index', { body: { videoId: 'v1_vid', contentHash: 'h', chunks: long } })).res.status).toBe(200);
      const stored = db.raw.prepare('SELECT LENGTH(text) AS n FROM chunks WHERE video_id = ?').get('v1_vid')!;
      expect(stored.n).toBe(LIMITS.maxChunkTextChars);
    });

    it('rejects too many sync entries with 413; an entry with invalid chunks is synced but not indexed', async () => {
      const entries = Array.from({ length: LIMITS.maxEntriesPerPush + 1 }, (_, i) => ({ videoId: `v${i}`, contentHash: 'h', entry: { videoId: `v${i}` } }));
      expect((await call(env, '/sync/push', { body: { entries } })).res.status).toBe(413);
      const bad = await call(env, '/sync/push', {
        body: { entries: [{ videoId: 'v1_vid', contentHash: 'h', entry: { videoId: 'v1_vid' }, chunks: [{ id: 'a', kind: 'chapter' }] }] },
      });
      expect(bad.res.status).toBe(200);
      expect(bad.json.notIndexed).toHaveLength(1);
      expect(bad.json.notIndexed[0].videoId).toBe('v1_vid');
      expect(bad.json.notIndexed[0].error).toContain('entries[0]');
      expect(bad.json.indexedCount).toBe(0);
      expect(db.raw.prepare('SELECT COUNT(*) AS n FROM kb_entries').get()!.n).toBe(1);
      expect(db.raw.prepare('SELECT COUNT(*) AS n FROM chunks').get()!.n).toBe(0);
      expect(ai.calls).toHaveLength(0);
    });

    it('rejects a client-chosen embedding model and never calls it', async () => {
      const r = await call(env, '/index', {
        body: { videoId: 'v1_vid', contentHash: 'h', embeddingModel: '@cf/meta/llama-3-8b-instruct', chunks: [chunk('v1_vid', 0, 'hello')] },
      });
      expect(r.res.status).toBe(400);
      expect(ai.calls).toHaveLength(0);
    });

    it('returns 400 for invalid JSON', async () => {
      const r = await call(env, '/search', { rawBody: '{not json' });
      expect(r.res.status).toBe(400);
      expect(r.json.error).toBe('Invalid JSON body.');
    });
  });

  describe('generic 500s (S-14)', () => {
    it('hides internal error detail from the client and logs it', async () => {
      const broken: D1Like = {
        prepare() {
          throw new Error('D1_ERROR: no such table: chunks: SQLITE_ERROR SELECT secret_column FROM chunks');
        },
        async batch() {
          return [];
        },
      };
      const r = await call({ ...env, DB: broken }, '/health');
      expect(r.res.status).toBe(500);
      expect(r.json.error).toBe('Internal error');
      expect(typeof r.json.requestId).toBe('string');
      expect(r.text).not.toContain('no such table');
      expect(r.text).not.toContain('secret_column');
      expect(errorSpy).toHaveBeenCalled();
      expect(String(errorSpy.mock.calls[0]![0])).toContain(r.json.requestId);
    });

    it('reports a misconfigured EMBEDDING_MODEL as a generic server error', async () => {
      const r = await call({ ...env, EMBEDDING_MODEL: '@cf/meta/llama-3-8b-instruct' }, '/search', { body: { query: 'x' } });
      expect(r.res.status).toBe(500);
      expect(r.text).not.toContain('llama');
    });
  });

  describe('dimension checks (R-5)', () => {
    it('rejects a queryVector of the wrong dimension (400)', async () => {
      const r = await call(env, '/search', { body: { query: 'rust', queryVector: [0.1, 0.2, 0.3] } });
      expect(r.res.status).toBe(400);
      expect(r.json.error).toContain('expected 768');
    });

    it('rejects pre-computed vectors of the wrong dimension (400)', async () => {
      const b64 = btoa(String.fromCharCode(...new Array(384).fill(1)));
      const r = await call(env, '/index', { body: { videoId: 'v1_vid', contentHash: 'h', chunks: [chunk('v1_vid', 0, 'hello', { vecInt8B64: b64 })] } });
      expect(r.res.status).toBe(400);
      expect(r.json.error).toContain('384');
    });

    it('fails with 502 when Workers AI returns the wrong dimension, without writing', async () => {
      ai.dims = 384;
      const r = await call(env, '/index', { body: { videoId: 'v1_vid', contentHash: 'h', chunks: [chunk('v1_vid', 0, 'hello')] } });
      expect(r.res.status).toBe(502);
      expect(db.raw.prepare('SELECT COUNT(*) AS n FROM chunks').get()!.n).toBe(0);
    });

    it('ignores stored rows whose dims differ from the model', async () => {
      await indexVideo(env, 'good', [chunk('good', 0, 'rust borrow checker lifetimes')]);
      const legacy = new Uint8Array(new Int8Array(384).fill(5).buffer);
      db.raw
        .prepare(
          `INSERT INTO chunks (id, video_id, title, kind, text, embed_text, vec_int8, dims, content_hash, updated_at)
           VALUES ('legacy:0', 'legacy', 'Legacy', 'transcript', 'old text', 'old text', ?, 384, 'h', 0)`
        )
        .run(legacy);
      const r = await call(env, '/search', { body: { query: 'rust borrow checker' } });
      expect(r.res.status).toBe(200);
      expect(r.json.hits.map((h: any) => h.chunk.id)).toEqual(['good:tx:0']);
    });
  });

  describe('retrieval behaviour', () => {
    it('embeds queries with the bge prefix and passages without it (R-14)', async () => {
      await indexVideo(env, 'v1_vid', [chunk('v1_vid', 0, 'rust borrow checker')]);
      await call(env, '/search', { body: { query: 'rust ownership' } });
      const indexCall = ai.calls[0]!;
      const searchCall = ai.calls[1]!;
      expect(indexCall.model).toBe('@cf/baai/bge-base-en-v1.5');
      expect(indexCall.text.every((t) => !t.startsWith(BGE_QUERY_PREFIX))).toBe(true);
      expect(searchCall.text).toEqual([`${BGE_QUERY_PREFIX}rust ownership`]);
    });

    it('returns no hits for an unrelated query instead of padding with dense noise (R-11)', async () => {
      await indexVideo(env, 'v1_vid', [chunk('v1_vid', 0, 'rust borrow checker lifetimes'), chunk('v1_vid', 1, 'tokio async runtime')]);
      const off = await call(env, '/search', { body: { query: 'sourdough bread hydration' } });
      expect(off.res.status).toBe(200);
      expect(off.json.hits).toEqual([]);
      const on = await call(env, '/search', { body: { query: 'rust lifetimes' } });
      expect(on.json.hits[0].chunk.id).toBe('v1_vid:tx:0');
      expect(on.json.hits[0].similarity).toBeGreaterThan(0.4);
    });

    it('applies category filters inside the BM25 query so filtered hits are not starved (R-12)', async () => {
      // 40 short, keyword-dense chunks in another category would fill all 32 BM25 slots before filtering.
      for (let v = 0; v < 8; v++) {
        await indexVideo(
          env,
          `cook${v}`,
          Array.from({ length: 5 }, (_, i) => chunk(`cook${v}`, i, `kubernetes kubernetes kubernetes ${i}`, { category: 'Cooking' }))
        );
      }
      const filler = Array.from({ length: 200 }, (_, i) => `filler${i}`).join(' ');
      await indexVideo(env, 'infra', [chunk('infra', 0, `kubernetes ${filler}`, { category: 'Tech / Infra' })]);
      const r = await call(env, '/search', { body: { query: 'kubernetes', filters: { category: 'Tech' } } });
      expect(r.res.status).toBe(200);
      expect(r.json.hits).toHaveLength(1);
      expect(r.json.hits[0].chunk.id).toBe('infra:tx:0');
      expect(r.json.hits[0].keywordRank).toBe(1);
    });

    it('applies tag and entity filters to both branches', async () => {
      await indexVideo(env, 'a_vid', [chunk('a_vid', 0, 'vector database benchmarks', { tags: ['Databases'], entityTypes: ['tool'] })]);
      await indexVideo(env, 'b_vid', [chunk('b_vid', 0, 'vector database benchmarks', { tags: ['ml'], entityTypes: ['model'] })]);
      const byTag = await call(env, '/search', { body: { query: 'vector database', filters: { tag: 'databases' } } });
      expect(byTag.json.hits.map((h: any) => h.chunk.videoId)).toEqual(['a_vid']);
      const byEntity = await call(env, '/search', { body: { query: 'vector database', filters: { entityType: 'model' } } });
      expect(byEntity.json.hits.map((h: any) => h.chunk.videoId)).toEqual(['b_vid']);
      const uncategorized = await call(env, '/search', { body: { query: 'vector database', filters: { category: 'uncategorized' } } });
      expect(uncategorized.json.hits).toHaveLength(2);
    });

    it('matches dotted versions and survives FTS operator input (R-13)', async () => {
      await indexVideo(env, 'glm_vid', [chunk('glm_vid', 0, 'GLM 5.4 release notes and benchmarks')]);
      const r = await call(env, '/search', { body: { query: 'GLM 5.4' } });
      expect(r.json.hits[0].chunk.id).toBe('glm_vid:tx:0');
      expect(r.json.hits[0].keywordRank).toBe(1);
      const weird = await call(env, '/search', { body: { query: 'NEAR( "glm" * ^ : OR AND' } });
      expect(weird.res.status).toBe(200);
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it('clamps topK, including non-numeric values (R-21)', async () => {
      for (let v = 0; v < 20; v++) {
        await indexVideo(env, `vid${v}`, Array.from({ length: 3 }, (_, i) => chunk(`vid${v}`, i, `graph neural networks part ${i} of ${v}`)));
      }
      const nan = await call(env, '/search', { body: { query: 'graph neural networks', topK: 'abc' } });
      expect(nan.res.status).toBe(200);
      expect(nan.json.hits).toHaveLength(10);
      const zero = await call(env, '/search', { body: { query: 'graph neural networks', topK: 0 } });
      expect(zero.json.hits).toHaveLength(1);
      const huge = await call(env, '/search', { body: { query: 'graph neural networks', topK: 1000 } });
      expect(huge.json.hits.length).toBeGreaterThan(10);
      expect(huge.json.hits.length).toBeLessThanOrEqual(LIMITS.maxTopK);
      const perVideo = new Map<string, number>();
      for (const h of huge.json.hits) perVideo.set(h.chunk.videoId, (perVideo.get(h.chunk.videoId) ?? 0) + 1);
      expect(Math.max(...perVideo.values())).toBeLessThanOrEqual(3);
    });

    it('scores on id/video_id/vector only and fetches text just for the final hits (R-3)', async () => {
      for (let v = 0; v < 5; v++) {
        await indexVideo(env, `vid${v}`, Array.from({ length: 4 }, (_, i) => chunk(`vid${v}`, i, `postgres indexing tips ${i}`)));
      }
      db.sqlLog = [];
      const r = await call(env, '/search', { body: { query: 'postgres indexing', topK: 3 } });
      expect(r.json.hits).toHaveLength(3);
      const vectorSql = db.sqlLog.find((s) => s.includes('vec_int8'))!;
      expect(vectorSql).toBeDefined();
      expect(vectorSql).not.toMatch(/\btext\b/);
      expect(vectorSql).not.toMatch(/\btitle\b/);
      const detailSql = db.sqlLog.find((s) => s.includes('WHERE id IN'))!;
      expect(detailSql).toMatch(/\btext\b/);
      expect((detailSql.match(/\?/g) ?? []).length).toBe(3);
    });

    it('runs query embedding, vector load and FTS concurrently (R-16)', async () => {
      await indexVideo(env, 'v1_vid', [chunk('v1_vid', 0, 'rust borrow checker')]);
      ai.timeline = [];
      ai.delayMs = 30;
      db.onAll = (sql) => {
        if (sql.includes('vec_int8')) ai.timeline.push('db:vectors');
        if (sql.includes('MATCH')) ai.timeline.push('db:fts');
      };
      const r = await call(env, '/search', { body: { query: 'rust borrow' } });
      expect(r.res.status).toBe(200);
      const aiEnd = ai.timeline.indexOf('ai:end');
      expect(ai.timeline.indexOf('db:vectors')).toBeLessThan(aiEnd);
      expect(ai.timeline.indexOf('db:fts')).toBeLessThan(aiEnd);
    });
  });

  describe('CM-158 read-only membership', () => {
    const path = '/search/space-v1';
    const a = 'cmPilot0001', b = 'cmPilot0002';
    const body = { contract: 'space-v1', query: 'memory', videoIds: [a] };
    const tokens = ['a'.repeat(43), 'b'.repeat(43)];
    const grants = async () => Promise.all(tokens.map(async (token, i) => ({
      principal: 'fixture-' + i, spaceId: 'space-' + i, videoIds: [i === 0 ? a : b],
      keySha256: Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))),
        byte => byte.toString(16).padStart(2, '0')).join(''),
    })));
    async function enable() {
      env.RAG_ACCESS_MODE = 'members-v1';
      env.RAG_MEMBERS_JSON = JSON.stringify(await grants());
      ai.calls.length = db.sqlLog.length = 0;
      db.batchCalls = 0;
    }
    function privateReply(res: Response) {
      expect(res.headers.get('Cache-Control')).toBe('private, no-store');
      expect(res.headers.get('Vary')).toContain('Authorization');
    }

    it('authenticates two principals on the same URL with the same query and restricts all three SQL reads', async () => {
      for (const id of [a, b]) await indexVideo(env, id, [chunk(id, 0, 'memory ' + id)]);
      await enable();
      for (const [i, id] of [a, b].entries()) {
        const { json, res, text } = await call(env, path, { auth: tokens[i], origin: EXT_ORIGIN,
          body: { ...body, videoIds: [id], ...(i ? { spaceId: 'space-1' } : {}) } });
        expect(res.status).toBe(200);
        privateReply(res);
        expect(json.hits).toMatchObject([{ keywordRank: 1, vectorRank: 1, chunk: { videoId: id } }]);
        expect(text).not.toContain(i ? a : b);
      }
      expect(db.sqlLog).toHaveLength(6);
      expect(db.sqlLog.every(sql => sql.includes('c.video_id IN (SELECT value FROM json_each(?))'))).toBe(true);
      expect(db.batchCalls).toBe(0);
    });

    it('denies the owner, forged selections, broad reads and writes before D1 or AI', async () => {
      await enable();
      const auth = tokens[0];
      for (const key of [null, API_KEY, 'z'.repeat(43)]) {
        const r = await call(env, path, { auth: key, body });
        expect(r.res.status).toBe(401);
        privateReply(r.res);
      }
      for (const override of [{ videoIds: [b] }, { videoIds: [a, b] }, { principal: 'fixture-1' },
        { spaceId: 'space-1' }, { filters: { videoIds: [b] } }]) {
        const r = await call(env, path, { auth, body: { ...body, ...override } });
        expect(r.res.status).toBe(403);
        expect(r.json).toEqual({ ok: false, error: 'Access denied.' });
        privateReply(r.res);
      }
      for (const route of ['/health', '/limits', '/sync/pull', '/sync/push', '/search', '/index',
        '/frame-artifact', '/frame-image/' + b + '/test', '/video/' + a, '/export', path + '?spaceId=space-1']) {
        for (const method of ['GET', 'POST', 'DELETE', 'PUT']) {
          const r = await call(env, route, { method, auth, body: method === 'POST' ? body : undefined });
          expect(r.res.status).toBe(403);
        }
      }
      expect((await call(env, path, { auth: null })).json).toEqual({ contract: 'space-v1' });
      expect(db.sqlLog).toEqual([]);
      expect(db.batchCalls).toBe(0);
      expect(ai.calls).toEqual([]);
    });

    it('fails closed on partial, malformed and ambiguous policies without exposing configuration', async () => {
      const [x, y] = await grants();
      const mode = 'members-v1';
      for (const patch of [
        { RAG_ACCESS_MODE: mode }, { RAG_MEMBERS_JSON: JSON.stringify([x]) },
        { RAG_ACCESS_MODE: 'other', RAG_MEMBERS_JSON: JSON.stringify([x]) },
        ...['', 'broken', 'null', '[]', ...[[x, x], [x, { ...y, principal: x!.principal }],
          [x, { ...y, keySha256: x!.keySha256 }], [{ ...x, videoIds: [] }], [{ ...x, videoIds: [a, a] }],
          [{ ...x, spaceId: 'all' }], [{ ...x, keySha256: 'bad' }], [{ ...x, videoIds: ['*'] }]]
          .map(rows => JSON.stringify(rows))].map(RAG_MEMBERS_JSON => ({ RAG_ACCESS_MODE: mode, RAG_MEMBERS_JSON })),
      ]) {
        const r = await call({ ...env, ...patch }, path, { body, auth: tokens[0] });
        expect(r.res.status).toBe(503);
        expect(r.json).toEqual({ ok: false, error: 'Membership configuration unavailable.' });
        privateReply(r.res);
        expect((await call({ ...env, ...patch }, '/health')).res.status).not.toBe(200);
      }
      expect(db.sqlLog).toEqual([]);
      expect(ai.calls).toEqual([]);
    });

    it('never scores foreign rows returned by a stale adapter', async () => {
      for (const id of [a, b]) await indexVideo(env, id, [chunk(id, 0, 'memory ' + id)]);
      await enable();
      const prepare = db.prepare.bind(db);
      db.prepare = sql => {
        const statement = prepare(sql);
        const bind = statement.bind.bind(statement);
        statement.bind = (...params) => bind(...params.map(v => v === JSON.stringify([a]) ? JSON.stringify([b]) : v));
        return statement;
      };
      const rejected = await call(env, path, { auth: tokens[0], body });
      expect(rejected.res.status).toBe(403);
      expect(rejected.text).not.toContain(b);
      expect(db.sqlLog.some(sql => sql.includes('WHERE id IN'))).toBe(false);
    });

    it('refuses a reused owner key, removed member bindings and revoked ID grants', async () => {
      await enable();
      const auth = tokens[0];
      expect((await call({ ...env, RAG_API_KEY: auth }, path, { auth, body })).res.status).toBe(401);
      const [x] = await grants();
      env.RAG_MEMBERS_JSON = JSON.stringify([{ ...x, videoIds: [b] }]);
      expect((await call(env, path, { auth, body })).res.status).toBe(403);
      delete env.RAG_MEMBERS_JSON;
      expect((await call(env, path, { auth, body })).res.status).toBe(503);
      expect(db.sqlLog).toEqual([]);
      expect(ai.calls).toEqual([]);
    });

    it.each(['vec_int8', 'WHERE id IN'])('discards revoked grants during %s and refuses cached replay', async phase => {
      await indexVideo(env, a, [chunk(a, 0, 'memory private')]);
      await enable();
      const search = () => call(env, path, { auth: tokens[0], body });
      expect((await search()).json.hits).toHaveLength(1);
      const remaining = JSON.stringify((await grants()).slice(1));
      db.sqlLog.length = 0;
      db.onAll = sql => { if (sql.includes(phase)) env.RAG_MEMBERS_JSON = remaining; };
      const rejected = await search();
      expect(rejected.res.status).toBe(403);
      privateReply(rejected.res);
      expect(rejected.json).toEqual({ ok: false, error: 'Access denied.' });
      if (phase === 'vec_int8') expect(db.sqlLog.some(sql => sql.includes('WHERE id IN'))).toBe(false);
      db.sqlLog.length = ai.calls.length = 0;
      const replay = await search();
      expect(replay.res.status).toBe(401);
      privateReply(replay.res);
      expect(db.sqlLog).toEqual([]);
      expect(ai.calls).toEqual([]);
    });
  });

  describe('CM-117 scoped retrieval', () => {
    const path = '/search/space-v1';
    const body = { query: 'memory', topK: 12, contract: 'space-v1', videoIds: ['local1'] };

    it('ranks the eligible hit before dense and FTS limits bury it under 12 foreign hits', async () => {
      for (let n = 0; n < 4; n++) {
        const id = 'away' + n;
        await indexVideo(env, id, Array.from({ length: 8 }, (_, i) => chunk(id, i, 'memory')));
      }
      await indexVideo(env, 'local1', [chunk('local1', 0, 'memory clip startup')]);
      const global = await call(env, '/search', { body: { query: body.query, topK: 12 } });
      expect(global.json.hits).toHaveLength(12);
      expect(global.json.hits.every((h: { chunk: { videoId: string } }) => h.chunk.videoId.startsWith('away'))).toBe(true);
      const fetchFn: typeof fetch = async (url, init) => handleRequest(new Request(url, init), env, ctx);
      const hits = await searchSpaceRag(BASE, API_KEY, body.query, {}, body.videoIds, async () => {}, fetchFn);
      expect(hits).toMatchObject([{ vectorRank: 1, keywordRank: 1, chunk: { videoId: 'local1' } }]);
      const filtered = await call(env, path, { body: { ...body, filters: { category: 'Cooking' } } });
      expect(filtered.json).toEqual({ ok: true, contract: 'space-v1', hits: [] });
    });

    it('advertises only the contract without auth and rejects unsafe scopes before embedding', async () => {
      expect((await call(env, path, { auth: null })).json).toEqual({ contract: 'space-v1' });
      expect((await call(env, path, { auth: null, body })).res.status).toBe(401);
      for (const invalid of [{}, { ...body, contract: 'future' }, ...[null, [], ['local1', 'local1'], ['bad:id'],
        [42], Array.from({ length: 1025 }, (_, i) => 'foo-' + i)].map(videoIds => ({ ...body, videoIds }))]) {
        expect((await call(env, path, { body: invalid })).res.status).toBe(400);
      }
      expect((await call(env, '/search', { body })).res.status).toBe(400);
      expect(ai.calls).toHaveLength(0);
    });

    it('drops a replaced chunk between ranking and details', async () => {
      await indexVideo(env, 'local1', [chunk('local1', 0, 'memory')]);
      db.onAll = sql => {
        if (sql.includes('WHERE id IN')) db.raw.exec("UPDATE chunks SET text='replaced', content_hash='new'");
      };
      expect((await call(env, path, { body })).json.hits).toEqual([]);
    });
  });

  describe('backward compatibility with src/shared/rag-client.ts', () => {
    function makeEntry(): KnowledgeEntry {
      return {
        videoId: 'vid12345',
        url: 'https://www.youtube.com/watch?v=vid12345',
        title: 'Fast Local Coding Agents Explained',
        channelName: 'AI Builder',
        channelUrl: '',
        durationSec: 240,
        savedAt: 1000,
        updatedAt: 2000,
        aiProviderUsed: 'test',
        category: 'AI & Tech / Coding Agents',
        tldr: 'Compares Qwen3-Coder and Aider running locally on an RTX 4090.',
        chapters: [
          { id: 'ch1', title: 'Qwen3-Coder Benchmarks', startTime: 0, endTime: 120, source: 'ai', summary: 'Qwen3-Coder hits 68% on SWE-bench locally.' },
          { id: 'ch2', title: 'Aider Live Demo', startTime: 120, endTime: 240, source: 'ai', summary: 'Live refactor demo using Aider + Ollama.' },
        ],
        aiSponsors: [],
        sponsorBlockCount: 0,
        sponsorTimeStrippedSec: 0,
        keyTakeaways: [],
        entities: [{ name: 'Qwen3-Coder', type: 'model', note: 'Local coding LLM', timestampSec: 15 }],
        tags: ['coding-agents'],
        cleanedTranscript: [
          { startSec: 5, durationSec: 10, text: 'Today we test Qwen3-Coder on SWE-bench.' },
          { startSec: 130, durationSec: 15, text: 'Now let us wire Aider to Ollama on port 11434.' },
        ],
      } as KnowledgeEntry;
    }

    it('indexes and searches through the real client, from an extension origin', async () => {
      const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
        const r = new Request(url, init);
        const headers = new Headers(r.headers);
        headers.set('Origin', EXT_ORIGIN);
        return handleRequest(new Request(r, { headers }), env, ctx);
      }) as typeof fetch;
      const idx = await indexEntryToRag(BASE, API_KEY, makeEntry(), fetchFn);
      expect(idx.skipped).toBe(false);
      expect(idx.chunkCount).toBeGreaterThan(2);
      const again = await indexEntryToRag(BASE, API_KEY, makeEntry(), fetchFn);
      expect(again.skipped).toBe(true);

      const hits = await searchRag(BASE, API_KEY, 'Aider Ollama demo', { category: 'AI & Tech' }, 5, fetchFn);
      expect(hits.length).toBeGreaterThan(0);
      const h = hits[0]!;
      expect(h.chunk.videoId).toBe('vid12345');
      expect(h.chunk.text).toMatch(/Aider/);
      expect(typeof h.score).toBe('number');
      expect(h).toHaveProperty('vectorRank');
      expect(h).toHaveProperty('keywordRank');
      expect(Array.isArray(h.chunk.tags)).toBe(true);
      const none = await searchRag(BASE, API_KEY, 'Aider Ollama demo', { category: 'Cooking' }, 5, fetchFn);
      expect(none).toEqual([]);
    });

    it('push, pull and delete through the real client (multi-batch push, legacy pull, re-index reuse)', async () => {
      const fetchFn = (async (url: string | URL | Request, init?: RequestInit) =>
        handleRequest(new Request(url, init), env, ctx)) as typeof fetch;
      const entries = [0, 1, 2, 3].map((i) => ({ ...makeEntry(), videoId: `vidc000${i}`, title: `Entry ${i}`, updatedAt: 3000 + i }));
      const pushed = await pushCloudSync(BASE, API_KEY, entries, { topicsCare: ['agents'] }, fetchFn);
      expect(pushed).toMatchObject({ ok: true, syncedCount: 4, skippedCount: 0, indexedCount: 4 });
      expect(typeof pushed.serverTime).toBe('number');

      const pulled = await pullCloudSync(BASE, API_KEY, 0, fetchFn);
      expect(pulled.entries.map((e) => e.videoId)).toEqual(['vidc0003', 'vidc0002', 'vidc0001', 'vidc0000']);
      expect(pulled.profile).toEqual({ topicsCare: ['agents'] });
      expect((await pullCloudSync(BASE, API_KEY, 3001, fetchFn)).entries).toHaveLength(2);

      // Editing one chapter summary re-embeds only the chunks whose text changed.
      ai.calls = [];
      const edited = { ...entries[0]!, chapters: entries[0]!.chapters.map((c, i) => (i === 1 ? { ...c, summary: 'A new summary.' } : c)) };
      const repush = await pushCloudSync(BASE, API_KEY, [edited], {}, fetchFn);
      expect(repush.indexedCount).toBe(1);
      const total = count(`SELECT COUNT(*) AS n FROM chunks WHERE video_id = 'vidc0000'`);
      expect(embeddedTexts().length).toBeGreaterThan(0);
      expect(embeddedTexts().length).toBeLessThan(total);

      await deleteVideoFromRag(BASE, API_KEY, 'vidc0001', fetchFn);
      expect(count(`SELECT COUNT(*) AS n FROM chunks WHERE video_id = 'vidc0001'`)).toBe(0);
    });

    it('sync push indexes chunks and deletes trashed videos', async () => {
      const chunks = [chunk('s1_vid', 0, 'zig comptime generics')];
      const push = await call(env, '/sync/push', {
        body: { entries: [{ videoId: 's1_vid', contentHash: 'h1', entry: { videoId: 's1_vid', title: 'Zig' }, chunks }], backupToGithub: false },
      });
      expect(push.res.status).toBe(200);
      expect(push.json).toMatchObject({ ok: true, syncedCount: 1, indexedCount: 1 });
      expect((await call(env, '/search', { body: { query: 'zig comptime' } })).json.hits).toHaveLength(1);
      await call(env, '/sync/push', {
        body: { entries: [{ videoId: 's1_vid', contentHash: 'h2', entry: { videoId: 's1_vid', trashedAt: 5 } }] },
      });
      expect((await call(env, '/search', { body: { query: 'zig comptime' } })).json.hits).toHaveLength(0);
    });
  });

  // -------------------------------------------------------------------------
  // Tier 2 #24: migrations, atomic re-index, vector reuse, FTS triggers, route coverage
  // -------------------------------------------------------------------------

  const count = (sql: string, ...p: unknown[]) => Number(db.raw.prepare(sql).get(...p)!.n);
  const ftsHits = (term: string) =>
    db.raw
      .prepare('SELECT c.id AS id FROM chunks_fts JOIN chunks c ON c.seq = chunks_fts.rowid WHERE chunks_fts MATCH ? ORDER BY c.id')
      .all(`"${term}"`)
      .map((r) => r.id);
  const embeddedTexts = () => ai.calls.flatMap((c) => c.text);

  describe('D1 migrations (R-19)', () => {
    it('are numbered 0001.. without gaps and wired into wrangler.jsonc and package.json', () => {
      expect(migrations.length).toBeGreaterThanOrEqual(2);
      migrations.forEach((m, i) => {
        expect(m.name).toMatch(/^\d{4}_[a-z0-9_]+\.sql$/);
        expect(Number.parseInt(m.name, 10)).toBe(i + 1);
      });
      expect(migrations[0]!.name).toBe('0001_init.sql');
      expect(readRepoFile('cloudflare-rag/wrangler.jsonc')).toMatch(/"migrations_dir":\s*"migrations"/);
      const scripts = JSON.parse(readRepoFile('cloudflare-rag/package.json')).scripts as Record<string, string>;
      expect(scripts['db:init:local']).toBe('wrangler d1 migrations apply chaptermind-rag-db --local');
      expect(scripts['db:init:remote']).toBe('wrangler d1 migrations apply chaptermind-rag-db --remote');
    });

    it('upgrades a database created from the old schema.sql without losing chunks or FTS matches', async () => {
      const raw = new DatabaseSync!(':memory:');
      applyMigrations(raw, 1); // == the pre-migrations schema.sql
      // A row written by the previous Worker version: chunks + standalone FTS row.
      const vec = new Uint8Array(quantizeVec(fakeEmbed('legacy rust borrow checker')).buffer);
      raw
        .prepare(
          `INSERT INTO chunks (id, video_id, title, kind, text, embed_text, vec_int8, dims, content_hash, updated_at, tags_json)
           VALUES ('old1:tx:0', 'old1', 'Legacy', 'transcript', 'legacy rust borrow checker', 'legacy rust borrow checker', ?, 768, 'h-old', 1, '["systems"]')`
        )
        .run(vec);
      raw
        .prepare(
          `INSERT INTO chunks_fts (chunk_id, video_id, title, category, tags, text) VALUES ('old1:tx:0', 'old1', 'Legacy', '', 'systems', 'legacy rust borrow checker')`
        )
        .run();
      raw.prepare(`INSERT INTO video_meta VALUES ('old1', 'h-old', '@cf/baai/bge-base-en-v1.5', 1, 1)`).run();
      for (const m of migrations.slice(1)) raw.exec(m.sql);

      db = createFakeD1(raw);
      env = { ...env, DB: db };
      const r = await call(env, '/search', { body: { query: 'rust borrow checker' } });
      expect(r.json.hits.map((h: any) => h.chunk.id)).toEqual(['old1:tx:0']);
      expect(r.json.hits[0].keywordRank).toBe(1);
      expect(ftsHits('systems')).toEqual(['old1:tx:0']);
      await call(env, '/video/old1', { method: 'DELETE' });
      expect(ftsHits('rust')).toEqual([]);
      expect(count('SELECT COUNT(*) AS n FROM chunks')).toBe(0);
    });
  });

  describe('FTS kept in step with chunks by triggers (R-20)', () => {
    it('re-index, delete and even raw SQL deletes leave no orphan FTS rows', async () => {
      await indexVideo(env, 'f1_vid', [chunk('f1_vid', 0, 'alpha beta', { tags: ['Tagone'] }), chunk('f1_vid', 1, 'gamma delta')]);
      await indexVideo(env, 'f2_vid', [chunk('f2_vid', 0, 'alpha omega')]);
      expect(ftsHits('alpha')).toEqual(['f1_vid:tx:0', 'f2_vid:tx:0']);
      expect(ftsHits('tagone')).toEqual(['f1_vid:tx:0']);
      // Re-index f1 with different text: old terms disappear from FTS.
      await indexVideo(env, 'f1_vid', [chunk('f1_vid', 0, 'epsilon')], { contentHash: 'h-f1-v2' });
      expect(ftsHits('alpha')).toEqual(['f2_vid:tx:0']);
      expect(ftsHits('gamma')).toEqual([]);
      expect(ftsHits('tagone')).toEqual([]);
      expect(ftsHits('epsilon')).toEqual(['f1_vid:tx:0']);
      // A delete that bypasses the Worker entirely still removes the FTS row.
      db.raw.exec(`DELETE FROM chunks WHERE video_id = 'f2_vid'`);
      expect(ftsHits('alpha')).toEqual([]);
      expect(ftsHits('omega')).toEqual([]);
      db.raw.exec(`INSERT INTO chunks_fts (chunks_fts, rank) VALUES ('integrity-check', 0)`);
      // The Worker never writes chunks_fts itself any more.
      expect(db.sqlLog.some((s) => /INSERT INTO chunks_fts|DELETE FROM chunks_fts/.test(s))).toBe(false);
    });
  });

  describe('atomic re-index (R-15)', () => {
    const many = (videoId: string, n: number, word: string) =>
      Array.from({ length: n }, (_, i) => chunk(videoId, i, `${word} passage number ${i}`));

    it('writes a large video in a single db.batch', async () => {
      db.batchCalls = 0;
      await indexVideo(env, 'big_vid', many('big_vid', 120, 'kotlin'));
      expect(db.batchCalls).toBe(1);
      expect(count(`SELECT COUNT(*) AS n FROM chunks WHERE video_id = 'big_vid'`)).toBe(120);
    });

    it('keeps the previous chunks, FTS rows and video_meta when an insert fails mid-way', async () => {
      await indexVideo(env, 'big_vid', many('big_vid', 120, 'kotlin'), { contentHash: 'h-v1' });
      // Fail on the 100th insert of the re-index (beyond the old 80-statement batch boundary).
      db.failOn = (sql, params) => sql.includes('INSERT INTO chunks') && params[0] === 'big_vid:tx:99';
      const r = await call(env, '/index', { body: { videoId: 'big_vid', contentHash: 'h-v2', chunks: many('big_vid', 120, 'scala') } });
      expect(r.res.status).toBe(500);
      db.failOn = undefined;
      expect(count(`SELECT COUNT(*) AS n FROM chunks WHERE video_id = 'big_vid'`)).toBe(120);
      expect(count(`SELECT COUNT(*) AS n FROM chunks WHERE video_id = 'big_vid' AND text LIKE 'kotlin%'`)).toBe(120);
      expect(ftsHits('kotlin')).toHaveLength(120);
      expect(ftsHits('scala')).toEqual([]);
      expect(db.raw.prepare(`SELECT content_hash FROM video_meta WHERE video_id = 'big_vid'`).get()!.content_hash).toBe('h-v1');
      // The failed attempt did not record the new hash, so a retry re-indexes.
      const retry = await call(env, '/index', { body: { videoId: 'big_vid', contentHash: 'h-v2', chunks: many('big_vid', 120, 'scala') } });
      expect(retry.json.skipped).toBe(false);
      expect(ftsHits('scala')).toHaveLength(120);
    });

    it('rejects chunk ids outside the video namespace before anything is written', async () => {
      await indexVideo(env, 'vid1_vid', [chunk('vid1_vid', 0, 'first')]);
      const r = await call(env, '/index', { body: { videoId: 'vid2_vid', contentHash: 'h', chunks: [chunk('vid1_vid', 0, 'hijack')] } });
      expect(r.res.status).toBe(400);
      expect(db.raw.prepare(`SELECT text FROM chunks WHERE id = 'vid1_vid:tx:0'`).get()!.text).toBe('first');
    });
  });

  describe('per-chunk vector reuse (R-10)', () => {
    it('calls Workers AI only for chunks whose embed text changed', async () => {
      await indexVideo(env, 'r1_vid', [chunk('r1_vid', 0, 'one fish'), chunk('r1_vid', 1, 'two fish'), chunk('r1_vid', 2, 'red fish')], { contentHash: 'v1' });
      expect(embeddedTexts()).toHaveLength(3);
      const before = db.raw.prepare(`SELECT vec_int8 FROM chunks WHERE id = 'r1_vid:tx:0'`).get()!.vec_int8;
      ai.calls = [];
      const r = await indexVideo(
        env,
        'r1_vid',
        [chunk('r1_vid', 0, 'one fish'), chunk('r1_vid', 1, 'two fish CHANGED'), chunk('r1_vid', 2, 'red fish'), chunk('r1_vid', 3, 'blue fish')],
        { contentHash: 'v2' }
      );
      expect(r.json).toMatchObject({ skipped: false, chunkCount: 4 });
      expect(embeddedTexts().sort()).toEqual(['blue fish', 'two fish CHANGED']);
      expect(db.raw.prepare(`SELECT vec_int8 FROM chunks WHERE id = 'r1_vid:tx:0'`).get()!.vec_int8).toEqual(before);
      // Reused vectors are still searchable.
      const hit = await call(env, '/search', { body: { query: 'red fish' } });
      expect(hit.json.hits.map((h: any) => h.chunk.id)).toContain('r1_vid:tx:2');
    });

    it('a metadata-only change (same embedText) re-embeds nothing but updates columns and FTS', async () => {
      const base = { embedText: 'stable embed text about compilers' };
      await indexVideo(env, 'r2_vid', [chunk('r2_vid', 0, 'compilers', { ...base, tags: ['oldtag'], category: 'Tech' })], { contentHash: 'v1' });
      ai.calls = [];
      await indexVideo(env, 'r2_vid', [chunk('r2_vid', 0, 'compilers', { ...base, tags: ['newtag'], category: 'Science' })], { contentHash: 'v2' });
      expect(ai.calls).toHaveLength(0);
      const row = db.raw.prepare(`SELECT tags_json, category FROM chunks WHERE id = 'r2_vid:tx:0'`).get()!;
      expect(row).toMatchObject({ tags_json: '["newtag"]', category: 'Science' });
      expect(ftsHits('newtag')).toEqual(['r2_vid:tx:0']);
      expect(ftsHits('oldtag')).toEqual([]);
    });

    it('embeds identical inputs once and never reuses client-supplied vectors', async () => {
      await indexVideo(env, 'r3_vid', [chunk('r3_vid', 0, 'same words'), chunk('r3_vid', 1, 'same words')], { contentHash: 'v1' });
      expect(embeddedTexts()).toEqual(['same words']);
      const b64 = btoa(String.fromCharCode(...new Array(DIMS).fill(3)));
      await indexVideo(env, 'r4_vid', [chunk('r4_vid', 0, 'client vector', { vecInt8B64: b64 })], { contentHash: 'v1' });
      expect(db.raw.prepare(`SELECT embed_key FROM chunks WHERE id = 'r4_vid:tx:0'`).get()!.embed_key).toBeNull();
      ai.calls = [];
      await indexVideo(env, 'r4_vid', [chunk('r4_vid', 0, 'client vector')], { contentHash: 'v2' });
      expect(embeddedTexts()).toEqual(['client vector']);
    });

    it('does not reuse a vector stored for a different model', async () => {
      await indexVideo(env, 'r5_vid', [chunk('r5_vid', 0, 'model switch')], { contentHash: 'v1' });
      ai.calls = [];
      ai.dims = 384;
      const small = { ...env, EMBEDDING_MODEL: '@cf/baai/bge-small-en-v1.5' };
      const r = await call(small, '/index', { body: { videoId: 'r5_vid', contentHash: 'v1', chunks: [chunk('r5_vid', 0, 'model switch')] } });
      expect(r.json.skipped).toBe(false);
      expect(ai.calls).toHaveLength(1);
      expect(ai.calls[0]!.model).toBe('@cf/baai/bge-small-en-v1.5');
      expect(db.raw.prepare(`SELECT dims FROM chunks WHERE id = 'r5_vid:tx:0'`).get()!.dims).toBe(384);
    });
  });

  describe('routes', () => {
    it('/health reports counts, synced videos (excluding trashed), stale dims and backup config', async () => {
      await indexVideo(env, 'h1_vid', [chunk('h1_vid', 0, 'a b'), chunk('h1_vid', 1, 'c d')]);
      await indexVideo(env, 'h2_vid', [chunk('h2_vid', 0, 'e f')]);
      await call(env, '/sync/push', {
        body: {
          entries: [
            { videoId: 'k1_vid', contentHash: 'x', entry: { videoId: 'k1_vid' } },
            { videoId: 'k2_vid', contentHash: 'x', entry: { videoId: 'k2_vid', trashedAt: 9 } },
          ],
          backupToGithub: false,
        },
      });
      const r = await call({ ...env, GITHUB_TOKEN: 't', GITHUB_REPO: 'o/r' }, '/health');
      expect(r.json).toMatchObject({
        ok: true,
        backend: 'cloudflare-d1',
        chunkCount: 3,
        videoCount: 2,
        syncedVideos: 1,
        staleDimChunkCount: 0,
        expectedDims: 768,
        githubBackupConfigured: true,
      });
      expect((await call(env, '/health')).json.githubBackupConfigured).toBe(false);
    });

    it('/index is idempotent by contentHash: no AI call and no writes on a repeat', async () => {
      const chunks = [chunk('i1_vid', 0, 'idempotent text')];
      const first = await indexVideo(env, 'i1_vid', chunks);
      expect(first.json).toMatchObject({ ok: true, skipped: false, chunkCount: 1, embeddingModel: '@cf/baai/bge-base-en-v1.5' });
      ai.calls = [];
      db.sqlLog = [];
      db.batchCalls = 0;
      const again = await indexVideo(env, 'i1_vid', chunks);
      expect(again.json).toEqual({ ok: true, skipped: true, videoId: 'i1_vid', chunkCount: 1 });
      expect(ai.calls).toHaveLength(0);
      expect(db.batchCalls).toBe(0);
      expect(db.sqlLog.every((s) => s.trimStart().startsWith('SELECT'))).toBe(true);
    });

    it('DELETE /video/:id removes chunks, FTS rows and video_meta for that video only', async () => {
      await indexVideo(env, 'd1xx', [chunk('d1xx', 0, 'shared term one')]);
      await indexVideo(env, 'd2xx', [chunk('d2xx', 0, 'shared term two')]);
      const r = await call(env, '/video/d1xx', { method: 'DELETE' });
      expect(r.json).toEqual({ ok: true, deletedVideoId: 'd1xx' });
      expect(count(`SELECT COUNT(*) AS n FROM chunks WHERE video_id = 'd1xx'`)).toBe(0);
      expect(count(`SELECT COUNT(*) AS n FROM video_meta WHERE video_id = 'd1xx'`)).toBe(0);
      expect(ftsHits('shared')).toEqual(['d2xx:tx:0']);
      // Idempotent, and a re-index after delete is not skipped.
      expect((await call(env, '/video/d1xx', { method: 'DELETE' })).res.status).toBe(200);
      expect((await indexVideo(env, 'd1xx', [chunk('d1xx', 0, 'back')])).json.skipped).toBe(false);
      // Ids outside the allowed pattern never reach the database.
      db.sqlLog = [];
      expect((await call(env, '/video/a', { method: 'DELETE' })).res.status).toBe(404);
      expect((await call(env, '/video/bad%20id!', { method: 'DELETE' })).res.status).toBe(404);
      expect(db.sqlLog).toEqual([]);
    });

    it('one videoId rule (VIDEO_ID_RE) for /index, /sync/push and DELETE: what can be indexed can be deleted', async () => {
      for (const bad of ['../x', 'a.b.c.d', 'has space', 'abc', 'x'.repeat(33), 'vid:colon', 'a/b/c/d']) {
        const r = await call(env, '/index', { body: { videoId: bad, contentHash: 'h', chunks: [chunk(bad, 0, 'nope')] } });
        expect(r.res.status, bad).toBe(400);
        expect(r.json.error).toContain('videoId must be 4-32 characters');
      }
      expect(count('SELECT COUNT(*) AS n FROM chunks')).toBe(0);
      // sync/push: the bad entry is reported in `rejected`, the good one in the same batch goes through.
      const push = await call(env, '/sync/push', {
        body: {
          entries: [
            { videoId: '../x', contentHash: 'h', entry: { videoId: '../x' }, chunks: [chunk('../x', 0, 'bad')] },
            { videoId: 'okay_vid', contentHash: 'h', entry: { videoId: 'okay_vid' }, chunks: [chunk('okay_vid', 0, 'good')] },
          ],
          backupToGithub: false,
        },
      });
      expect(push.res.status).toBe(200);
      expect(push.json).toMatchObject({ syncedCount: 1, indexedCount: 1 });
      expect(push.json.rejected).toEqual([{ videoId: '../x', error: expect.stringContaining('entries[0]: videoId must be') }]);
      expect(push.json.notIndexed).toBeUndefined();
      expect(count(`SELECT COUNT(*) AS n FROM kb_entries WHERE video_id = '../x'`)).toBe(0);
      expect(count(`SELECT COUNT(*) AS n FROM kb_entries`)).toBe(1);
      // Every accepted id is deletable through the same rule.
      expect((await call(env, '/video/okay_vid', { method: 'DELETE' })).res.status).toBe(200);
      expect(count(`SELECT COUNT(*) AS n FROM chunks WHERE video_id = 'okay_vid'`)).toBe(0);
    });

    describe('/sync/pull', () => {
      async function seed(n: number, updatedAt: (i: number) => number) {
        const entries = Array.from({ length: n }, (_, i) => ({
          videoId: `page${String(i).padStart(2, '0')}`,
          contentHash: `h${i}`,
          entry: { videoId: `page${String(i).padStart(2, '0')}`, updatedAt: updatedAt(i) },
        }));
        for (let i = 0; i < entries.length; i += LIMITS.maxEntriesPerPush) {
          const r = await call(env, '/sync/push', {
            body: { entries: entries.slice(i, i + LIMITS.maxEntriesPerPush), profile: { topicsCare: ['rust'] }, backupToGithub: false },
          });
          expect(r.res.status).toBe(200);
        }
      }

      it('legacy mode returns everything newest-first, honours since, and adds no paging fields', async () => {
        await seed(5, (i) => 1000 + i);
        const all = await call(env, '/sync/pull');
        expect(all.json.entries.map((e: any) => e.videoId)).toEqual(['page04', 'page03', 'page02', 'page01', 'page00']);
        expect(all.json.profile).toEqual({ topicsCare: ['rust'] });
        expect(typeof all.json.serverTime).toBe('number');
        expect(all.json).not.toHaveProperty('nextCursor');
        const since = await call(env, '/sync/pull?since=1002');
        expect(since.json.entries.map((e: any) => e.videoId)).toEqual(['page04', 'page03']);
      });

      it('paged mode walks every entry exactly once, including ties on updated_at', async () => {
        await seed(30, (i) => 5000 + Math.floor(i / 4)); // groups of 4 share a timestamp
        const seen: string[] = [];
        let cursor: string | null = null;
        let pages = 0;
        do {
          const q: string = `/sync/pull?since=0&limit=7${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
          const r = await call(env, q);
          expect(r.res.status).toBe(200);
          expect(r.json.entries.length).toBeLessThanOrEqual(7);
          seen.push(...r.json.entries.map((e: any) => e.videoId));
          cursor = r.json.nextCursor;
          pages += 1;
        } while (cursor && pages < 20);
        expect(pages).toBe(5);
        expect(seen).toHaveLength(30);
        expect(new Set(seen).size).toBe(30);
        // since + limit combine; the last page reports nextCursor null.
        const later = await call(env, '/sync/pull?since=5005&limit=100');
        expect(later.json.entries.map((e: any) => e.videoId)).toEqual(['page24', 'page25', 'page26', 'page27', 'page28', 'page29']);
        expect(later.json.nextCursor).toBeNull();
        expect((await call(env, '/sync/pull?cursor=garbage')).res.status).toBe(400);
      });
    });

    it('trashing an entry removes its chunks and does not re-index it; restoring re-indexes', async () => {
      const chunks = [chunk('t1_vid', 0, 'haskell monads explained')];
      await call(env, '/sync/push', {
        body: { entries: [{ videoId: 't1_vid', contentHash: 'h1', entry: { videoId: 't1_vid' }, chunks }], backupToGithub: false },
      });
      expect(count(`SELECT COUNT(*) AS n FROM chunks WHERE video_id = 't1_vid'`)).toBe(1);
      ai.calls = [];
      const trash = await call(env, '/sync/push', {
        body: { entries: [{ videoId: 't1_vid', contentHash: 'h2', entry: { videoId: 't1_vid', trashedAt: 7 }, chunks }], backupToGithub: false },
      });
      expect(trash.json).toMatchObject({ syncedCount: 1, indexedCount: 0 });
      expect(ai.calls).toHaveLength(0);
      expect(count(`SELECT COUNT(*) AS n FROM chunks WHERE video_id = 't1_vid'`)).toBe(0);
      expect(count(`SELECT COUNT(*) AS n FROM video_meta WHERE video_id = 't1_vid'`)).toBe(0);
      expect(ftsHits('haskell')).toEqual([]);
      expect(db.raw.prepare(`SELECT trashed_at FROM kb_entries WHERE video_id = 't1_vid'`).get()!.trashed_at).toBe(7);
      const restore = await call(env, '/sync/push', {
        body: { entries: [{ videoId: 't1_vid', contentHash: 'h3', entry: { videoId: 't1_vid' }, chunks }], backupToGithub: false },
      });
      expect(restore.json).toMatchObject({ syncedCount: 1, indexedCount: 1 });
      expect(ftsHits('haskell')).toEqual(['t1_vid:tx:0']);
    });
  });

  describe('auth on every route', () => {
    const routes: Array<[string, Parameters<typeof req>[1]]> = [
      ['/health', { method: 'GET' }],
      ['/sync/pull', { method: 'GET' }],
      ['/sync/push', { body: { entries: [{ videoId: 'a1_vid', contentHash: 'h', entry: { videoId: 'a1_vid' } }] } }],
      ['/index', { body: { videoId: 'a1_vid', contentHash: 'h', chunks: [chunk('a1_vid', 0, 'x')] } }],
      ['/search', { body: { query: 'x' } }],
      ['/video/abcd', { method: 'DELETE' }],
      ['/nope', { method: 'GET' }],
    ];

    it.each(routes)('%s returns 401 without or with a wrong key and touches nothing', async (path, init) => {
      for (const auth of [null, 'wrong', `${API_KEY}x`, '']) {
        const r = await call(env, path, { ...init, auth });
        expect(r.res.status).toBe(401);
        expect(r.json).toEqual({ ok: false, error: 'Unauthorized' });
      }
      expect(db.sqlLog).toEqual([]);
      expect(ai.calls).toHaveLength(0);
    });

    it('refuses every request when RAG_API_KEY is unset', async () => {
      expect((await call({ ...env, RAG_API_KEY: '' }, '/health', { auth: '' })).res.status).toBe(401);
      expect((await call({ ...env, RAG_API_KEY: '' }, '/health')).res.status).toBe(401);
    });

    it('unknown routes return 404 once authenticated', async () => {
      expect((await call(env, '/nope')).res.status).toBe(404);
      expect((await call(env, '/index', { method: 'GET' })).res.status).toBe(404);
    });
  });

  describe('server-side GitHub backup (fetch mocked, no network)', () => {
    interface Recorded {
      method: string;
      url: string;
      body: any;
      auth: string | null;
    }
    const GH = 'https://api.github.com/repos/owner/kb';
    let recorded: Recorded[];
    let failStep: string | null;
    let pending: Promise<unknown>[];
    const ghCtx = { waitUntil: (p: Promise<unknown>) => void pending.push(p) };
    const ghEnv = (): Env => ({ ...env, GITHUB_TOKEN: 'ghp_test', GITHUB_REPO: 'https://github.com/owner/kb.git', GITHUB_BRANCH: 'main' });

    beforeEach(() => {
      recorded = [];
      failStep = null;
      pending = [];
      vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        const method = (init?.method ?? 'GET').toUpperCase();
        if (!url.startsWith(`${GH}/`)) throw new Error(`unexpected network call: ${url}`);
        const headers = new Headers(init?.headers);
        recorded.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : null, auth: headers.get('Authorization') });
        const step = `${method} ${url.slice(GH.length).replace(/[0-9a-f]{6,}$/, ':sha')}`;
        if (failStep && step.startsWith(failStep)) return new Response('{"message":"nope"}', { status: 422 });
        const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
        if (step === 'GET /git/ref/heads/main') return json({ object: { sha: 'aaaaaaaa' } });
        if (step === 'GET /git/commits/:sha') return json({ tree: { sha: 'bbbbbbbb' } });
        if (step === 'POST /git/trees') return json({ sha: 'cccccccc' });
        if (step === 'POST /git/commits') return json({ sha: 'dddddddd' });
        if (step === 'PATCH /git/refs/heads/main') return json({ ref: 'refs/heads/main' });
        throw new Error(`unmocked GitHub call: ${step}`);
      });
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    async function push(body: unknown) {
      const res = await handleRequest(req('/sync/push', { body }), ghEnv(), ghCtx);
      const json = (await res.json()) as any;
      await Promise.all(pending);
      return json;
    }

    it('commits changed entries, notes and index.json in one tree and moves the branch', async () => {
      const json = await push({
        entries: [
          { videoId: 'g1_vid', contentHash: 'h1', entry: { videoId: 'g1_vid', title: 'Rust & Go!', tags: ['x'] }, chunks: [chunk('g1_vid', 0, 'rust')] },
          { videoId: 'g2_vid', contentHash: 'h1', entry: { videoId: 'g2_vid', title: 'Old', trashedAt: 42 } },
        ],
        profile: { topicsCare: ['rust'] },
      });
      expect(json.githubBackupQueued).toBe(true);
      expect(recorded.map((r) => `${r.method} ${r.url.slice(GH.length)}`)).toEqual([
        'GET /git/ref/heads/main',
        'GET /git/commits/aaaaaaaa',
        'POST /git/trees',
        'POST /git/commits',
        'PATCH /git/refs/heads/main',
      ]);
      expect(recorded.every((r) => r.auth === 'Bearer ghp_test')).toBe(true);
      const tree = recorded[2]!.body;
      expect(tree.base_tree).toBe('bbbbbbbb');
      const paths = tree.tree.map((t: any) => t.path).sort();
      expect(paths).toEqual(['knowledge-base/index.json', 'knowledge-base/notes/g1_vid-rust-go.md', 'knowledge-base/videos/g1_vid.json']);
      const index = JSON.parse(tree.tree.find((t: any) => t.path.endsWith('index.json')).content);
      expect(index.trashedVideos).toEqual([{ videoId: 'g2_vid', trashedAt: 42 }]);
      expect(index.videos.map((v: any) => v.videoId)).toEqual(['g1_vid']);
      expect(index.topicsCare).toEqual(['rust']);
      expect(recorded[3]!.body).toMatchObject({ tree: 'cccccccc', parents: ['aaaaaaaa'] });
      expect(recorded[4]!.body).toEqual({ sha: 'dddddddd' });
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it('never lets a bad videoId reach GitHub paths; front matter uses the validated id', async () => {
      await push({
        entries: [
          { videoId: '../escape', contentHash: 'h1', entry: { videoId: '../escape', title: 'x' } },
          { videoId: 'good_vid', contentHash: 'h1', entry: { videoId: 'evil"\nid: x', title: 'Good' } },
        ],
      });
      const tree = recorded.find((r) => r.url.endsWith('/git/trees'))!.body;
      const paths: string[] = tree.tree.map((t: any) => t.path);
      expect(paths.some((p) => p.includes('..') || p.includes('escape'))).toBe(false);
      const note = tree.tree.find((t: any) => t.path.includes('/notes/')).content as string;
      expect(note).toContain('video_id: "good_vid"');
      expect(note).not.toContain('evil');
    });

    it('does not queue a backup when opted out or when nothing changed', async () => {
      const entries = [{ videoId: 'g1_vid', contentHash: 'h1', entry: { videoId: 'g1_vid' } }];
      expect((await push({ entries, backupToGithub: false })).githubBackupQueued).toBe(false);
      expect(recorded).toHaveLength(0);
      expect((await push({ entries })).githubBackupQueued).toBe(false); // same hash: unchanged
      expect(recorded).toHaveLength(0);
    });

    it.each(['GET /git/ref', 'POST /git/trees', 'PATCH /git/refs'])(
      'logs a failed backup step (%s) instead of swallowing it (R-18)',
      async (step) => {
        failStep = step;
        const json = await push({ entries: [{ videoId: 'g9_vid', contentHash: 'h1', entry: { videoId: 'g9_vid', title: 'T' } }] });
        expect(json.ok).toBe(true); // the sync itself succeeded
        const logged = errorSpy.mock.calls.map((c: unknown[]) => c.map(String).join(' ')).join('\n');
        expect(logged).toContain('GitHub backup failed');
        expect(logged).toContain('422');
      }
    );
  });

  describe('GET /limits (quota view)', () => {
    let pending: Promise<unknown>[];
    const limitsCtx = { waitUntil: (p: Promise<unknown>) => void pending.push(p) };
    async function callLimits(e: Env, init: Parameters<typeof req>[1] = {}) {
      const res = await handleRequest(req('/limits', init), e, limitsCtx);
      return { res, json: (await res.json()) as any };
    }
    async function settle() {
      await Promise.all(pending);
      pending = [];
    }

    beforeEach(() => {
      pending = [];
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('needs the bearer key and answers the extension origin with CORS', async () => {
      expect((await callLimits(env, { auth: null })).res.status).toBe(401);
      expect((await callLimits(env, { auth: 'wrong' })).res.status).toBe(401);
      expect((await callLimits(env, { origin: 'https://evil.example' })).res.status).toBe(403);
      const ok = await callLimits(env, { origin: EXT_ORIGIN });
      expect(ok.res.status).toBe(200);
      expect(ok.res.headers.get('access-control-allow-origin')).toBe(EXT_ORIGIN);
    });

    it('reports row counts and the Workers AI calls made today, without inventing neurons', async () => {
      await indexVideo(env, 'lim1', [chunk('lim1', 0, 'alpha beta'), chunk('lim1', 1, 'gamma delta')]);
      await call(env, '/search', { body: { query: 'alpha' } });
      await settle();
      const aiCalls = ai.calls.length;
      expect(aiCalls).toBe(2); // one embedding batch for /index, one for the /search query
      const { res, json } = await callLimits(env);
      expect(res.status).toBe(200);
      expect(json.ok).toBe(true);
      expect(json.d1).toMatchObject({ videoCount: 1, chunkCount: 2, kbEntryCount: 0 });
      expect(json.workersAi).toMatchObject({ calls: aiCalls, counterAvailable: true, neuronsReported: false });
      expect(json.workersAi.day).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(json.github).toEqual({ configured: false });
      // The /limits request itself makes no AI call and writes nothing.
      await settle();
      expect(ai.calls.length).toBe(aiCalls);
      expect(db.raw.prepare('SELECT SUM(calls) AS n FROM ai_usage_daily').get()?.n).toBe(aiCalls);
    });

    it('counts with one upsert per request, and only for requests that called the model', async () => {
      db.sqlLog = [];
      await call(env, '/health');
      expect(db.sqlLog.some((s) => s.includes('ai_usage_daily'))).toBe(false);
      await indexVideo(env, 'lim2', [chunk('lim2', 0, 'one'), chunk('lim2', 1, 'two')]);
      expect(db.sqlLog.filter((s) => s.includes('ai_usage_daily'))).toHaveLength(1);
    });

    it('passes on D1 size from meta.size_after when D1 reports it, and null when it does not', async () => {
      expect((await callLimits(env)).json.d1.sizeBytes).toBeNull(); // the in-memory fake has no meta
      const withMeta: D1Like = {
        prepare(sql: string) {
          const inner = db.prepare(sql);
          const wrap = (s: D1StatementLike): D1StatementLike => ({
            bind: (...v: unknown[]) => wrap(s.bind(...v)),
            first: <T,>() => s.first<T>(),
            all: async <T,>() => ({ ...(await s.all<T>()), meta: { size_after: 123_456 } }),
          });
          return wrap(inner);
        },
        batch: (st) => db.batch(st),
      };
      expect((await callLimits({ ...env, DB: withMeta })).json.d1.sizeBytes).toBe(123_456);
    });

    it('never fails a request when the counter table is missing (migration 0003 not applied)', async () => {
      const raw = new DatabaseSync!(':memory:');
      applyMigrations(raw, 2);
      const old = createFakeD1(raw);
      const oldEnv: Env = { ...env, DB: old };
      const r = await call(oldEnv, '/index', {
        body: { videoId: 'lim3', contentHash: 'h', title: 'T', chunks: [chunk('lim3', 0, 'x')] },
      });
      expect(r.res.status).toBe(200);
      const { res, json } = await callLimits(oldEnv);
      expect(res.status).toBe(200);
      expect(json.workersAi).toMatchObject({ calls: null, counterAvailable: false, neuronsReported: false });
      expect(warnSpy).toHaveBeenCalled();
    });

    it('reports the Worker GitHub token rate limit without returning the token', async () => {
      const seen: Array<{ url: string; auth: string | null }> = [];
      vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        seen.push({ url, auth: new Headers(init?.headers).get('Authorization') });
        return new Response(
          JSON.stringify({ resources: { core: { limit: 5000, remaining: 4100, used: 900, reset: 1_900_000_000 } } }),
          { status: 200 }
        );
      });
      const ghEnv: Env = { ...env, GITHUB_TOKEN: 'ghp_secret_value', GITHUB_REPO: 'owner/kb' };
      const { json } = await callLimits(ghEnv);
      expect(seen.map((s) => s.url)).toEqual(['https://api.github.com/rate_limit']);
      expect(seen[0]!.auth).toBe('Bearer ghp_secret_value');
      expect(json.github).toEqual({ configured: true, core: { limit: 5000, remaining: 4100, used: 900, reset: 1_900_000_000 } });
      expect(JSON.stringify(json)).not.toContain('ghp_secret_value');

      vi.stubGlobal('fetch', async () => new Response('{"message":"Bad credentials"}', { status: 401 }));
      const bad = await callLimits(ghEnv);
      expect(bad.res.status).toBe(200);
      expect(bad.json.github).toEqual({ configured: true, error: 'GitHub answered HTTP 401' });
    });

    describe('Cloudflare analytics (CF_ANALYTICS_TOKEN + CF_ACCOUNT_ID)', () => {
      const TOKEN = 'cf-analytics-secret-token-value';
      const ACCOUNT = '0123456789abcdef0123456789abcdef';
      let cfEnv: Env;
      let seen: Array<{ url: string; auth: string | null; body: any; kind: 'core' | 'neurons' }>;
      let logSpy: ReturnType<typeof vi.spyOn>;
      let infoSpy: ReturnType<typeof vi.spyOn>;

      type Reply = (init?: RequestInit) => Response | Promise<Response>;
      const graphqlReply = (account: Record<string, unknown>) => ({ data: { viewer: { accounts: [account] } }, errors: null });
      const json200 = (body: unknown) => () => new Response(JSON.stringify(body), { status: 200 });
      const coreAccount = {
        workersInvocationsAdaptive: [
          { sum: { requests: 1200 }, dimensions: { scriptName: 'chaptermind-rag' } },
          { sum: { requests: 34 }, dimensions: { scriptName: 'other-worker' } },
        ],
        d1AnalyticsAdaptiveGroups: [{ sum: { rowsRead: 812_345, rowsWritten: 4_321 } }],
      };
      const neuronsAccount = {
        aiInferenceAdaptiveGroups: [
          { sum: { totalNeurons: 8_000.5 }, dimensions: { date: '2026-12-06', modelId: '@cf/baai/bge-base-en-v1.5' } },
          { sum: { totalNeurons: 339.5 }, dimensions: { date: '2026-12-06', modelId: '@cf/meta/llama' } },
        ],
      };
      const goodCore = json200(graphqlReply(coreAccount));
      const goodNeurons = json200(graphqlReply(neuronsAccount));

      /** Routes the two GraphQL requests by the dataset they ask for. */
      function stubFetch(core: Reply, neurons: Reply = goodNeurons) {
        vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input instanceof Request ? input.url : input);
          const body = JSON.parse(String(init?.body ?? 'null'));
          const kind = String(body?.query ?? '').includes('aiInferenceAdaptiveGroups') ? 'neurons' : 'core';
          seen.push({ url, auth: new Headers(init?.headers).get('Authorization'), body, kind });
          return kind === 'neurons' ? neurons(init) : core(init);
        });
      }
      function everythingLogged(): string {
        return [errorSpy, warnSpy, logSpy, infoSpy].flatMap((s) => s.mock.calls.map((c: unknown[]) => c.map(String).join(' '))).join('\n');
      }

      beforeEach(() => {
        resetCloudflareUsageCache();
        seen = [];
        cfEnv = { ...env, CF_ANALYTICS_TOKEN: TOKEN, CF_ACCOUNT_ID: ACCOUNT };
        logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
        infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
      });
      afterEach(() => {
        logSpy.mockRestore();
        infoSpy.mockRestore();
        vi.useRealTimers();
      });

      it('leaves the reply unchanged and calls nothing when not configured', async () => {
        stubFetch(() => new Response('{}', { status: 200 }));
        for (const e of [env, { ...env, CF_ANALYTICS_TOKEN: TOKEN }, { ...env, CF_ACCOUNT_ID: ACCOUNT }]) {
          const { res, json } = await callLimits(e);
          expect(res.status).toBe(200);
          expect(Object.keys(json).sort()).toEqual(['d1', 'github', 'ok', 'serverTime', 'version', 'workersAi']);
          expect(json.version).toBe(1);
        }
        expect(seen).toEqual([]);
      });

      it('measures neurons, Worker requests and D1 rows for the current UTC day, in two requests', async () => {
        stubFetch(goodCore, goodNeurons);
        const { res, json } = await callLimits(cfEnv);
        expect(res.status).toBe(200);
        expect(seen.map((s) => s.kind).sort()).toEqual(['core', 'neurons']);
        const today = new Date().toISOString().slice(0, 10);
        for (const s of seen) {
          expect(s.url).toBe('https://api.cloudflare.com/client/v4/graphql');
          expect(s.auth).toBe(`Bearer ${TOKEN}`);
          expect(s.body.variables).toMatchObject({ accountTag: ACCOUNT, datetimeStart: `${today}T00:00:00Z` });
        }
        const core = seen.find((s) => s.kind === 'core')!;
        expect(core.body.query).toContain('workersInvocationsAdaptive');
        expect(core.body.query).toContain('d1AnalyticsAdaptiveGroups');
        expect(core.body.query).not.toContain('aiInferenceAdaptiveGroups');
        expect(core.body.variables.date).toBe(today);
        expect(seen.find((s) => s.kind === 'neurons')!.body.query).toContain('sum { totalNeurons }');
        expect(json.cloudflareUsage).toMatchObject({
          configured: true,
          day: today,
          scope: 'account',
          plan: 'unknown',
          available: true,
          workerRequests: 1234,
          d1RowsRead: 812_345,
          d1RowsWritten: 4_321,
          neuronsAvailable: true,
          neurons: 8_340,
        });
        expect(json.cloudflareUsage.error).toBeUndefined();
        expect(json.cloudflareUsage.neuronsError).toBeUndefined();
        // The existing fields are still there for an older extension.
        expect(json.workersAi).toMatchObject({ counterAvailable: true, neuronsReported: false });
        expect(json.github).toEqual({ configured: false });
        expect(JSON.stringify(json)).not.toContain(TOKEN);
        expect(everythingLogged()).not.toContain(TOKEN);
      });

      it('counts no Workers AI use today as 0 neurons, but only from a well-formed reply', async () => {
        stubFetch(goodCore, json200(graphqlReply({ aiInferenceAdaptiveGroups: [] })));
        expect((await callLimits(cfEnv)).json.cloudflareUsage).toMatchObject({ neuronsAvailable: true, neurons: 0 });
        resetCloudflareUsageCache();
        stubFetch(goodCore, json200({ data: { viewer: { accounts: [] } } }));
        expect((await callLimits(cfEnv)).json.cloudflareUsage).toMatchObject({
          neuronsAvailable: false,
          neurons: null,
          neuronsError: 'Cloudflare analytics reply was not understood',
          available: true,
        });
        resetCloudflareUsageCache();
        stubFetch(goodCore, json200(graphqlReply({ aiInferenceAdaptiveGroups: [{ sum: { totalNeurons: 'many' } }] })));
        expect((await callLimits(cfEnv)).json.cloudflareUsage).toMatchObject({ neuronsAvailable: false, neurons: null });
      });

      it('keeps requests and D1 rows when Cloudflare rejects the neurons query', async () => {
        stubFetch(goodCore, json200({ data: null, errors: [{ message: `unknown field "aiInferenceAdaptiveGroups" ${TOKEN}` }] }));
        const { res, json } = await callLimits(cfEnv);
        expect(res.status).toBe(200);
        expect(json.cloudflareUsage).toMatchObject({
          available: true,
          workerRequests: 1234,
          d1RowsRead: 812_345,
          neuronsAvailable: false,
          neurons: null,
          neuronsError: 'Cloudflare analytics returned a GraphQL error (check the token permission and CF_ACCOUNT_ID)',
        });
        expect(JSON.stringify(json)).not.toContain('unknown field');
        expect(JSON.stringify(json)).not.toContain(TOKEN);
        expect(everythingLogged()).not.toContain(TOKEN);
        expect(everythingLogged()).toContain('Workers AI neurons');

        resetCloudflareUsageCache();
        stubFetch(goodCore, () => new Response(`{"errors":[{"message":"${TOKEN}"}]}`, { status: 400 }));
        expect((await callLimits(cfEnv)).json.cloudflareUsage).toMatchObject({
          available: true,
          workerRequests: 1234,
          neuronsAvailable: false,
          neuronsError: 'Cloudflare analytics answered HTTP 400',
        });
      });

      it('keeps neurons when the requests / D1 query fails', async () => {
        stubFetch(() => new Response(`{"errors":[{"message":"bad token ${TOKEN}"}]}`, { status: 403 }), goodNeurons);
        const { res, json } = await callLimits(cfEnv);
        expect(res.status).toBe(200);
        expect(json.cloudflareUsage).toMatchObject({
          available: false,
          error: 'Cloudflare analytics answered HTTP 403',
          workerRequests: null,
          d1RowsRead: null,
          d1RowsWritten: null,
          neuronsAvailable: true,
          neurons: 8_340,
        });
        expect(JSON.stringify(json)).not.toContain(TOKEN);
        expect(everythingLogged()).not.toContain(TOKEN);
      });

      it('reuses both answers within the cache window, and asks again after it', async () => {
        stubFetch(goodCore, goodNeurons);
        await callLimits(cfEnv);
        await callLimits(cfEnv);
        await Promise.all([callLimits(cfEnv), callLimits(cfEnv)]);
        expect(seen.map((s) => s.kind).sort()).toEqual(['core', 'neurons']);
        const realNow = Date.now();
        const spy = vi.spyOn(Date, 'now').mockReturnValue(realNow + 61_000);
        try {
          await callLimits(cfEnv);
        } finally {
          spy.mockRestore();
        }
        expect(seen.map((s) => s.kind).sort()).toEqual(['core', 'core', 'neurons', 'neurons']);
      });

      it.each([
        ['401', () => new Response(`{"errors":[{"message":"bad token ${TOKEN}"}]}`, { status: 401 }), 'Cloudflare analytics answered HTTP 401'],
        ['429', () => new Response('{"errors":[{"message":"rate limiter budget depleted"}]}', { status: 429 }), 'Cloudflare analytics answered HTTP 429'],
        ['malformed JSON', () => new Response('<html>not json', { status: 200 }), 'Cloudflare analytics reply was not JSON'],
        ['unexpected shape', () => new Response('{"data":{"viewer":{"accounts":[]}}}', { status: 200 }), 'Cloudflare analytics reply was not understood'],
        [
          'GraphQL errors',
          () => new Response(JSON.stringify({ data: null, errors: [{ message: `not authorized for ${TOKEN}` }] }), { status: 200 }),
          'Cloudflare analytics returned a GraphQL error (check the token permission and CF_ACCOUNT_ID)',
        ],
        ['network failure', () => Promise.reject(new TypeError(`connect failed ${TOKEN}`)), 'Cloudflare analytics request failed'],
      ] as Array<[string, Reply, string]>)('answers 200 with unavailable notes on %s, without the token or the body', async (_name, reply, error) => {
        stubFetch(reply, reply);
        const { res, json } = await callLimits(cfEnv);
        expect(res.status).toBe(200);
        expect(json.ok).toBe(true);
        expect(json.d1).toMatchObject({ videoCount: 0 });
        expect(json.cloudflareUsage).toMatchObject({ configured: true, available: false, error, neuronsAvailable: false, neuronsError: error });
        const text = JSON.stringify(json);
        expect(text).not.toContain(TOKEN);
        expect(text).not.toContain('rate limiter budget');
        expect(everythingLogged()).not.toContain(TOKEN);
        expect(everythingLogged()).toContain(error);
      });

      it('gives up on each request after 5 s and still answers /limits', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const hang: Reply = (init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
          });
        stubFetch(hang, goodNeurons);
        const pendingCall = callLimits(cfEnv);
        // The upstream calls start after the (really async) bearer check; only then are the timers set.
        while (seen.length < 2) await new Promise<void>((r) => (globalThis as unknown as { setImmediate: (f: () => void) => void }).setImmediate(r));
        await vi.advanceTimersByTimeAsync(5_000);
        const { res, json } = await pendingCall;
        expect(res.status).toBe(200);
        expect(json.cloudflareUsage).toMatchObject({
          available: false,
          error: 'Cloudflare analytics did not answer in time',
          neuronsAvailable: true,
          neurons: 8_340,
        });
        expect(everythingLogged()).not.toContain(TOKEN);
      });

      it('caches a failure too, so a 429 is not retried on every open', async () => {
        stubFetch(() => new Response('{}', { status: 429 }), () => new Response('{}', { status: 429 }));
        await callLimits(cfEnv);
        await callLimits(cfEnv);
        expect(seen).toHaveLength(2);
      });
    });
  });
});
