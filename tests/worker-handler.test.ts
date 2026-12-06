import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleRequest, type AiLike, type D1Like, type D1StatementLike, type Env } from '../cloudflare-rag/src/index';
import { BGE_QUERY_PREFIX, LIMITS } from '../cloudflare-rag/src/lib';
import { indexEntryToRag, searchRag } from '../src/shared/rag-client';
import type { KnowledgeEntry } from '../src/shared/types';

/*
 * Fetch-handler tests with in-memory fakes:
 *  - D1: backed by node:sqlite (real SQLite with FTS5 + json_each) running cloudflare-rag/schema.sql,
 *        so the Worker's SQL is executed for real. BLOBs are returned as number[] like D1 does.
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
let schemaSql = '';
try {
  const sqliteMod = (await import('node:sqlite' as string)) as { DatabaseSync: new (path: string) => SqliteDb };
  const fsMod = (await import('node:fs' as string)) as { readFileSync(p: URL, enc: string): string };
  DatabaseSync = sqliteMod.DatabaseSync;
  schemaSql = fsMod.readFileSync(new URL('../cloudflare-rag/schema.sql', import.meta.url), 'utf8');
} catch {
  DatabaseSync = null;
}

const DIMS = 768;
const API_KEY = 'test-key-123';
const EXT_ORIGIN = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
const BASE = 'https://rag.example.workers.dev';

interface FakeD1 extends D1Like {
  sqlLog: string[];
  onAll?: (sql: string) => Promise<void> | void;
  raw: SqliteDb;
}

function normalizeRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) out[k] = v instanceof Uint8Array ? Array.from(v) : v;
  return out;
}

function createFakeD1(): FakeD1 {
  const db = new DatabaseSync!(':memory:');
  db.exec(schemaSql);
  const fake: FakeD1 = {
    sqlLog: [],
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
          db.prepare(sql).run(...params);
        },
      });
      return make([]);
    },
    async batch(statements: D1StatementLike[]) {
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
      const many = Array.from({ length: LIMITS.maxChunksPerVideo + 1 }, (_, i) => chunk('v1', i, 'hello'));
      expect((await call(env, '/index', { body: { videoId: 'v1', contentHash: 'h', chunks: many } })).res.status).toBe(413);
      const long = [chunk('v1', 0, 'x'.repeat(LIMITS.maxChunkTextChars + 1))];
      expect(ai.calls).toHaveLength(0);
      expect((await call(env, '/index', { body: { videoId: 'v1', contentHash: 'h', chunks: long } })).res.status).toBe(200);
      const stored = db.raw.prepare('SELECT LENGTH(text) AS n FROM chunks WHERE video_id = ?').get('v1')!;
      expect(stored.n).toBe(LIMITS.maxChunkTextChars);
    });

    it('rejects too many sync entries with 413; an entry with invalid chunks is synced but not indexed', async () => {
      const entries = Array.from({ length: LIMITS.maxEntriesPerPush + 1 }, (_, i) => ({ videoId: `v${i}`, contentHash: 'h', entry: { videoId: `v${i}` } }));
      expect((await call(env, '/sync/push', { body: { entries } })).res.status).toBe(413);
      const bad = await call(env, '/sync/push', {
        body: { entries: [{ videoId: 'v1', contentHash: 'h', entry: { videoId: 'v1' }, chunks: [{ id: 'a', kind: 'chapter' }] }] },
      });
      expect(bad.res.status).toBe(200);
      expect(bad.json.notIndexed).toHaveLength(1);
      expect(bad.json.notIndexed[0].videoId).toBe('v1');
      expect(bad.json.notIndexed[0].error).toContain('entries[0]');
      expect(bad.json.indexedCount).toBe(0);
      expect(db.raw.prepare('SELECT COUNT(*) AS n FROM kb_entries').get()!.n).toBe(1);
      expect(db.raw.prepare('SELECT COUNT(*) AS n FROM chunks').get()!.n).toBe(0);
      expect(ai.calls).toHaveLength(0);
    });

    it('rejects a client-chosen embedding model and never calls it', async () => {
      const r = await call(env, '/index', {
        body: { videoId: 'v1', contentHash: 'h', embeddingModel: '@cf/meta/llama-3-8b-instruct', chunks: [chunk('v1', 0, 'hello')] },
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
      const r = await call(env, '/index', { body: { videoId: 'v1', contentHash: 'h', chunks: [chunk('v1', 0, 'hello', { vecInt8B64: b64 })] } });
      expect(r.res.status).toBe(400);
      expect(r.json.error).toContain('384');
    });

    it('fails with 502 when Workers AI returns the wrong dimension, without writing', async () => {
      ai.dims = 384;
      const r = await call(env, '/index', { body: { videoId: 'v1', contentHash: 'h', chunks: [chunk('v1', 0, 'hello')] } });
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
      await indexVideo(env, 'v1', [chunk('v1', 0, 'rust borrow checker')]);
      await call(env, '/search', { body: { query: 'rust ownership' } });
      const indexCall = ai.calls[0]!;
      const searchCall = ai.calls[1]!;
      expect(indexCall.model).toBe('@cf/baai/bge-base-en-v1.5');
      expect(indexCall.text.every((t) => !t.startsWith(BGE_QUERY_PREFIX))).toBe(true);
      expect(searchCall.text).toEqual([`${BGE_QUERY_PREFIX}rust ownership`]);
    });

    it('returns no hits for an unrelated query instead of padding with dense noise (R-11)', async () => {
      await indexVideo(env, 'v1', [chunk('v1', 0, 'rust borrow checker lifetimes'), chunk('v1', 1, 'tokio async runtime')]);
      const off = await call(env, '/search', { body: { query: 'sourdough bread hydration' } });
      expect(off.res.status).toBe(200);
      expect(off.json.hits).toEqual([]);
      const on = await call(env, '/search', { body: { query: 'rust lifetimes' } });
      expect(on.json.hits[0].chunk.id).toBe('v1:tx:0');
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
      await indexVideo(env, 'a', [chunk('a', 0, 'vector database benchmarks', { tags: ['Databases'], entityTypes: ['tool'] })]);
      await indexVideo(env, 'b', [chunk('b', 0, 'vector database benchmarks', { tags: ['ml'], entityTypes: ['model'] })]);
      const byTag = await call(env, '/search', { body: { query: 'vector database', filters: { tag: 'databases' } } });
      expect(byTag.json.hits.map((h: any) => h.chunk.videoId)).toEqual(['a']);
      const byEntity = await call(env, '/search', { body: { query: 'vector database', filters: { entityType: 'model' } } });
      expect(byEntity.json.hits.map((h: any) => h.chunk.videoId)).toEqual(['b']);
      const uncategorized = await call(env, '/search', { body: { query: 'vector database', filters: { category: 'uncategorized' } } });
      expect(uncategorized.json.hits).toHaveLength(2);
    });

    it('matches dotted versions and survives FTS operator input (R-13)', async () => {
      await indexVideo(env, 'glm', [chunk('glm', 0, 'GLM 5.4 release notes and benchmarks')]);
      const r = await call(env, '/search', { body: { query: 'GLM 5.4' } });
      expect(r.json.hits[0].chunk.id).toBe('glm:tx:0');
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
      await indexVideo(env, 'v1', [chunk('v1', 0, 'rust borrow checker')]);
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

    it('sync push indexes chunks and deletes trashed videos', async () => {
      const chunks = [chunk('s1', 0, 'zig comptime generics')];
      const push = await call(env, '/sync/push', {
        body: { entries: [{ videoId: 's1', contentHash: 'h1', entry: { videoId: 's1', title: 'Zig' }, chunks }], backupToGithub: false },
      });
      expect(push.res.status).toBe(200);
      expect(push.json).toMatchObject({ ok: true, syncedCount: 1, indexedCount: 1 });
      expect((await call(env, '/search', { body: { query: 'zig comptime' } })).json.hits).toHaveLength(1);
      await call(env, '/sync/push', {
        body: { entries: [{ videoId: 's1', contentHash: 'h2', entry: { videoId: 's1', trashedAt: 5 } }] },
      });
      expect((await call(env, '/search', { body: { query: 'zig comptime' } })).json.hits).toHaveLength(0);
    });
  });
});
