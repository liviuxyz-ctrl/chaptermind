import { describe, expect, it } from 'vitest';
import {
  BGE_QUERY_PREFIX,
  DEFAULT_EMBEDDING_MODEL,
  HttpError,
  LIMITS,
  assertDims,
  base64ToInt8,
  buildCorsHeaders,
  buildFilterSql,
  buildQueryEmbeddingText,
  clampTopK,
  computeEmbedKey,
  decodeSyncCursor,
  encodeSyncCursor,
  constantTimeEqual,
  cosineInt8,
  decodeInt8Blob,
  fuseRrf,
  isAllowedOrigin,
  normalizeFilters,
  parseAllowedOrigins,
  parseSimilarityFloor,
  parseSyncPullParams,
  quantizeInt8,
  rankDense,
  resolveEmbeddingModel,
  sanitizeFtsQuery,
  validateIndexRequest,
  validateSearchRequest,
  VIDEO_ID_RE,
} from '../cloudflare-rag/src/lib';

const spec = resolveEmbeddingModel(undefined);
const EXT_ORIGIN = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';

function expectHttpError(fn: () => unknown, status: number, messagePart?: string): void {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).status).toBe(status);
    if (messagePart) expect((err as HttpError).publicMessage).toContain(messagePart);
    return;
  }
  throw new Error('expected HttpError');
}

function chunk(i: number, extra: Record<string, unknown> = {}) {
  return { id: `vid12345:tx:${i}`, kind: 'transcript', startSec: i, endSec: i + 1, text: `chunk ${i}`, ...extra };
}

describe('worker: embedding model pinning (R-5, R-14)', () => {
  it('pins bge-base-en-v1.5 / 768 dims by default', () => {
    expect(spec.id).toBe(DEFAULT_EMBEDDING_MODEL);
    expect(spec.id).toBe('@cf/baai/bge-base-en-v1.5');
    expect(spec.dims).toBe(768);
  });

  it('accepts allow-listed models only', () => {
    expect(resolveEmbeddingModel('@cf/baai/bge-small-en-v1.5').dims).toBe(384);
    expectHttpError(() => resolveEmbeddingModel('@cf/meta/llama-3-8b-instruct'), 500);
  });

  it('prefixes queries with the bge retrieval instruction', () => {
    expect(BGE_QUERY_PREFIX).toBe('Represent this sentence for searching relevant passages: ');
    expect(buildQueryEmbeddingText('what is rrf', spec)).toBe(`${BGE_QUERY_PREFIX}what is rrf`);
  });

  it('assertDims rejects mismatched vectors with the given status', () => {
    expect(() => assertDims(768, spec, 'v')).not.toThrow();
    expectHttpError(() => assertDims(384, spec, 'queryVector'), 400, 'expected 768');
    expectHttpError(() => assertDims(1024, spec, 'embedding', 502), 502);
  });
});

