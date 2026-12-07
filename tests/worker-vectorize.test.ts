import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleRequest, type AiLike, type D1Like, type D1StatementLike, type Env } from '../cloudflare-rag/src/index';
import { BGE_QUERY_PREFIX } from '../cloudflare-rag/src/lib';
import {
  VECTORIZE_PENDING_SUFFIX,
  dequantizeInt8,
  parseBackfillParams,
  seqFromVectorId,
  vectorIdForSeq,
  type VectorizeLike,
  type VectorizeMatchLike,
  type VectorizeQueryOptionsLike,
  type VectorizeVectorLike,
} from '../cloudflare-rag/src/vectorize';

/*
 * Optional Vectorize dense store. Same in-memory D1 (node:sqlite + every migration) and
 * bag-of-words AI fakes as worker-handler.test.ts, plus an in-memory VectorizeLike that does exact
 * cosine over float32 copies and enforces the limits the Worker is written against (64-byte ids,
 * 1000 vectors per upsert, topK <= 100, fixed dimension). It cannot reproduce the real service's
 * approximate search or metadata indexes. Asynchronous mutation processing is modelled by `lagging`:
 * mutations are then queued and applied only when the test calls advance().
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
let migrations: string[] = [];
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
    .map((name) => fsMod.readFileSync(new URL(name, dir), 'utf8'));
} catch {
  DatabaseSync = null;
}

const DIMS = 768;
const API_KEY = 'test-key-123';
const BASE = 'https://rag.example.workers.dev';

interface FakeD1 extends D1Like {
  sqlLog: string[];
  raw: SqliteDb;
}

function normalizeRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) out[k] = v instanceof Uint8Array ? Array.from(v) : v;
  return out;
}

function createFakeD1(): FakeD1 {
  const db = new DatabaseSync!(':memory:');
  for (const sql of migrations) db.exec(sql);
  const fake: FakeD1 = {
    sqlLog: [],
    raw: db,
    prepare(sql: string): D1StatementLike {
      const make = (params: unknown[]): D1StatementLike & { runSync(): void } => ({
        bind: (...values: unknown[]) => make(values),
        async all<T>() {
          fake.sqlLog.push(sql);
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
}

function createFakeAi(): FakeAi {
  const ai: FakeAi = {
    calls: [],
    dims: DIMS,
    async run(model: string, inputs: { text: string[] }) {
      ai.calls.push({ model, text: inputs.text });
      return { shape: [inputs.text.length, ai.dims], data: inputs.text.map((t) => fakeEmbed(t, ai.dims)) };
    },
  };
  return ai;
}

type Op = 'query' | 'upsert' | 'deleteByIds' | 'describe';

class FakeVectorize implements VectorizeLike {
  readonly store = new Map<string, { values: Float32Array; metadata?: Record<string, unknown> }>();
  readonly calls: Array<{ op: Op; size: number }> = [];
  failing = new Set<Op>();
  /** When true, upserts and deletes are accepted but queued until advance() applies them. */
  lagging = false;
  /**
   * Added to every returned score. The real service returns approximate scores unless values are
   * requested; a negative offset models a score that underestimates the exact cosine.
   */
  scoreOffset = 0;
  readonly queued: Array<() => void> = [];
  private mutation = 0;

  /** dims is the index dimension; metric, when given, is reported v1-style under describe().config. */
  constructor(
    readonly dims = DIMS,
    readonly metric?: string
  ) {}

  private enter(op: Op, size: number): void {
    this.calls.push({ op, size });
    if (this.failing.has(op)) throw new Error(`VECTORIZE_ERROR: injected ${op} failure`);
  }

  count(op: Op): number {
    return this.calls.filter((c) => c.op === op).length;
  }

  /** Apply the next n queued mutations (all by default), in the order they were accepted. */
  advance(n = Infinity): void {
    for (let i = 0; i < n && this.queued.length > 0; i++) this.queued.shift()!();
  }

  private apply(mutate: () => void): void {
    if (this.lagging) this.queued.push(mutate);
    else mutate();
  }

  async query(vector: number[] | Float32Array | Float64Array, options: VectorizeQueryOptionsLike = {}) {
    this.enter('query', 1);
    const topK = options.topK ?? 5;
    if (topK < 1 || topK > 100) throw new Error(`topK ${topK} out of range`);
    if (options.returnValues || options.returnMetadata === 'all' || options.returnMetadata === true) {
      if (topK > 50) throw new Error('topK > 50 with values or full metadata');
    }
    if (vector.length !== this.dims) throw new Error('query dimension mismatch');
    const q = Float32Array.from(vector);
    const scored: VectorizeMatchLike[] = [];
    for (const [id, v] of this.store) scored.push({ id, score: cosine(q, v.values) });
    scored.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));
    const matches = scored.slice(0, topK).map((m) => ({ ...m, score: m.score + this.scoreOffset }));
    return { matches, count: matches.length };
  }

  async upsert(vectors: VectorizeVectorLike[]) {
    this.enter('upsert', vectors.length);
    if (vectors.length > 1000) throw new Error('more than 1000 vectors in one upsert');
    for (const v of vectors) {
      if (new TextEncoder().encode(v.id).byteLength > 64) throw new Error(`id over 64 bytes: ${v.id}`);
      if (v.values.length !== this.dims) throw new Error('vector dimension mismatch');
      if (JSON.stringify(v.metadata ?? {}).length > 10 * 1024) throw new Error('metadata over 10 KiB');
    }
    const copies = vectors.map((v) => ({ id: v.id, values: Float32Array.from(v.values), metadata: v.metadata }));
    this.apply(() => {
      for (const v of copies) this.store.set(v.id, { values: v.values, metadata: v.metadata });
    });
    return { mutationId: `m${++this.mutation}` };
  }

  async deleteByIds(ids: string[]) {
    this.enter('deleteByIds', ids.length);
    const copy = [...ids];
    this.apply(() => {
      for (const id of copy) this.store.delete(id);
    });
    return { mutationId: `m${++this.mutation}` };
  }

  async describe() {
    this.enter('describe', 0);
    return {
      vectorCount: this.store.size,
      dimensions: this.dims,
      ...(this.metric ? { config: { dimensions: this.dims, metric: this.metric } } : {}),
    };
  }
}

function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  let ma = 0;
  let mb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    ma += a[i]! * a[i]!;
    mb += b[i]! * b[i]!;
  }
  const d = Math.sqrt(ma) * Math.sqrt(mb);
  return d > 0 ? dot / d : 0;
}

const ctx = { waitUntil: (_p: Promise<unknown>) => {} };

async function call(env: Env, path: string, init: { method?: string; body?: unknown; auth?: string | null } = {}) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (init.auth !== null) headers.Authorization = `Bearer ${init.auth ?? API_KEY}`;
  const method = init.method ?? (init.body !== undefined ? 'POST' : 'GET');
  const res = await handleRequest(
    new Request(`${BASE}${path}`, { method, headers, ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}) }),
    env,
    ctx
  );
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

/** The SQL of the D1 brute-force dense scan (every vector of the model's dimension). */
const isFullScan = (sql: string) => /FROM chunks c WHERE c\.dims = \?/.test(sql) && !sql.includes('seq IN');
const isVectorizeLookup = (sql: string) => sql.includes('c.seq IN (');
/** The count of dense-eligible D1 chunks used by the small-index completeness check. */
const isEligibleCount = (sql: string) => sql.includes('SELECT COUNT(*) AS n FROM chunks WHERE dims = ?');

