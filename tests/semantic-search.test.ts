import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  prepareSemanticSearch, pruneSemanticCache, semanticWindows, SEMANTIC_ENDPOINT, SEMANTIC_MODEL,
  SEMANTIC_MAX_RESPONSE_BYTES, type SemanticSelection,
} from '../src/shared/semantic-search';
import { embedApproved } from '../src/shared/semantic-transport';

// Shared numeric fixture from Android SemanticSearchChecks. This checks arithmetic, not live retrieval quality.
const scope = { origin: 'https://search.example.test', owner: 'user_fixture', current: () => true };
const A = 'A1234567890', B = 'B1234567890';
const cue = (startSec: number, text: string) => ({ startSec, durationSec: 1, text });
function entry(videoId = A, count = 2) {
  return { videoId, durationSec: 90 * count + 20,
    cleanedTranscript: Array.from({ length: count }, (_, i) => cue(90 * i + .25, 'cue' + i)) };
}
const all = (video = A, count = 2): SemanticSelection => ({ video, revision: 6, entry: entry(video, count), all: true });
const prepare = (selected: SemanticSelection[] = [all()]) =>
  prepareSemanticSearch({ ...scope, selected, question: 'query' });
const axis = (x: number, y: number) => [x, y, ...Array(510).fill(0)];
function matrix(...values: number[][]) {
  return { object: 'list', model: SEMANTIC_MODEL, usage: { prompt_tokens: values.length, total_tokens: values.length },
    data: values.map((embedding, index) => ({ object: 'embedding', index, embedding })).reverse() };
}
function response(data: string | ReadableStream | Uint8Array, init: ResponseInit = {}, url = SEMANTIC_ENDPOINT) {
  const reply = new Response(data as BodyInit, { headers: { 'content-type': 'application/json; charset=utf-8' }, ...init });
  return Object.defineProperty(reply, 'url', { value: url });
}
async function approved() {
  const plan = await prepare([all(A, 1)]);
  return plan.approve(true, plan.preview.estimatedMicroUsd);
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('Android-compatible saved-caption search', () => {
  it('uses the 75 second and 1400 character boundaries, overlap and original cue positions', () => {
    const saved = { ...entry(), cleanedTranscript: [cue(.25, '  alpha\t beta\n'), cue(59, 'gamma'), cue(60.25, 'delta'),
      cue(74, 'end'), cue(75.125, 'next')], phoneAnalysis: { lines: [{ ...cue(3.5, 'phone'), translation: 'ignored' }] } };
    expect(semanticWindows(saved).map(s => [s.text, s.startSec, s.lastSec, s.seconds])).toEqual([
      ['alpha beta gamma delta end', .25, 74, 0], ['delta end next', 60.25, 75.125, 60],
    ]);
    expect(semanticWindows({ ...saved, cleanedTranscript: [] })[0]?.text).toBe('phone');
    expect(semanticWindows({ ...saved, cleanedTranscript: [cue(0, 'a'.repeat(1398)), cue(1, 'b'), cue(2, 'c')] }))
      .toHaveLength(2);
    for (const bad of [false, [cue(0, 'text\u202e')], [cue(2, 'a'), cue(1, 'b')], [cue(200, 'end')]])
      expect(() => semanticWindows({ ...saved, cleanedTranscript: bad })).toThrow();
  });

  it('matches Android scope, source hash, signed vectors, score order, and cached-only query cost', async () => {
    const plan = await prepare([all(B), all(A)]);
    const run = plan.approve(true, plan.preview.estimatedMicroUsd);
    const batch = run.next()!;
    expect(batch.body().input).toEqual(['cue0', 'cue1', 'cue0', 'cue1', 'query']);
    run.accept(batch, matrix(axis(-1, 0), axis(.5, .5), axis(1, 0), axis(0, 1), axis(1, 0)));
    const { cache, hits, inputTokens } = run.finish();
    expect(inputTokens).toBe(5);
    expect(hits.map(h => [h.segment.video, h.segment.startSec, h.similarity])).toEqual([[B, .25, 1], [A, 90.25, .707107]]);
    expect(cache.scope).toBe('e3575d9cdea6883c2d8bde3f574827e25d440821238c71525e2691f0b3fd0e49');
    expect(cache.rows[0]?.source).toBe('7fd674da650ac45a027e877d9b7b3a78729c70ef3ab0b6474993dd7cd38e3add');
    expect(cache.rows[0]?.segments[0]?.[1]).toBe('gQ' + 'A'.repeat(681));
    expect(JSON.stringify(cache)).not.toMatch(/query|cue0|user_fixture/);
    const warm = await prepareSemanticSearch({ ...scope, cache, selected: [all()], question: 'new' });
    expect(warm.preview).toMatchObject({ requests: 1, maxInputBytes: 3, estimatedMicroUsd: 1, uncached: 0 });
    expect(warm.approve(true, 1).next()!.body().input).toEqual(['new']);
    await expect(prepareSemanticSearch({ ...scope, cache, owner: 'user_else', selected: [all()], question: 'new' }))
      .rejects.toThrow();
    await expect(pruneSemanticCache({ ...scope, cache, origin: 'https://other.example.test', allRows: [] })).rejects.toThrow();
    expect((await pruneSemanticCache({ ...scope, cache, allRows: [{ video: A, revision: 7 },
      { video: B, revision: 6, trashedAt: 1 }] })).rows).toEqual([]);
  });

  it('freezes the selection before review and never revives a declined or stale run', async () => {
    const saved = entry(A, 3);
    const selected = [{ video: A, revision: 6, entry: saved, segments: [2, 0] }];
    const p = await prepareSemanticSearch({ ...scope, selected, question: '  Q\t' + 'é'.repeat(21) });
    expect(p.preview).toMatchObject({ partial: true, total: 3, maxInputBytes: 52, estimatedMicroUsd: 2 });
    saved.cleanedTranscript[0]!.text = 'edit';
    selected[0]!.segments[0] = 1;
    const run = p.approve(true, 2);
    const b = run.next()!;
    expect(b.body().input).toEqual(['cue0', 'cue2', 'Q ' + 'é'.repeat(21)]);
    expect(() => b.body()).toThrow();
    expect(run.current()).toBe(false);
    for (const confirmed of [false, true]) {
      const q = await prepare();
      expect(() => q.approve(confirmed, confirmed ? 0 : 1)).toThrow();
      expect(() => q.approve(true, 1)).toThrow();
    }
    await expect(prepare([all(A, 128)])).rejects.toThrow();
    await expect(prepare([all(A), all(A)])).rejects.toThrow();
    expect((await prepare([all(A, 127)])).preview.requests).toBe(4);
  });
});

describe('single direct OpenAI embedding request', () => {
  const body = JSON.stringify(matrix(axis(1, 0), axis(0, 1)));
  it('handles a full 31-passage review with one 32-vector response above the chat parser limit', async () => {
    const plan = await prepare([all(A, 31)]);
    expect(plan.preview.requests).toBe(1);
    const large = JSON.stringify(matrix(...Array.from({ length: 32 }, () => axis(1, 0))))
      .replaceAll(',0,0,0,', ',0.0000000000000000000,0.0000000000000000000,0.0000000000000000000,');
    expect(large.length).toBeGreaterThan(256_000);
    const fetch = vi.fn(async () => response(large));
    vi.stubGlobal('fetch', fetch);
    const result = await embedApproved(plan.approve(true, plan.preview.estimatedMicroUsd),
      'fixture', new AbortController().signal, () => {});
    expect(result.inputTokens).toBe(32);
    expect(result.hits).toHaveLength(10);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('accepts a complete 1 MiB reply, with no keyword fallback on orthogonal vectors', async () => {
    const fetch = vi.fn(async () => response(body.padEnd(SEMANTIC_MAX_RESPONSE_BYTES)));
    vi.stubGlobal('fetch', fetch);
    const r = await embedApproved(await approved(), 'fixture', new AbortController().signal, () => {});
    expect(r.hits).toEqual([]);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([
    ['redirect', () => response('', { status: 307 })],
    ['rate limit', () => response('sensitive', { status: 429 })],
    ['other endpoint', () => response(body, {}, 'https://other.invalid')],
    ['HTML', () => response(body, { headers: { 'content-type': 'text/html' } })],
    ['size declaration', () => response(body, { headers: { 'content-type': 'application/json', 'content-length': '1048577' } })],
    ['actual size', () => response(' '.repeat(1048577))],
    ['truncated request', () => response(body, { headers: { 'content-type': 'application/json', 'content-length': '99999' } })],
    ['malformed UTF-8', () => response(new Uint8Array([0xff]))],
    ['duplicate response field', () => response('{"object"' + ' '.repeat(300) + ':"other",' + body.slice(1))],
    ['excessive nesting', () => response('{"extra":' + '['.repeat(10) + '0' + ']'.repeat(10) + ',' + body.slice(1))],
    ['wire error', () => { throw Error('sensitive'); }],
    ['wrong model', () => response(body.replace(SEMANTIC_MODEL, 'other'))],
    ['zero norm', () => response(JSON.stringify(matrix(axis(0, 0), axis(1, 0))))],
    ['missing vector', () => response(JSON.stringify(matrix(axis(1, 0))))],
    ['wrong dimensions', () => response(JSON.stringify(matrix([1], axis(1, 0))))],
    ['duplicate index', () => response(body.replace('"index":1', '"index":0'))],
    ['missing usage', () => response(body.replace('"usage"', '"unexpected"'))],
  ] as const)('rejects %s without provider content or retries', async (_label, factory) => {
    const fetch = vi.fn(async () => factory());
    vi.stubGlobal('fetch', fetch);
    const run = await approved();
    await expect(embedApproved(run, 'fixture', new AbortController().signal, () => {}))
      .rejects.toThrow(/^(?!.*(?:fixture|sensitive|query)).+$/);
    expect(run.current()).toBe(false);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('cancels a stalled body immediately when the panel closes', async () => {
    const run = await approved();
    const ctrl = new AbortController();
    const cancelled = vi.fn();
    const stream = new ReadableStream({ cancel: cancelled });
    vi.stubGlobal('fetch', vi.fn(async () => response(stream)));
    const pending = embedApproved(run, 'fixture', ctrl.signal, () => {});
    await vi.waitFor(() => expect(stream.locked).toBe(true));
    ctrl.abort();
    await expect(pending).rejects.toThrow(/stopped/);
    expect(cancelled).toHaveBeenCalledOnce();
    expect(run.current()).toBe(false);
  });

  it('expires the request and disables replay', async () => {
    const run = await approved();
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn((_url, init) => new Promise((_res, reject) =>
      init.signal.addEventListener('abort', () => reject(Error('sensitive'))))));
    const pending = embedApproved(run, 'fixture', new AbortController().signal, () => {});
    const error = expect(pending).rejects.toThrow(/timed out/);
    await vi.advanceTimersByTimeAsync(90_000);
    await error;
    expect(run.current()).toBe(false);
  });
});