describe('worker: int8 vectors', () => {
  it('quantizes to unit-scale int8', () => {
    const q = quantizeInt8([3, 4]);
    expect(Array.from(q)).toEqual([76, 102]);
  });

  it('decodes D1 number[] blobs, Uint8Array and ArrayBuffer identically', () => {
    const q = quantizeInt8([1, -2, 3, -4]);
    const bytes = new Uint8Array(q.buffer);
    const asArray = Array.from(bytes);
    expect(Array.from(decodeInt8Blob(asArray))).toEqual(Array.from(q));
    expect(Array.from(decodeInt8Blob(bytes))).toEqual(Array.from(q));
    expect(Array.from(decodeInt8Blob(bytes.buffer as ArrayBuffer))).toEqual(Array.from(q));
    expect(decodeInt8Blob(null).length).toBe(0);
  });

  it('decodes base64 vectors and rejects invalid base64', () => {
    const q = quantizeInt8([0.5, -0.5, 0.25]);
    let bin = '';
    for (const b of new Uint8Array(q.buffer)) bin += String.fromCharCode(b);
    expect(Array.from(base64ToInt8(btoa(bin)))).toEqual(Array.from(q));
    expectHttpError(() => base64ToInt8('***not base64***'), 400);
  });

  it('cosineInt8 is 1 for identical vectors and throws on dimension mismatch instead of truncating', () => {
    const a = quantizeInt8([1, 2, 3]);
    expect(cosineInt8(a, a)).toBeCloseTo(1, 5);
    // Before R-5 the shorter vector was silently compared on a prefix and scored ~1.
    expect(() => cosineInt8(a, quantizeInt8([1, 2]))).toThrow(RangeError);
  });

  it('rankDense drops candidates under the similarity floor and with a different dimension (R-11, R-5)', () => {
    const q = quantizeInt8([1, 0, 0]);
    const rows = [
      { id: 'close', video_id: 'v1', vec_int8: Array.from(new Uint8Array(quantizeInt8([0.9, 0.1, 0]).buffer)) },
      { id: 'far', video_id: 'v2', vec_int8: Array.from(new Uint8Array(quantizeInt8([0, 1, 0]).buffer)) },
      { id: 'mid', video_id: 'v3', vec_int8: Array.from(new Uint8Array(quantizeInt8([0.6, 0.6, 0]).buffer)) },
      { id: 'wrongdims', video_id: 'v4', vec_int8: Array.from(new Uint8Array(quantizeInt8([1, 0]).buffer)) },
    ];
    const { ranked, skippedDims } = rankDense(q, rows, { minSimilarity: 0.4, limit: 32 });
    expect(ranked.map((r) => r.id)).toEqual(['close', 'mid']);
    expect(skippedDims).toBe(1);
    expect(ranked[0]!.similarity).toBeGreaterThan(0.9);
    expect(rankDense(q, rows, { minSimilarity: 0.4, limit: 1 }).ranked).toHaveLength(1);
  });

  it('parses the similarity floor env var defensively', () => {
    expect(parseSimilarityFloor(undefined)).toBe(0.4);
    expect(parseSimilarityFloor('')).toBe(0.4);
    expect(parseSimilarityFloor('abc')).toBe(0.4);
    expect(parseSimilarityFloor('0.55')).toBe(0.55);
    expect(parseSimilarityFloor('7')).toBe(1);
  });
});

describe('worker: RRF fusion', () => {
  it('fuses 0.65 dense + 0.35 BM25 with k=60 and ranks overlap first', () => {
    const fused = fuseRrf(
      [
        { id: 'a', videoId: 'v1', similarity: 0.9 },
        { id: 'b', videoId: 'v2', similarity: 0.8 },
      ],
      [
        { id: 'b', videoId: 'v2' },
        { id: 'c', videoId: 'v3' },
      ],
      { topK: 10, maxPerVideo: 3 }
    );
    expect(fused.map((f) => f.id)).toEqual(['b', 'a', 'c']);
    const b = fused[0]!;
    expect(b.score).toBeCloseTo(0.65 / 62 + 0.35 / 61, 10);
    expect(b.vectorRank).toBe(2);
    expect(b.keywordRank).toBe(1);
    expect(b.similarity).toBe(0.8);
    const c = fused[2]!;
    expect(c.vectorRank).toBeNull();
    expect(c.similarity).toBeNull();
  });

  it('applies the per-video cap and topK', () => {
    const dense = Array.from({ length: 10 }, (_, i) => ({ id: `x${i}`, videoId: i < 6 ? 'same' : `v${i}` }));
    const fused = fuseRrf(dense, [], { topK: 5, maxPerVideo: 3 });
    expect(fused).toHaveLength(5);
    expect(fused.filter((f) => f.videoId === 'same')).toHaveLength(3);
  });
});