/** A mixed fixture: several topics, categories, tags and entity types; ~90 chunks. */
const TOPICS = [
  { words: 'rust borrow checker lifetimes ownership', category: 'Tech / Rust', tags: ['systems', 'rust'], entityTypes: ['language'] },
  { words: 'kubernetes pods deployments helm charts', category: 'Tech / Infra', tags: ['devops'], entityTypes: ['tool'] },
  { words: 'sourdough bread hydration starter crumb', category: 'Cooking', tags: ['baking'], entityTypes: ['recipe'] },
  { words: 'transformer attention heads embeddings tokens', category: 'AI & Tech / Models', tags: ['ml', 'llm'], entityTypes: ['model'] },
  { words: 'postgres indexing vacuum query planner', category: 'Tech / Databases', tags: ['databases'], entityTypes: ['tool'] },
];

async function seedFixture(env: Env): Promise<void> {
  for (let v = 0; v < 18; v++) {
    const t = TOPICS[v % TOPICS.length]!;
    const words = t.words.split(' ');
    const videoId = `fx${String(v).padStart(2, '0')}`;
    await indexVideo(
      env,
      videoId,
      Array.from({ length: 5 }, (_, i) =>
        chunk(videoId, i, `${words[i % words.length]} ${words[(i + v) % words.length]} part ${i} episode ${v}`, {
          category: t.category,
          tags: t.tags,
          entityTypes: t.entityTypes,
        })
      )
    );
  }
}

const QUERIES: Array<{ query: string; topK?: number; filters?: Record<string, string> }> = [
  { query: 'rust ownership lifetimes' },
  { query: 'helm charts', topK: 5 },
  { query: 'bread starter hydration', topK: 50 },
  { query: 'attention embeddings', filters: { category: 'AI & Tech' } },
  { query: 'query planner vacuum', filters: { tag: 'databases' } },
  { query: 'deployments pods', filters: { entityType: 'tool' } },
  { query: 'rust', filters: { category: 'Tech' }, topK: 20 },
  { query: 'sourdough', filters: { category: 'uncategorized' } },
  { query: 'completely unrelated quantum gardening' },
];