describe('worker: FTS5 sanitiser (R-13)', () => {
  it('keeps dotted versions, C++ / C#, and non-ASCII letters', () => {
    // Old sanitiser: "GLM 5.4" -> "glm" only; "C++" -> ''; "café" -> "caf".
    expect(sanitizeFtsQuery('GLM 5.4')).toBe('"glm" OR "5.4"');
    expect(sanitizeFtsQuery('C++')).toBe('"c++"');
    expect(sanitizeFtsQuery('C# generics')).toBe('"c#" OR "generics"');
    expect(sanitizeFtsQuery('café Zürich 東京')).toBe('"café" OR "zürich" OR "東京"');
  });

  it('neutralises FTS5 operators and quotes', () => {
    const out = sanitizeFtsQuery('title:foo AND "bar" OR NEAR(baz qux) NOT x* ^start');
    // AND / OR / NOT are stopwords; NEAR survives only as a quoted literal.
    expect(out).toBe('"title" OR "foo" OR "bar" OR "near" OR "baz" OR "qux" OR "start"');
    expect(out).not.toMatch(/[()*^:]/);
    for (const term of out.split(' OR ')) expect(term).toMatch(/^"[^"]+"$/);
  });

  it('drops stopwords, single letters and duplicates; caps the token count', () => {
    expect(sanitizeFtsQuery('What is the best way to do it?')).toBe('"best" OR "way"');
    expect(sanitizeFtsQuery('rust Rust RUST')).toBe('"rust"');
    expect(sanitizeFtsQuery('a b c 7')).toBe('"7"');
    const many = Array.from({ length: 30 }, (_, i) => `word${i}`).join(' ');
    expect(sanitizeFtsQuery(many).split(' OR ')).toHaveLength(12);
  });

  it('returns empty for input with nothing searchable', () => {
    expect(sanitizeFtsQuery('')).toBe('');
    expect(sanitizeFtsQuery('"" ++ -- ** ()')).toBe('');
    expect(sanitizeFtsQuery('the of and')).toBe('');
    expect(sanitizeFtsQuery(42)).toBe('');
  });
});

describe('worker: filters shared by dense and BM25 (R-12)', () => {
  it('normalizes filters and treats "all" as no filter', () => {
    expect(normalizeFilters(undefined)).toEqual({});
    expect(normalizeFilters({ category: 'all', tag: ' Rust ', entityType: '' })).toEqual({ tag: 'Rust' });
    expectHttpError(() => normalizeFilters({ tag: 5 }), 400);
    expectHttpError(() => normalizeFilters('x'), 400);
    expectHttpError(() => normalizeFilters({ category: 'x'.repeat(201) }), 400);
  });

  it('builds hierarchical category, tag and entity SQL with bound params', () => {
    const f = buildFilterSql({ category: 'AI & Tech', tag: 'Rust', entityType: 'Model' }, 'c');
    expect(f.sql).toContain('lower(trim(c.category)) = ?');
    expect(f.sql).toContain('instr(lower(trim(c.category)), ?) = 1');
    expect(f.sql).toContain('json_each');
    expect(f.sql).toContain('c.tags_json');
    expect(f.sql).toContain('c.entity_types_json');
    expect(f.params).toEqual(['ai & tech', 'ai & tech / ', 'rust', 'model']);
    expect(f.sql.startsWith(' AND ')).toBe(true);
  });

  it('maps "uncategorized" to an empty category and no filters to empty SQL', () => {
    expect(buildFilterSql({ category: 'uncategorized' })).toEqual({ sql: " AND trim(c.category) = ''", params: [] });
    expect(buildFilterSql({})).toEqual({ sql: '', params: [] });
  });
});

describe('worker: topK clamp (R-21)', () => {
  it('handles NaN, strings, missing and out-of-range values', () => {
    // Old code: Math.floor('abc') -> NaN, which disabled the result cap.
    expect(clampTopK('abc')).toBe(LIMITS.defaultTopK);
    expect(clampTopK(Number.NaN)).toBe(10);
    expect(clampTopK(undefined)).toBe(10);
    expect(clampTopK(null)).toBe(10);
    expect(clampTopK(Infinity)).toBe(10);
    expect(clampTopK({})).toBe(10);
    expect(clampTopK(0)).toBe(1);
    expect(clampTopK(-5)).toBe(1);
    expect(clampTopK(7.9)).toBe(7);
    expect(clampTopK('12')).toBe(12);
    expect(clampTopK(1000)).toBe(50);
  });
});