describe.skipIf(!DatabaseSync)('worker with an optional Vectorize binding', () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    errorSpy.mockRestore();
    warnSpy.mockRestore();
  });

  /**
   * settle is VECTORIZE_SETTLE_SECONDS: '0' (no settling window) unless a test sets it; null leaves
   * it unset (the default window). The fake applies writes at once, so most tests need no window.
   */
  function makeEnv(withVectorize: boolean, settle: string | null = '0'): { env: Env; db: FakeD1; ai: FakeAi; vz: FakeVectorize } {
    const db = createFakeD1();
    const ai = createFakeAi();
    const vz = new FakeVectorize();
    const env: Env = {
      DB: db,
      AI: ai,
      RAG_API_KEY: API_KEY,
      ...(settle === null ? {} : { VECTORIZE_SETTLE_SECONDS: settle }),
      ...(withVectorize ? { VECTORIZE: vz } : {}),
    };
    return { env, db, ai, vz };
  }

  const seqsOf = (db: FakeD1, videoId?: string) =>
    db.raw
      .prepare(`SELECT seq FROM chunks${videoId ? ' WHERE video_id = ?' : ''} ORDER BY seq`)
      .all(...(videoId ? [videoId] : []))
      .map((r) => Number(r.seq));

  /** The Vectorize store holds exactly one vector per D1 chunk, with the dequantised D1 values. */
  function expectStoreMirrorsD1(db: FakeD1, vz: FakeVectorize): void {
    const rows = db.raw.prepare('SELECT seq, video_id, vec_int8 FROM chunks ORDER BY seq').all();
    expect([...vz.store.keys()].sort()).toEqual(rows.map((r) => vectorIdForSeq(Number(r.seq))).sort());
    for (const r of rows) {
      const stored = vz.store.get(vectorIdForSeq(Number(r.seq)))!;
      const expected = Float32Array.from(dequantizeInt8(new Int8Array((r.vec_int8 as Uint8Array).buffer.slice(0))));
      expect(stored.values).toEqual(expected);
      expect(stored.metadata).toEqual({ videoId: r.video_id });
    }
  }

  describe('helpers', () => {
    it('vector ids derive from chunks.seq and fit the 64-byte id limit', () => {
      expect(vectorIdForSeq(42)).toBe('c42');
      expect(seqFromVectorId('c42')).toBe(42);
      expect(seqFromVectorId(vectorIdForSeq(Number.MAX_SAFE_INTEGER))).toBe(Number.MAX_SAFE_INTEGER);
      expect(new TextEncoder().encode(vectorIdForSeq(Number.MAX_SAFE_INTEGER)).byteLength).toBeLessThanOrEqual(64);
      for (const bad of ['42', 'c', 'c-1', 'c1.5', 'vid:tx:0', 'c12345678901234567', 'c9007199254740993']) expect(seqFromVectorId(bad)).toBeNull();
    });

    it('parses backfill paging parameters', () => {
      expect(parseBackfillParams(new URLSearchParams(''))).toEqual({ after: 0, limit: 500 });
      expect(parseBackfillParams(new URLSearchParams('cursor=17&limit=5000'))).toEqual({ after: 17, limit: 1000 });
      expect(parseBackfillParams(new URLSearchParams('limit=0'))).toEqual({ after: 0, limit: 1 });
      expect(parseBackfillParams(new URLSearchParams('cursor=-3'))).toHaveProperty('error');
      expect(parseBackfillParams(new URLSearchParams('cursor=abc'))).toHaveProperty('error');
    });
  });

  describe('binding absent', () => {
    it('keeps every response shape and issues no Vectorize-related SQL', async () => {
      const { env, db } = makeEnv(false);
      const idx = await indexVideo(env, 'na01', [chunk('na01', 0, 'rust borrow checker')]);
      expect(idx.json).toEqual({ ok: true, skipped: false, videoId: 'na01', chunkCount: 1, embeddingModel: '@cf/baai/bge-base-en-v1.5' });
      const health = await call(env, '/health');
      expect(health.json).not.toHaveProperty('vectorize');
      const search = await call(env, '/search', { body: { query: 'rust borrow' } });
      expect(search.json.hits).toHaveLength(1);
      expect(search.json.dense).toEqual({ source: 'd1-scan', reason: 'no-binding' });
      expect(db.sqlLog.some(isFullScan)).toBe(true);
      const del = await call(env, '/video/na01', { method: 'DELETE' });
      expect(del.json).toEqual({ ok: true, deletedVideoId: 'na01' });
      const push = await call(env, '/sync/push', {
        body: { entries: [{ videoId: 'na02', contentHash: 'h', entry: { videoId: 'na02' }, chunks: [chunk('na02', 0, 'zig')] }], backupToGithub: false },
      });
      expect(push.json).not.toHaveProperty('vectorizeNotUpdated');
      expect(db.sqlLog.some((s) => /SELECT seq|seq IN|#vectorize|worker_state/.test(s))).toBe(false);
      const backfill = await call(env, '/admin/vectorize-backfill', { method: 'POST' });
      expect(backfill.res.status).toBe(400);
      expect(backfill.json.error).toContain('No VECTORIZE binding');
    });

    it('ignores a bound index when the embedding model is not 768-d', async () => {
      const { env, ai, vz, db } = makeEnv(true);
      ai.dims = 384;
      const small: Env = { ...env, EMBEDDING_MODEL: '@cf/baai/bge-small-en-v1.5' };
      const idx = await indexVideo(small, 'sm01', [chunk('sm01', 0, 'tiny model text')]);
      expect(idx.json).not.toHaveProperty('vectorize');
      const search = await call(small, '/search', { body: { query: 'tiny model' } });
      expect(search.json.hits).toHaveLength(1);
      expect(search.json.dense).toEqual({ source: 'd1-scan', reason: 'model-dims' });
      expect(vz.calls).toEqual([]);
      expect(db.sqlLog.some(isFullScan)).toBe(true);
      const health = await call(small, '/health');
      expect(health.json.vectorize).toMatchObject({ bound: true, active: false, expectedVectorCount: 0 });
    });
  });

  describe('index and search parity with the D1 path', () => {
    it('returns identical hits (ids, scores, ranks, similarity) on the same fixture', async () => {
      const d1 = makeEnv(false);
      const vx = makeEnv(true);
      await seedFixture(d1.env);
      await seedFixture(vx.env);
      expectStoreMirrorsD1(vx.db, vx.vz);

      vx.db.sqlLog = [];
      let nonEmpty = 0;
      for (const q of QUERIES) {
        const a = await call(d1.env, '/search', { body: q });
        const b = await call(vx.env, '/search', { body: q });
        expect(b.res.status).toBe(200);
        expect(b.json.hits, JSON.stringify(q)).toEqual(a.json.hits);
        expect(a.json.dense).toEqual({ source: 'd1-scan', reason: 'no-binding' });
        expect(b.json.dense, JSON.stringify(q)).toEqual({ source: 'vectorize' });
        if (a.json.hits.length > 0) nonEmpty += 1;
      }
      expect(nonEmpty).toBeGreaterThanOrEqual(QUERIES.length - 2);
      // Every query used Vectorize; none needed the full D1 scan.
      expect(vx.vz.count('query')).toBe(QUERIES.length);
      expect(vx.db.sqlLog.some(isFullScan)).toBe(false);
      expect(vx.db.sqlLog.filter(isVectorizeLookup)).toHaveLength(QUERIES.length);
      // The completeness count runs only when Vectorize returned fewer than topK matches: here the
      // 90-vector index fills the unfiltered topK (64) but not the filtered one (100).
      expect(vx.db.sqlLog.filter(isEligibleCount)).toHaveLength(QUERIES.filter((q) => q.filters).length);
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it('over-fetches 2x the candidate pool unfiltered and 100 when filtered, without values or metadata', async () => {
      const { env, vz } = makeEnv(true);
      const spy = vi.spyOn(vz, 'query');
      await indexVideo(env, 'of01', [chunk('of01', 0, 'rust borrow checker', { category: 'Tech' })]);
      await call(env, '/search', { body: { query: 'rust' } });
      await call(env, '/search', { body: { query: 'rust', filters: { category: 'Tech' } } });
      expect(spy.mock.calls[0]![1]).toEqual({ topK: 64, returnValues: false, returnMetadata: 'none' });
      expect(spy.mock.calls[1]![1]).toEqual({ topK: 100, returnValues: false, returnMetadata: 'none' });
      expect(spy.mock.calls[0]![0]).toHaveLength(768);
    });

    it('a large video is upserted in batches within the per-call limit', async () => {
      const { env, vz, db } = makeEnv(true);
      const r = await indexVideo(env, 'big1', Array.from({ length: 1000 }, (_, i) => chunk('big1', i, `kotlin passage ${i}`)));
      expect(r.json.vectorize).toEqual({ updated: true, upserted: 1000, deleted: 0 });
      expect(vz.calls.filter((c) => c.op === 'upsert').map((c) => c.size)).toEqual([500, 500]);
      expectStoreMirrorsD1(db, vz);
    });
  });

  describe('keeping Vectorize in step with D1', () => {
    it('re-index removes vectors of replaced chunks and keeps unchanged ones searchable', async () => {
      const { env, db, vz } = makeEnv(true);
      await indexVideo(env, 'ri01', [chunk('ri01', 0, 'alpha'), chunk('ri01', 1, 'beta'), chunk('ri01', 2, 'gamma')], { contentHash: 'v1' });
      await indexVideo(env, 'ri02', [chunk('ri02', 0, 'delta')]);
      const before = seqsOf(db, 'ri01');
      const r = await indexVideo(env, 'ri01', [chunk('ri01', 0, 'alpha'), chunk('ri01', 1, 'epsilon')], { contentHash: 'v2' });
      expect(r.json.vectorize).toMatchObject({ updated: true, upserted: 2 });
      const after = seqsOf(db, 'ri01');
      expect(after).toHaveLength(2);
      for (const s of before.filter((x) => !after.includes(x))) expect(vz.store.has(vectorIdForSeq(s))).toBe(false);
      expectStoreMirrorsD1(db, vz);
      const hits = (await call(env, '/search', { body: { query: 'gamma' } })).json.hits;
      expect(hits).toEqual([]);
      const alpha = (await call(env, '/search', { body: { query: 'alpha' } })).json.hits;
      expect(alpha.map((h: any) => h.chunk.id)).toEqual(['ri01:tx:0']);
    });

    it('a repeat /index with the same content does not touch Vectorize', async () => {
      const { env, vz } = makeEnv(true);
      const chunks = [chunk('rp01', 0, 'same content')];
      await indexVideo(env, 'rp01', chunks);
      vz.calls.length = 0;
      const again = await indexVideo(env, 'rp01', chunks);
      expect(again.json).toEqual({ ok: true, skipped: true, videoId: 'rp01', chunkCount: 1 });
      expect(vz.calls).toEqual([]);
    });

    it('DELETE /video/:id and trashing through /sync/push remove the video vectors only', async () => {
      const { env, db, vz } = makeEnv(true);
      await indexVideo(env, 'dl01', [chunk('dl01', 0, 'one'), chunk('dl01', 1, 'two')]);
      await indexVideo(env, 'dl02', [chunk('dl02', 0, 'three')]);
      const del = await call(env, '/video/dl01', { method: 'DELETE' });
      expect(del.json).toEqual({ ok: true, deletedVideoId: 'dl01', vectorize: { updated: true, upserted: 0, deleted: 2 } });
      expectStoreMirrorsD1(db, vz);
      expect(vz.store.size).toBe(1);

      await call(env, '/sync/push', {
        body: { entries: [{ videoId: 'tr01', contentHash: 'h1', entry: { videoId: 'tr01' }, chunks: [chunk('tr01', 0, 'haskell monads')] }], backupToGithub: false },
      });
      expect(vz.store.size).toBe(2);
      const trash = await call(env, '/sync/push', {
        body: { entries: [{ videoId: 'tr01', contentHash: 'h2', entry: { videoId: 'tr01', trashedAt: 7 } }], backupToGithub: false },
      });
      expect(trash.json).not.toHaveProperty('vectorizeNotUpdated');
      expectStoreMirrorsD1(db, vz);
      expect(vz.store.size).toBe(1);
    });
  });

  describe('filters', () => {
    it('post-filters in D1 and falls back to the full scan when the over-fetched window is exhausted', async () => {
      const d1 = makeEnv(false);
      const vx = makeEnv(true);
      for (const e of [d1.env, vx.env]) {
        // 120 near-identical "Cooking" chunks outrank the single "Tech" chunk for this query.
        for (let v = 0; v < 24; v++) {
          await indexVideo(e, `ck_${v}`, Array.from({ length: 5 }, (_, i) => chunk(`ck_${v}`, i, `kubernetes kubernetes cluster ${i}`, { category: 'Cooking' })));
        }
        await indexVideo(e, 'tech1', [chunk('tech1', 0, 'kubernetes cluster upgrade notes', { category: 'Tech / Infra' })]);
      }
      vx.db.sqlLog = [];
      const q = { query: 'kubernetes cluster', filters: { category: 'Tech' } };
      const a = await call(d1.env, '/search', { body: q });
      const b = await call(vx.env, '/search', { body: q });
      expect(b.json.hits).toEqual(a.json.hits);
      expect(b.json.dense).toEqual({ source: 'd1-scan', reason: 'window-exhausted' });
      expect(b.json.hits.map((h: any) => h.chunk.id)).toEqual(['tech1:tx:0']);
      expect(b.json.hits[0].vectorRank).toBe(1);
      expect(vx.db.sqlLog.some(isVectorizeLookup)).toBe(true);
      expect(vx.db.sqlLog.some(isFullScan)).toBe(true);
      expect(warnSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('\n')).toContain('candidate window exhausted');
    });

    it('falls back when approximate scores put the window end just under the floor', async () => {
      // 100 "Cooking" chunks at an exact cosine of ~0.42 fill the filtered window; the one "Tech"
      // chunk (~0.41, above the 0.4 floor) is past it. Vectorize underestimates every score by 0.03,
      // so the lowest returned score (~0.39) is below the floor although the exact one is not.
      const unit = (a: number, own: number) => {
        const v = new Array<number>(DIMS).fill(0);
        v[0] = a;
        v[own] = Math.sqrt(1 - a * a);
        return btoa(String.fromCharCode(...new Uint8Array(Int8Array.from(v, (x) => Math.round(x * 127)).buffer)));
      };
      const d1 = makeEnv(false);
      const vx = makeEnv(true);
      vx.vz.scoreOffset = -0.03;
      for (const e of [d1.env, vx.env]) {
        for (let v = 0; v < 20; v++) {
          await indexVideo(e, `ap_${v}`, Array.from({ length: 5 }, (_, i) => chunk(`ap_${v}`, i, `filler ${v} ${i}`, { category: 'Cooking', vecInt8B64: unit(0.42, 1 + v * 5 + i) })));
        }
        await indexVideo(e, 'aptech', [chunk('aptech', 0, 'tech notes', { category: 'Tech', vecInt8B64: unit(0.41, 700) })]);
      }
      const q = { query: 'zzqv', queryVector: Array.from({ length: DIMS }, (_, j) => (j === 0 ? 1 : 0)), filters: { category: 'Tech' } };
      const a = await call(d1.env, '/search', { body: q });
      const b = await call(vx.env, '/search', { body: q });
      expect(a.json.hits.map((h: any) => h.chunk.id)).toEqual(['aptech:tx:0']);
      expect(b.json.hits).toEqual(a.json.hits);
      expect(b.json.dense).toEqual({ source: 'd1-scan', reason: 'window-exhausted' });
    });

    it('does not fall back when the window ends below the similarity floor', async () => {
      const { env, db } = makeEnv(true);
      for (let v = 0; v < 21; v++) {
        await indexVideo(env, `nf_${v}`, Array.from({ length: 5 }, (_, i) => chunk(`nf_${v}`, i, `unrelated filler words ${v} ${i}`, { category: 'Other' })));
      }
      await indexVideo(env, 'nft1', [chunk('nft1', 0, 'graphql schema stitching', { category: 'Tech' })]);
      db.sqlLog = [];
      const r = await call(env, '/search', { body: { query: 'graphql schema', filters: { category: 'Tech' } } });
      expect(r.json.hits.map((h: any) => h.chunk.id)).toEqual(['nft1:tx:0']);
      expect(r.json.dense).toEqual({ source: 'vectorize' });
      expect(db.sqlLog.some(isFullScan)).toBe(false);
    });
  });

  describe('failure semantics', () => {
    it('falls back to the D1 scan and logs when the Vectorize query throws', async () => {
      const d1 = makeEnv(false);
      const vx = makeEnv(true);
      await seedFixture(d1.env);
      await seedFixture(vx.env);
      vx.vz.failing.add('query');
      for (const q of QUERIES.slice(0, 4)) {
        const a = await call(d1.env, '/search', { body: q });
        const b = await call(vx.env, '/search', { body: q });
        expect(b.res.status).toBe(200);
        expect(b.json.hits).toEqual(a.json.hits);
        expect(b.json.dense).toEqual({ source: 'd1-scan', reason: 'query-error' });
      }
      expect(vx.db.sqlLog.some(isFullScan)).toBe(true);
      expect(errorSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('\n')).toContain('Vectorize query failed');
    });

    it('falls back to the D1 scan when the index is empty (not backfilled yet)', async () => {
      const { env, vz, db } = makeEnv(true);
      await indexVideo(env, 'em01', [chunk('em01', 0, 'elixir genservers')]);
      vz.store.clear();
      const r = await call(env, '/search', { body: { query: 'elixir genservers' } });
      expect(r.json.hits.map((h: any) => h.chunk.id)).toEqual(['em01:tx:0']);
      expect(r.json.dense).toEqual({ source: 'd1-scan', reason: 'no-matches' });
      expect(db.sqlLog.some(isFullScan)).toBe(true);
    });

    it('ignores stale or foreign vector ids that no longer resolve to a D1 row', async () => {
      const { env, vz } = makeEnv(true);
      await indexVideo(env, 'st01', [chunk('st01', 0, 'erlang beam scheduler')]);
      await vz.upsert([
        { id: 'c999999', values: dequantizeInt8(new Int8Array(DIMS).fill(1)) },
        { id: 'not-ours', values: dequantizeInt8(new Int8Array(DIMS).fill(2)) },
      ]);
      const r = await call(env, '/search', { body: { query: 'erlang beam scheduler' } });
      expect(r.json.hits.map((h: any) => h.chunk.id)).toEqual(['st01:tx:0']);
      expect(r.json.dense).toEqual({ source: 'vectorize' });
    });

    it('an upsert failure keeps the D1 write, reports it, and the next identical /index retries it', async () => {
      const { env, db, ai, vz } = makeEnv(true);
      vz.failing.add('upsert');
      const r = await call(env, '/index', { body: { videoId: 'uf01', contentHash: 'h1', chunks: [chunk('uf01', 0, 'ocaml functors'), chunk('uf01', 1, 'ocaml modules')] } });
      expect(r.res.status).toBe(200);
      expect(r.json).toMatchObject({ ok: true, skipped: false, chunkCount: 2 });
      expect(r.json.vectorize).toMatchObject({ updated: false, upserted: 0 });
      expect(r.json.vectorize.error).toContain('/admin/vectorize-backfill');
      expect(r.text).not.toContain('injected');
      expect(db.raw.prepare(`SELECT COUNT(*) AS n FROM chunks WHERE video_id = 'uf01'`).get()!.n).toBe(2);
      expect(db.raw.prepare(`SELECT content_hash FROM video_meta WHERE video_id = 'uf01'`).get()!.content_hash).toBe(`h1${VECTORIZE_PENDING_SUFFIX}`);
      expect((await call(env, '/health')).json.vectorize).toMatchObject({ pendingVideoCount: 1, expectedVectorCount: 2, indexVectorCount: 0 });
      // Still searchable meanwhile (empty index -> D1 scan).
      expect((await call(env, '/search', { body: { query: 'ocaml functors' } })).json.hits[0].chunk.id).toBe('uf01:tx:0');

      vz.failing.clear();
      ai.calls = [];
      const retry = await call(env, '/index', { body: { videoId: 'uf01', contentHash: 'h1', chunks: [chunk('uf01', 0, 'ocaml functors'), chunk('uf01', 1, 'ocaml modules')] } });
      expect(retry.json).toMatchObject({ skipped: false, vectorize: { updated: true, upserted: 2 } });
      expect(ai.calls).toHaveLength(0); // every vector reused from D1
      expect(db.raw.prepare(`SELECT content_hash FROM video_meta WHERE video_id = 'uf01'`).get()!.content_hash).toBe('h1');
      expectStoreMirrorsD1(db, vz);
      expect((await call(env, '/index', { body: { videoId: 'uf01', contentHash: 'h1', chunks: [chunk('uf01', 0, 'ocaml functors'), chunk('uf01', 1, 'ocaml modules')] } })).json.skipped).toBe(true);
    });

    it('/sync/push lists videos whose vectors were not updated and re-indexes them on the next push', async () => {
      const { env, db, vz } = makeEnv(true);
      const entries = [{ videoId: 'sp01', contentHash: 'h1', entry: { videoId: 'sp01' }, chunks: [chunk('sp01', 0, 'clojure macros')] }];
      vz.failing.add('upsert');
      const first = await call(env, '/sync/push', { body: { entries, backupToGithub: false } });
      expect(first.json).toMatchObject({ ok: true, indexedCount: 1, vectorizeNotUpdated: ['sp01'] });
      vz.failing.clear();
      const second = await call(env, '/sync/push', { body: { entries, backupToGithub: false } });
      expect(second.json).toMatchObject({ ok: true, skippedCount: 1, indexedCount: 1 });
      expect(second.json).not.toHaveProperty('vectorizeNotUpdated');
      expectStoreMirrorsD1(db, vz);
    });

    it('a delete failure still deletes the D1 rows and reports it', async () => {
      const { env, db, vz } = makeEnv(true);
      await indexVideo(env, 'df01', [chunk('df01', 0, 'scala implicits')]);
      vz.failing.add('deleteByIds');
      const r = await call(env, '/video/df01', { method: 'DELETE' });
      expect(r.res.status).toBe(200);
      expect(r.json.vectorize).toMatchObject({ updated: false });
      expect(db.raw.prepare(`SELECT COUNT(*) AS n FROM chunks`).get()!.n).toBe(0);
      // The orphan vector is skipped at query time.
      vz.failing.clear();
      await indexVideo(env, 'df02', [chunk('df02', 0, 'scala implicits again')]);
      const hits = (await call(env, '/search', { body: { query: 'scala implicits' } })).json.hits;
      expect(hits.map((h: any) => h.chunk.videoId)).toEqual(['df02']);
    });
  });

  describe('index shape check', () => {
    async function expectInactive(vz: FakeVectorize, reason: string) {
      const { env: plain, db: plainDb } = makeEnv(false);
      const { env: base, db } = makeEnv(false);
      const env: Env = { ...base, VECTORIZE: vz };
      for (const e of [env, plain]) {
        const r = await indexVideo(e, 'sh01', [chunk('sh01', 0, 'erlang supervision trees'), chunk('sh01', 1, 'erlang hot code reload')]);
        expect(r.json).not.toHaveProperty('vectorize');
      }
      const del = await call(env, '/video/sh01', { method: 'DELETE' });
      expect(del.json).toEqual({ ok: true, deletedVideoId: 'sh01' });
      await indexVideo(env, 'sh01', [chunk('sh01', 0, 'erlang supervision trees'), chunk('sh01', 1, 'erlang hot code reload')]);
      const q = { query: 'erlang supervision' };
      const inactive = (await call(env, '/search', { body: q })).json;
      expect(inactive.hits).toEqual((await call(plain, '/search', { body: q })).json.hits);
      expect(inactive.dense).toEqual({ source: 'd1-scan', reason: 'index-shape' });
      expect(Number(db.raw.prepare('SELECT COUNT(*) AS n FROM chunks').get()!.n)).toBe(2);
      expect(Number(plainDb.raw.prepare('SELECT COUNT(*) AS n FROM chunks').get()!.n)).toBe(2);
      // Nothing written to or read from the mismatched index; describe() ran once for the isolate.
      expect(vz.calls.map((c) => c.op)).toEqual(['describe']);
      expect(vz.store.size).toBe(0);

      const bf = await call(env, '/admin/vectorize-backfill', { method: 'POST' });
      expect(bf.res.status).toBe(400);
      expect(bf.json.error).toContain(reason);

      const health = await call(env, '/health');
      expect(health.json.vectorize).toMatchObject({ bound: true, active: false, expectedVectorCount: 0, indexDims: vz.dims });
      expect(health.json.vectorize.inactiveReason).toContain(reason);
    }

    it('treats an index with the wrong dimensions as inactive and keeps D1 only', async () => {
      await expectInactive(new FakeVectorize(384), '384 dimensions');
    });

    it('treats an index with a non-cosine metric as inactive and keeps D1 only', async () => {
      await expectInactive(new FakeVectorize(DIMS, 'euclidean'), 'euclidean metric');
    });

    it('uses an index that reports 768 dimensions and the cosine metric', async () => {
      const vz = new FakeVectorize(DIMS, 'cosine');
      const { env: base, db } = makeEnv(false);
      const env: Env = { ...base, VECTORIZE: vz };
      const r = await indexVideo(env, 'sh02', [chunk('sh02', 0, 'elixir genservers')]);
      expect(r.json.vectorize).toMatchObject({ updated: true, upserted: 1 });
      expectStoreMirrorsD1(db, vz);
      expect((await call(env, '/health')).json.vectorize).toMatchObject({ active: true, indexDims: DIMS, indexMetric: 'cosine' });
    });

    it('does not cache a failed describe and treats the index as usable meanwhile', async () => {
      const { env, vz } = makeEnv(true);
      vz.failing.add('describe');
      expect((await indexVideo(env, 'sh03', [chunk('sh03', 0, 'zig comptime')])).json.vectorize).toMatchObject({ updated: true });
      vz.failing.clear();
      await indexVideo(env, 'sh04', [chunk('sh04', 0, 'zig allocators')]);
      await indexVideo(env, 'sh05', [chunk('sh05', 0, 'zig errors')]);
      expect(vz.count('describe')).toBe(2);
    });
  });

  describe('POST /admin/vectorize-backfill', () => {
    it('pages through D1 by seq, upserts dequantised vectors, and is idempotent', async () => {
      // Data written by the D1-only Worker, then the binding is added.
      const { env: plain, db } = makeEnv(false);
      await seedFixture(plain);
      const legacy = new Uint8Array(new Int8Array(384).fill(5).buffer);
      db.raw
        .prepare(
          `INSERT INTO chunks (id, video_id, title, kind, text, embed_text, vec_int8, dims, content_hash, updated_at)
           VALUES ('old:0', 'old', 'Old', 'transcript', 'old', 'old', ?, 384, 'h', 0)`
        )
        .run(legacy);
      const vz = new FakeVectorize();
      const env: Env = { ...plain, VECTORIZE: vz };
      const total = Number(db.raw.prepare('SELECT COUNT(*) AS n FROM chunks WHERE dims = 768').get()!.n);
      expect(total).toBe(90);

      const health = await call(env, '/health');
      expect(health.json.vectorize).toEqual({
        bound: true,
        active: true,
        expectedVectorCount: 90,
        indexVectorCount: 0,
        indexDims: 768,
        pendingVideoCount: 0,
        settlingUntil: null,
        inSync: false,
      });

      expect((await call(env, '/admin/vectorize-backfill', { method: 'POST', auth: 'wrong' })).res.status).toBe(401);
      expect((await call(env, '/admin/vectorize-backfill?cursor=x', { method: 'POST' })).res.status).toBe(400);

      let cursor: string | null = null;
      let pages = 0;
      let upserted = 0;
      do {
        const r: Awaited<ReturnType<typeof call>> = await call(env, `/admin/vectorize-backfill?limit=40${cursor ? `&cursor=${cursor}` : ''}`, { method: 'POST' });
        expect(r.res.status, r.text).toBe(200);
        upserted += r.json.upserted;
        cursor = r.json.nextCursor;
        pages += 1;
      } while (cursor && pages < 10);
      expect(pages).toBe(3);
      expect(upserted).toBe(90);
      expectStoreMirrorsD1Of768(db, vz);
      expect((await call(env, '/health')).json.vectorize).toMatchObject({ expectedVectorCount: 90, indexVectorCount: 90, inSync: true });

      // Running it again changes nothing.
      const snapshot = new Map([...vz.store].map(([k, v]) => [k, Array.from(v.values)]));
      const again = await call(env, '/admin/vectorize-backfill?limit=1000', { method: 'POST' });
      expect(again.json).toMatchObject({ ok: true, upserted: 90, nextCursor: null });
      expect(new Map([...vz.store].map(([k, v]) => [k, Array.from(v.values)]))).toEqual(snapshot);

      // Search now goes through Vectorize and matches the D1-only answers.
      for (const q of QUERIES.slice(0, 3)) {
        const viaIndex = (await call(env, '/search', { body: q })).json;
        expect(viaIndex.hits).toEqual((await call(plain, '/search', { body: q })).json.hits);
        expect(viaIndex.dense).toEqual({ source: 'vectorize' });
      }
      expect(vz.count('query')).toBe(3);
    });

    it('a failing upsert returns a generic 500 and the same cursor can be retried', async () => {
      const { env: plain } = makeEnv(false);
      await indexVideo(plain, 'bf01', [chunk('bf01', 0, 'one'), chunk('bf01', 1, 'two')]);
      const vz = new FakeVectorize();
      vz.failing.add('upsert');
      const env: Env = { ...plain, VECTORIZE: vz };
      const r = await call(env, '/admin/vectorize-backfill', { method: 'POST' });
      expect(r.res.status).toBe(500);
      expect(r.json.error).toBe('Internal error');
      vz.failing.clear();
      expect((await call(env, '/admin/vectorize-backfill', { method: 'POST' })).json).toMatchObject({ upserted: 2, nextCursor: null });
      expect(vz.store.size).toBe(2);
    });
  });

  describe('asynchronous Vectorize writes (index lag)', () => {
    // Measured on the real service: writes became visible to queries about four minutes later, and
    // in order (the first mutation first). The fake queues them until advance().
    const T0 = Date.UTC(2026, 0, 1, 12, 0, 0);
    const TEN_MIN = 600_000;

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'], now: T0 });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    const SETTLING = { source: 'd1-scan', reason: 'settling' };
    const VIA_INDEX = { source: 'vectorize' };
    const warnings = () => warnSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('\n');
    /** Query text without keyword overlap; only the (client-supplied) query vector can match. */
    const semanticOnly = (text: string) => ({ query: 'zzqv', queryVector: fakeEmbed(text) });

    /** A D1-only twin and a lagging Vectorize env; `run` applies the same writes to both. */
    function lagPair(settle: string | null) {
      const d1 = makeEnv(false, settle);
      const vx = makeEnv(true, settle);
      vx.vz.lagging = true;
      const both = async (fn: (env: Env) => Promise<unknown>) => {
        await fn(d1.env);
        await fn(vx.env);
      };
      /** Same hits as the D1-only twin; `dense` is the expected dense report of the Vectorize env. */
      const expectSameAsD1 = async (body: unknown, dense?: Record<string, string>) => {
        const a = await call(d1.env, '/search', { body });
        const b = await call(vx.env, '/search', { body });
        expect(b.res.status).toBe(200);
        expect(b.json.hits, JSON.stringify(body)).toEqual(a.json.hits);
        expect(a.json.dense).toEqual({ source: 'd1-scan', reason: 'no-binding' });
        if (dense) expect(b.json.dense, JSON.stringify(body)).toEqual(dense);
        return b.json.hits as any[];
      };
      return { d1, vx, both, expectSameAsD1 };
    }

    const X = 'lagx01';
    const Y = 'lagy01';
    const Z = 'lagz01';
    const TEXT = { [X]: 'haskell monads functors', [Y]: 'sourdough levain autolyse', [Z]: 'kubernetes helm operators' };

    it('(a) nothing applied yet: search equals the D1-only answer and /health reports the settling window', async () => {
      const { vx, both, expectSameAsD1 } = lagPair(null);
      await both(async (e) => {
        for (const v of [X, Y, Z] as const) await indexVideo(e, v, [chunk(v, 0, TEXT[v])]);
      });
      expect(vx.vz.store.size).toBe(0);
      expect(vx.vz.queued).toHaveLength(3);

      const kw = await expectSameAsD1({ query: 'sourdough levain' }, SETTLING);
      expect(kw[0].chunk.videoId).toBe(Y);
      const sem = await expectSameAsD1(semanticOnly(TEXT[Z]), SETTLING);
      expect(sem.map((h) => h.chunk.videoId)).toEqual([Z]);
      expect(sem[0]).toMatchObject({ vectorRank: 1, keywordRank: null });
      // Inside the settling window the index is not queried at all.
      expect(vx.vz.count('query')).toBe(0);
      expect(vx.db.sqlLog.some(isFullScan)).toBe(true);
      expect(warnings()).toContain('a Vectorize write may still be pending');

      const health = (await call(vx.env, '/health')).json.vectorize;
      expect(health).toMatchObject({
        active: true,
        expectedVectorCount: 3,
        indexVectorCount: 0,
        settlingUntil: new Date(T0 + TEN_MIN).toISOString(),
        inSync: false,
      });
    });

    it.each([
      ['VECTORIZE_SETTLE_SECONDS=0 (stale-id fallback)', '0'],
      ['the default settling window', null],
    ])('(b) partially applied index holding only stale ids still finds the new video, with %s', async (_label, settle) => {
      const { vx, both, expectSameAsD1 } = lagPair(settle);
      await both(async (e) => {
        await indexVideo(e, X, [chunk(X, 0, TEXT[X])]); // mutation 1: upsert X
        await indexVideo(e, Y, [chunk(Y, 0, TEXT[Y]), chunk(Y, 1, `${TEXT[Y]} crumb`)]); // 2: upsert Y
        expect((await call(e, `/video/${X}`, { method: 'DELETE' })).res.status).toBe(200); // 3: delete X
      });
      vx.vz.advance(1);
      expect([...vx.vz.store.keys()]).toHaveLength(1); // only X, whose D1 row is gone

      const lagging = settle === '0' ? { source: 'd1-scan', reason: 'stale-ids' } : SETTLING;
      const sem = await expectSameAsD1(semanticOnly(TEXT[Y]), lagging);
      expect(sem.map((h) => h.chunk.videoId)).toEqual([Y, Y]);
      expect(sem[0].vectorRank).toBe(1);
      expect(sem[0].similarity).toBeGreaterThan(0.9);
      const kw = await expectSameAsD1({ query: 'sourdough autolyse' }, lagging);
      expect(kw.every((h) => h.vectorRank !== null && h.similarity > 0)).toBe(true);
      expect(vx.db.sqlLog.some(isFullScan)).toBe(true);
      if (settle === '0') {
        expect(vx.vz.count('query')).toBe(2);
        expect(warnings()).toContain('Vectorize candidates match no D1 rows');
      } else {
        expect(vx.vz.count('query')).toBe(0);
      }
    });

    it.each([
      ['VECTORIZE_SETTLE_SECONDS=0 (completeness check)', '0'],
      ['the default settling window', null],
    ])('(c) a just-indexed video is visible to dense search while older vectors are present, with %s', async (_label, settle) => {
      const { vx, both, expectSameAsD1 } = lagPair(settle);
      await both(async (e) => {
        await indexVideo(e, X, [chunk(X, 0, TEXT[X])]);
        await indexVideo(e, Z, [chunk(Z, 0, TEXT[Z])]);
      });
      vx.vz.advance();
      await both(async (e) => {
        await indexVideo(e, Y, [chunk(Y, 0, TEXT[Y])]);
      });
      expect(vx.vz.store.size).toBe(2); // Y still queued

      const sem = await expectSameAsD1(semanticOnly(TEXT[Y]), settle === '0' ? { source: 'd1-scan', reason: 'out-of-sync' } : SETTLING);
      expect(sem.map((h) => h.chunk.videoId)).toEqual([Y]);
      expect(sem[0]).toMatchObject({ vectorRank: 1, keywordRank: null });
      if (settle === '0') {
        expect(vx.vz.count('query')).toBe(1);
        expect(vx.db.sqlLog.some(isEligibleCount)).toBe(true);
        expect(warnings()).toContain('index out of sync');
      } else {
        expect(vx.vz.count('query')).toBe(0);
      }
      expect(vx.db.sqlLog.some(isFullScan)).toBe(true);

      // Once Vectorize catches up the index is complete and used without falling back.
      vx.vz.advance();
      vi.setSystemTime(T0 + TEN_MIN + 1);
      vx.db.sqlLog = [];
      await expectSameAsD1(semanticOnly(TEXT[Y]), VIA_INDEX);
      expect(vx.db.sqlLog.some(isFullScan)).toBe(false);
      expect(vx.db.sqlLog.some(isVectorizeLookup)).toBe(true);
    });

    it('the settling window expires and the index is used again; /health follows it', async () => {
      const { vx, both, expectSameAsD1 } = lagPair(null);
      await both(async (e) => {
        await indexVideo(e, X, [chunk(X, 0, TEXT[X])]);
      });
      vx.vz.advance();
      vi.setSystemTime(T0 + TEN_MIN - 1000);
      await expectSameAsD1({ query: 'haskell monads' }, SETTLING);
      expect(vx.vz.count('query')).toBe(0);
      expect((await call(vx.env, '/health')).json.vectorize).toMatchObject({
        settlingUntil: new Date(T0 + TEN_MIN).toISOString(),
        inSync: false,
      });

      vi.setSystemTime(T0 + TEN_MIN);
      vx.db.sqlLog = [];
      await expectSameAsD1({ query: 'haskell monads' }, VIA_INDEX);
      expect(vx.vz.count('query')).toBe(1);
      expect(vx.db.sqlLog.some(isFullScan)).toBe(false);
      expect((await call(vx.env, '/health')).json.vectorize).toMatchObject({
        expectedVectorCount: 1,
        indexVectorCount: 1,
        settlingUntil: null,
        inSync: true,
      });

      // A later write (here a delete) opens a new window.
      vi.setSystemTime(T0 + 2 * TEN_MIN);
      await both(async (e) => {
        await call(e, `/video/${X}`, { method: 'DELETE' });
      });
      expect((await call(vx.env, '/health')).json.vectorize.settlingUntil).toBe(new Date(T0 + 3 * TEN_MIN).toISOString());
    });

    it('VECTORIZE_SETTLE_SECONDS sets the window length', async () => {
      const { vx, both, expectSameAsD1 } = lagPair('60');
      await both(async (e) => {
        await indexVideo(e, X, [chunk(X, 0, TEXT[X])]);
      });
      vx.vz.advance();
      vi.setSystemTime(T0 + 59_000);
      await expectSameAsD1({ query: 'haskell' }, SETTLING);
      expect(vx.vz.count('query')).toBe(0);
      vi.setSystemTime(T0 + 60_000);
      await expectSameAsD1({ query: 'haskell' }, VIA_INDEX);
      expect(vx.vz.count('query')).toBe(1);
    });

    it('VECTORIZE_SETTLE_SECONDS=0 disables the window: the write time is not read on search', async () => {
      const { env, db, vz } = makeEnv(true, '0');
      await indexVideo(env, X, [chunk(X, 0, TEXT[X])]);
      db.sqlLog = [];
      const r = await call(env, '/search', { body: { query: 'haskell monads' } });
      expect(r.json.hits.map((h: any) => h.chunk.videoId)).toEqual([X]);
      expect(r.json.dense).toEqual(VIA_INDEX);
      expect(vz.count('query')).toBe(1);
      expect(db.sqlLog.some((s) => s.includes('worker_state'))).toBe(false);
      expect(db.sqlLog.some(isFullScan)).toBe(false);
      expect((await call(env, '/health')).json.vectorize).toMatchObject({ settlingUntil: null, inSync: true });
    });

    it('small index whose vectors do not cover every D1 chunk falls back to the D1 scan', async () => {
      const { d1, vx, both, expectSameAsD1 } = lagPair('0');
      vx.vz.lagging = false;
      await both(async (e) => {
        await indexVideo(e, X, [chunk(X, 0, TEXT[X])]);
        await indexVideo(e, Y, [chunk(Y, 0, TEXT[Y]), chunk(Y, 1, `${TEXT[Y]} crumb`)]);
      });
      // A lost write: one of Y's vectors never reached the index.
      const ySeq = seqsOf(vx.db, Y)[1]!;
      vx.vz.store.delete(vectorIdForSeq(ySeq));
      vx.db.sqlLog = [];
      const hits = await expectSameAsD1(semanticOnly(TEXT[X]), { source: 'd1-scan', reason: 'out-of-sync' });
      expect(hits.map((h) => h.chunk.videoId)).toEqual([X]);
      expect(vx.db.sqlLog.some(isEligibleCount)).toBe(true);
      expect(vx.db.sqlLog.some(isFullScan)).toBe(true);
      expect(warnings()).toContain('covers 2 of 3 D1 chunks (index out of sync)');
      expect((await call(vx.env, '/health')).json.vectorize).toMatchObject({
        expectedVectorCount: 3,
        indexVectorCount: 2,
        settlingUntil: null,
        inSync: false,
      });
      expect(d1.db.sqlLog.some(isEligibleCount)).toBe(false);
    });

    it('backfill opens the settling window', async () => {
      const { env: plain } = makeEnv(false, null);
      await indexVideo(plain, X, [chunk(X, 0, TEXT[X])]);
      const vz = new FakeVectorize();
      vz.lagging = true;
      const env: Env = { ...plain, VECTORIZE: vz };
      expect((await call(env, '/health')).json.vectorize).toMatchObject({ settlingUntil: null, inSync: false, indexVectorCount: 0 });
      vi.setSystemTime(T0 + 5000);
      expect((await call(env, '/admin/vectorize-backfill', { method: 'POST' })).json).toMatchObject({ upserted: 1 });
      expect((await call(env, '/health')).json.vectorize).toMatchObject({
        settlingUntil: new Date(T0 + 5000 + TEN_MIN).toISOString(),
        inSync: false,
      });
      const during = (await call(env, '/search', { body: semanticOnly(TEXT[X]) })).json;
      expect(during.hits.map((h: any) => h.chunk.videoId)).toEqual([X]);
      expect(during.dense).toEqual(SETTLING);
      expect(vz.count('query')).toBe(0);
      vz.advance();
      vi.setSystemTime(T0 + 5000 + TEN_MIN);
      expect((await call(env, '/health')).json.vectorize).toMatchObject({ settlingUntil: null, inSync: true });
    });

    it('without migration 0004 the write time is unknown: writes still succeed and search uses the D1 scan', async () => {
      const { vx, both, expectSameAsD1 } = lagPair(null);
      vx.vz.lagging = false;
      vx.db.raw.exec('DROP TABLE worker_state');
      await both(async (e) => {
        const r = await indexVideo(e, X, [chunk(X, 0, TEXT[X])]);
        expect(r.json.ok).toBe(true);
      });
      expect(vx.vz.store.size).toBe(1);
      await expectSameAsD1({ query: 'haskell monads' }, { source: 'd1-scan', reason: 'write-time-unknown' });
      expect(vx.vz.count('query')).toBe(0);
      expect(errorSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('\n')).toContain('migration 0004');
      expect((await call(vx.env, '/health')).json.vectorize).toMatchObject({ settlingUntil: null, inSync: false });
    });
  });

  describe('similarity floor on the live four-chunk index', () => {
    // The state of a live test: 3 chunks of prev_tech01, 1 of prev_bike01, index in sync. The query
    // "tyre pressure gravel" (topK 3) returned one hit, vectorRank 1, keywordRank null, similarity
    // 0.524, while other queries returned three. Vectors are built so the query sits at the same
    // similarities: the bike chunk clears the 0.4 floor, the tech chunks do not.
    const TECH = [
      'Approximate nearest neighbour search trades a little recall for much lower latency.',
      'Cosine similarity compares the angle between two embedding vectors.',
      'A hybrid retriever fuses BM25 keyword ranks with dense vector ranks.',
    ];
    const BIKE = 'Lubricate the bike chain after wet rides so it does not rust.';
    /** Unit vector with weight a on axis 0, b on axis 1 and the rest on its own axis, as int8 base64. */
    const vecB64 = (a: number, b: number, own: number) => {
      const v = new Array<number>(DIMS).fill(0);
      v[0] = a;
      v[1] = b;
      v[own] = Math.sqrt(1 - a * a - b * b);
      const int8 = Int8Array.from(v, (x) => Math.round(x * 127));
      return btoa(String.fromCharCode(...new Uint8Array(int8.buffer)));
    };
    const axis = (i: number) => Array.from({ length: DIMS }, (_, j) => (j === i ? 1 : 0));

    async function seedLive(env: Env) {
      await indexVideo(
        env,
        'prev_tech01',
        TECH.map((t, i) => chunk('prev_tech01', i, t, { vecInt8B64: vecB64([0.38, 0.33, 0.29][i]!, [0.72, 0.56, 0.52][i]!, 10 + i) }))
      );
      await indexVideo(env, 'prev_bike01', [chunk('prev_bike01', 0, BIKE, { vecInt8B64: vecB64(0.524, 0.1, 20) })]);
    }

    it('returns the same single hit on the D1 scan, while settling, and through Vectorize', async () => {
      const plain = makeEnv(false);
      const settling = makeEnv(true, null);
      const settled = makeEnv(true, '0');
      for (const e of [plain, settling, settled]) await seedLive(e.env);
      expectStoreMirrorsD1(settled.db, settled.vz);

      const tyre = { query: 'tyre pressure gravel', topK: 3, queryVector: axis(0) };
      const tech = { query: 'zzqv', topK: 3, queryVector: axis(1) };
      const replies = async (body: unknown) => {
        const out = [];
        for (const e of [plain, settling, settled]) out.push((await call(e.env, '/search', { body })).json);
        return out;
      };

      const [a, b, c] = await replies(tyre);
      expect(a.dense).toEqual({ source: 'd1-scan', reason: 'no-binding' });
      expect(b.dense).toEqual({ source: 'd1-scan', reason: 'settling' });
      expect(c.dense).toEqual({ source: 'vectorize' });
      expect(b.hits).toEqual(a.hits);
      expect(c.hits).toEqual(a.hits);
      expect(a.hits).toHaveLength(1);
      expect(a.hits[0]).toMatchObject({ vectorRank: 1, keywordRank: null, chunk: { videoId: 'prev_bike01' } });
      expect(a.hits[0].similarity).toBeCloseTo(0.524, 2);
      // Vectorize did return all four vectors; the three tech chunks are dropped by the floor
      // (their similarities are 0.38 / 0.33 / 0.29), identically on every path.
      const spy = vi.spyOn(settled.vz, 'query');
      await call(settled.env, '/search', { body: tyre });
      expect((await spy.mock.results[0]!.value).matches).toHaveLength(4);

      // A query near the tech chunks clears the floor three times: the same three hits everywhere.
      const [d, e, f] = await replies(tech);
      expect(f.dense).toEqual({ source: 'vectorize' });
      expect(e.hits).toEqual(d.hits);
      expect(f.hits).toEqual(d.hits);
      expect(d.hits.map((h: any) => h.chunk.videoId)).toEqual(['prev_tech01', 'prev_tech01', 'prev_tech01']);
      expect(d.hits.map((h: any) => Number(h.similarity.toFixed(2)))).toEqual([0.72, 0.56, 0.52]);

      // With the floor lowered, the same tyre query returns three hits on both paths.
      for (const e of [plain, settled]) e.env.MIN_DENSE_SIMILARITY = '0.25';
      const low = [(await call(plain.env, '/search', { body: tyre })).json, (await call(settled.env, '/search', { body: tyre })).json];
      expect(low[1].dense).toEqual({ source: 'vectorize' });
      expect(low[1].hits).toEqual(low[0].hits);
      expect(low[0].hits).toHaveLength(3);
    });
  });

  function expectStoreMirrorsD1Of768(db: FakeD1, vz: FakeVectorize): void {
    const rows = db.raw.prepare('SELECT seq FROM chunks WHERE dims = 768 ORDER BY seq').all();
    expect([...vz.store.keys()].sort()).toEqual(rows.map((r) => vectorIdForSeq(Number(r.seq))).sort());
  }
});