describe('worker: payload validation (S-5, R-5)', () => {
  const base = { videoId: 'vid12345', contentHash: 'h1', chunks: [chunk(0)] };

  it('accepts the extension payload shape and fills defaults', () => {
    const v = validateIndexRequest({ ...base, title: 'T', channelName: 'C' }, spec);
    expect(v.chunks[0]).toMatchObject({ id: 'vid12345:tx:0', title: 'T', channelName: 'C', embedText: 'chunk 0', tags: [], category: '' });
  });

  it('rejects missing fields (400)', () => {
    expectHttpError(() => validateIndexRequest(null, spec), 400);
    expectHttpError(() => validateIndexRequest({ ...base, videoId: '' }, spec), 400);
    expectHttpError(() => validateIndexRequest({ ...base, chunks: 'x' }, spec), 400);
    expectHttpError(() => validateIndexRequest({ ...base, chunks: [{ id: 'vid12345:a', kind: 'chapter' }] }, spec), 400, 'text');
    expectHttpError(() => validateIndexRequest({ ...base, chunks: [chunk(1), chunk(1)] }, spec), 400, 'Duplicate');
  });

  it('videoId must match VIDEO_ID_RE (the DELETE /video/:id rule)', () => {
    for (const ok of ['abcd', 'dQw4w9WgXcQ', 'a_b-c', 'x'.repeat(32)]) {
      expect(VIDEO_ID_RE.test(ok)).toBe(true);
      expect(() => validateIndexRequest({ ...base, videoId: ok, chunks: [chunk(0, { id: `${ok}:tx:0` })] }, spec)).not.toThrow();
    }
    for (const bad of ['abc', 'x'.repeat(33), '../x', 'a.b.c.d', 'a/bcd', 'has space', 'vid12345:x', 'quote"id']) {
      expect(VIDEO_ID_RE.test(bad)).toBe(false);
      expectHttpError(() => validateIndexRequest({ ...base, videoId: bad, chunks: [chunk(0, { id: `${bad}:tx:0` })] }, spec), 400, 'videoId must be 4-32');
    }
  });

  it('requires chunk ids in the video namespace (R-15)', () => {
    expectHttpError(() => validateIndexRequest({ ...base, chunks: [chunk(0, { id: 'other:tx:0' })] }, spec), 400, 'must start with');
    expectHttpError(() => validateIndexRequest({ ...base, chunks: [chunk(0, { id: 'vid12345tx0' })] }, spec), 400, 'must start with');
    expect(() => validateIndexRequest({ ...base, chunks: [chunk(0, { id: 'vid12345:ov:0' })] }, spec)).not.toThrow();
  });

  it('rejects a client-chosen embedding model other than the server model', () => {
    expectHttpError(() => validateIndexRequest({ ...base, embeddingModel: '@cf/meta/llama-3-8b-instruct' }, spec), 400);
    expect(() => validateIndexRequest({ ...base, embeddingModel: spec.id }, spec)).not.toThrow();
  });

  it('caps chunk count and per-field sizes (413)', () => {
    const tooMany = Array.from({ length: LIMITS.maxChunksPerVideo + 1 }, (_, i) => chunk(i));
    expectHttpError(() => validateIndexRequest({ ...base, chunks: tooMany }, spec), 413, 'Too many chunks');
    // Over-long text is truncated to the cap instead of rejecting the whole video.
    const long = validateIndexRequest(
      {
        ...base,
        chunks: [
          chunk(0, {
            text: 'x'.repeat(LIMITS.maxChunkTextChars + 1),
            embedText: 'y'.repeat(LIMITS.maxEmbedTextChars + 1),
          }),
        ],
      },
      spec
    );
    expect(long.chunks[0]!.text).toHaveLength(LIMITS.maxChunkTextChars);
    expect(long.chunks[0]!.embedText).toHaveLength(LIMITS.maxEmbedTextChars);
    expectHttpError(
      () => validateIndexRequest({ ...base, chunks: [chunk(0, { tags: Array.from({ length: 101 }, () => 't') })] }, spec),
      413
    );
    // A colon in the videoId would let its chunk ids collide with another video's.
    expectHttpError(() => validateIndexRequest({ ...base, videoId: 'abc:x', chunks: [] }, spec), 400);
  });

  it('validates search payloads: query required, truncated, topK clamped, queryVector dims checked', () => {
    expectHttpError(() => validateSearchRequest({}, spec), 400);
    expectHttpError(() => validateSearchRequest({ query: '   ' }, spec), 400);
    expectHttpError(() => validateSearchRequest({ query: 5 }, spec), 400);
    const v = validateSearchRequest({ query: 'q'.repeat(5000), topK: 'abc' }, spec);
    expect(v.query).toHaveLength(LIMITS.maxQueryChars);
    expect(v.topK).toBe(10);
    expectHttpError(() => validateSearchRequest({ query: 'x', queryVector: [1, 2, 3] }, spec), 400, 'queryVector');
    const okVec = Array.from({ length: 768 }, () => 0.1);
    expect(validateSearchRequest({ query: 'x', queryVector: okVec }, spec).queryVector).toHaveLength(768);
    const badVec = [...okVec];
    badVec[3] = Number.NaN;
    expectHttpError(() => validateSearchRequest({ query: 'x', queryVector: badVec }, spec), 400);
  });
});

describe('worker: CORS origin allow-list (S-4)', () => {
  it('allows Chromium extension origins only by default', () => {
    expect(isAllowedOrigin(EXT_ORIGIN)).toBe(true);
    expect(isAllowedOrigin('https://evil.example')).toBe(false);
    expect(isAllowedOrigin('null')).toBe(false);
    expect(isAllowedOrigin('chrome-extension://short')).toBe(false);
    expect(isAllowedOrigin('chrome-extension://abcdefghijklmnopabcdefghijklmnop.evil.com')).toBe(false);
    expect(isAllowedOrigin(null)).toBe(false);
  });

  it('adds exact ALLOWED_ORIGINS entries and ignores wildcards', () => {
    const env = 'https://dash.example.com, *, null, https://*.example.com,';
    expect([...parseAllowedOrigins(env)]).toEqual(['https://dash.example.com']);
    expect(isAllowedOrigin('https://dash.example.com', env)).toBe(true);
    expect(isAllowedOrigin('https://other.example.com', env)).toBe(false);
  });

  it('never emits a wildcard origin with credentials', () => {
    const h = buildCorsHeaders(EXT_ORIGIN);
    expect(h['Access-Control-Allow-Origin']).toBe(EXT_ORIGIN);
    expect(h['Access-Control-Allow-Credentials']).toBe('true');
    expect(h.Vary).toBe('Origin');
  });

  it('constantTimeEqual compares digests', () => {
    const a = new Uint8Array([1, 2, 3]).buffer;
    expect(constantTimeEqual(a, new Uint8Array([1, 2, 3]).buffer)).toBe(true);
    expect(constantTimeEqual(a, new Uint8Array([1, 2, 4]).buffer)).toBe(false);
    expect(constantTimeEqual(a, new Uint8Array([1, 2]).buffer)).toBe(false);
  });
});

describe('worker: per-chunk embed key (R-10)', () => {
  it('is a stable sha256 hex over model and input, sensitive to both', async () => {
    const a = await computeEmbedKey('@cf/baai/bge-base-en-v1.5', 'hello');
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(await computeEmbedKey('@cf/baai/bge-base-en-v1.5', 'hello')).toBe(a);
    expect(await computeEmbedKey('@cf/baai/bge-small-en-v1.5', 'hello')).not.toBe(a);
    expect(await computeEmbedKey('@cf/baai/bge-base-en-v1.5', 'hello!')).not.toBe(a);
  });
});

describe('worker: /sync/pull params (R-19)', () => {
  it('keeps the legacy unpaged mode when neither limit nor cursor is given', () => {
    expect(parseSyncPullParams(new URLSearchParams(''))).toEqual({ since: 0 });
    expect(parseSyncPullParams(new URLSearchParams('since=123'))).toEqual({ since: 123 });
    expect(parseSyncPullParams(new URLSearchParams('since=abc'))).toEqual({ since: 0 });
  });

  it('clamps limit and decodes the cursor', () => {
    expect(parseSyncPullParams(new URLSearchParams('limit=0')).page).toEqual({ limit: 1, after: null });
    expect(parseSyncPullParams(new URLSearchParams('limit=99999')).page!.limit).toBe(500);
    expect(parseSyncPullParams(new URLSearchParams('limit=abc')).page!.limit).toBe(100);
    const cursor = encodeSyncCursor({ updatedAt: 1700000000000, videoId: 'abc:def' });
    expect(decodeSyncCursor(cursor)).toEqual({ updatedAt: 1700000000000, videoId: 'abc:def' });
    expect(parseSyncPullParams(new URLSearchParams({ cursor })).page).toEqual({
      limit: 100,
      after: { updatedAt: 1700000000000, videoId: 'abc:def' },
    });
  });

  it('rejects a malformed cursor with 400', () => {
    for (const bad of ['nope', ':x', '12:', '-1:x']) {
      expectHttpError(() => parseSyncPullParams(new URLSearchParams({ cursor: bad })), 400, 'cursor');
    }
  });
});
