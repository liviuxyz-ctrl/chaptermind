import {
  active, BAD_CACHE, BAD_RESPONSE, BAD_SCOPE, checkCapacity, digest, DIMENSIONS, ensure, integer,
  MAX_CUES, MODEL, readResponse, readRows, record, revision, similarity, semanticScope,
  videoId, writeRows, type Rows, type SemanticCache,
} from './semantic-vectors';

export type { SemanticCache } from './semantic-vectors';
export { MODEL as SEMANTIC_MODEL, DIMENSIONS as SEMANTIC_DIMENSIONS };
export const SEMANTIC_ENDPOINT = 'https://api.openai.com/v1/embeddings';
export const SEMANTIC_MAX_RESPONSE_BYTES = 1024 * 1024;
const BATCH = 32;
const MAX_SEGMENTS = 127;
const SELECT = 'Choose specific passages or all saved captions for each video.';
const LIMIT = 'Choose fewer videos or passages for this search.';
const TEXT = 'Choose videos with original, timed captions and a short question.';
const STALE = 'This review has expired. Check your selection and start again.';
const byteCount = (text: string) => new TextEncoder().encode(text).length;

interface Scope {
  origin: string;
  owner: string;
  cache?: unknown;
  /** Check verified owner, generation, consent, expiry, provider, revisions and foreground. */
  current: () => boolean;
}

export type SemanticSelection = { video: string; revision: number; entry: unknown } &
  ({ segments: readonly number[]; all?: never } | { all: true; segments?: never });

export interface SemanticSegment {
  readonly video: string;
  readonly revision: number;
  readonly index: number;
  readonly seconds: number;
  readonly startSec: number;
  readonly lastSec: number;
  readonly text: string;
  readonly cached: boolean;
}

export interface SemanticBatch {
  /** One-use JSON. Must be sent only to direct OpenAI after a final authorization check. */
  body(): { model: typeof MODEL; dimensions: typeof DIMENSIONS; encoding_format: 'float'; input: string[] };
}

export interface SemanticResult {
  readonly hits: readonly Readonly<{ segment: SemanticSegment; similarity: number }>[];
  readonly cache: SemanticCache;
  readonly inputTokens: number;
  current(): boolean;
}

function lifetime(verify: Scope['current']) {
  let canceled = false;
  function current() {
    if (!canceled) {
      try {
        if (typeof verify === 'function' && verify() === true) return !canceled;
      } catch { /* Missing or throwing guard is terminal. */ }
      canceled = true;
    }
    return false;
  }
  const cancel = () => { canceled = true; };
  const check = () => ensure(current(), STALE);
  check();
  return { check, cancel, current };
}

function clean(raw: unknown, limit: number): string {
  ensure(typeof raw === 'string' && raw.length <= 8192, TEXT);
  const text = raw.replace(/\s+/g, ' ').trim();
  ensure(text.length && text.length <= limit &&
    !/[\x00-\x08\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(text), TEXT);
  return text;
}

function time(raw: unknown): number {
  ensure(typeof raw === 'number' && raw >= 0 && raw <= 604800, TEXT);
  return raw || 0;
}

function bits(n: number) {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, n, false);
  return view.getBigUint64(0, false).toString(16);
}

function track(raw: unknown, check: () => void) {
  const entry = record(raw, BAD_SCOPE);
  ensure(active(entry) && !Object.hasOwn(entry, 'owner'), BAD_SCOPE);
  const video = videoId(entry.videoId);
  const duration = time(entry.durationSec);
  let lines = entry.cleanedTranscript;
  ensure(lines == null || Array.isArray(lines), TEXT);
  const phone = !lines?.length;
  if (phone) lines = record(entry.phoneAnalysis, TEXT).lines;
  ensure(Array.isArray(lines) && lines.length > 0 && lines.length <= MAX_CUES, TEXT);
  let source = (phone ? 'phone:' : 'original:') + bits(duration);
  let previous = 0;
  const cues: { start: number; groupingEnd: number; text: string }[] = [];
  for (const rawCue of lines) {
    if ((cues.length & 255) === 0) check();
    const cue = record(rawCue, TEXT);
    const start = time(cue.startSec);
    ensure(start >= previous && start < duration, TEXT);
    previous = start;
    const length = time(cue.durationSec ?? 0);
    const text = clean(cue.text, 1400);
    source += '\n' + bits(start) + ':' + bits(length) + ':' + text;
    ensure(source.length <= 1024 * 1024, LIMIT);
    cues.push({ start, groupingEnd: Math.ceil(start + (length || 2)), text });
  }

  // Browser chunker v1, transcript-only branch. No headers, chapter metadata, notes or OCR.
  const windows: SemanticSegment[] = [];
  for (let i = 0; i < cues.length;) {
    const startSec = cues[i]!.start;
    const seconds = Math.floor(startSec);
    let end = seconds, j = i, text = '';
    while (j < cues.length) {
      const cue = cues[j]!;
      if (j > i && (cue.groupingEnd - seconds > 75 || text.length + 1 + cue.text.length > 1400)) break;
      text += (j > i ? ' ' : '') + cue.text;
      end = Math.max(end, cue.groupingEnd);
      j++;
    }
    windows.push(Object.freeze({ video, revision: 0, index: windows.length, seconds, startSec,
      lastSec: cues[j - 1]!.start, text, cached: false }));
    if (j === cues.length) break;
    const next = Math.max(seconds + 10, end - 15);
    while (j > i + 1 && cues[j - 1]!.start >= next) j--;
    i = j;
  }
  return { video, source, windows };
}

/** For the passage picker. Revision zero cannot authorize a request. */
export function semanticWindows(entry: unknown): readonly SemanticSegment[] {
  return Object.freeze(track(entry, () => {}).windows);
}

/** Complete current Library index only. Never pass a filtered page. */
export async function pruneSemanticCache(args: Scope & { allRows: readonly unknown[] }): Promise<SemanticCache> {
  const guard = lifetime(args.current);
  const scope = await semanticScope(args.origin, args.owner);
  guard.check();
  const rows = readRows(scope, args.cache);
  ensure(Array.isArray(args.allRows) && args.allRows.length <= 20_000, BAD_SCOPE);
  const seen = new Set<string>();
  for (const raw of args.allRows) {
    const item = record(raw, BAD_SCOPE);
    const video = videoId(item.video);
    const rev = revision(item.revision);
    ensure(!seen.has(video) && !Object.hasOwn(item, 'owner'), BAD_SCOPE);
    seen.add(video);
    const row = rows.get(video);
    if (row && (row.revision !== rev || !active(item))) rows.delete(video);
  }
  for (const id of rows.keys()) if (!seen.has(id)) rows.delete(id);
  const result = writeRows(scope, rows);
  guard.check();
  return result;
}

export async function prepareSemanticSearch(args: Scope & {
  selected: readonly SemanticSelection[];
  question: string;
}) {
  const guard = lifetime(args.current);
  const question = clean(args.question, 500);
  const { selected, origin, owner, cache } = args;
  ensure(Array.isArray(selected) && selected.length && selected.length <= 12, SELECT);
  const seen = new Set<string>();
  let total = 0, count = 0;
  // Copy every reviewed value before awaiting digests. No mutable saved rows in the plan.
  const picks = selected.map(raw => {
    guard.check();
    const item = record(raw, SELECT);
    ensure(Object.keys(item).length === 4 && Object.hasOwn(item, 'all') !== Object.hasOwn(item, 'segments'), SELECT);
    const video = videoId(item.video);
    const rev = revision(item.revision);
    ensure(!seen.has(video), SELECT);
    seen.add(video);
    const { video: id, windows, source } = track(item.entry, guard.check);
    ensure(id === video, BAD_SCOPE);
    total += windows.length;
    const parts = item.all === true ? windows.map(s => s.index) : item.segments;
    ensure(Array.isArray(parts) && parts.length, SELECT);
    count += parts.length;
    ensure(count <= MAX_SEGMENTS, LIMIT);
    const indexes = new Set<number>();
    for (const part of parts) {
      const index = integer(part, 0, windows.length - 1, SELECT);
      ensure(!indexes.has(index), SELECT);
      indexes.add(index);
    }
    return { video, rev, source, size: windows.length, chosen: [...indexes].map(i => windows[i]!) };
  });
  const scope = await semanticScope(origin, owner);
  guard.check();
  const rows = readRows(scope, cache);
  const picked: SemanticSegment[] = [];
  for (const { video, rev, source, size, chosen } of picks) {
    const hash = await digest(source);
    guard.check();
    let row = rows.get(video);
    if (!row || row.revision !== rev || row.source !== hash) {
      row = { video, revision: rev, source: hash, segments: new Map() };
      rows.set(video, row);
    }
    for (const i of row.segments.keys()) ensure(i < size, BAD_CACHE);
    for (const s of chosen)
      picked.push(Object.freeze({ ...s, revision: rev, cached: row.segments.has(s.index) }));
  }
  picked.sort((a, b) => a.video === b.video ? a.index - b.index : a.video < b.video ? -1 : 1);
  const segments = Object.freeze(picked);
  const misses = segments.filter(s => !s.cached);
  checkCapacity(rows, misses.length);
  const reviewed = segments.reduce((n, s) => n + byteCount(s.text), byteCount(question));
  ensure(reviewed <= 192 * 1024, LIMIT);
  const maxInputBytes = misses.reduce((n, s) => n + byteCount(s.text), byteCount(question));
  const partial = total > segments.length;
  const notice = (partial ? 'Only ' + segments.length + ' of ' + total + ' saved passages selected. ' : '')
    + 'Search covers saved captions only. Missing speech is not indexed.';
  const preview = Object.freeze({ question, notice, segments, total, partial, uncached: misses.length,
    requests: Math.ceil((misses.length + 1) / BATCH), maxInputBytes,
    estimatedMicroUsd: Math.ceil(maxInputBytes / 50) });
  guard.check();
  let used = false;
  function approve(confirmed: boolean, approvedMicroUsd: number) {
    guard.check();
    ensure(!used, STALE);
    used = true;
    if (confirmed !== true || !Number.isSafeInteger(approvedMicroUsd) || approvedMicroUsd < preview.estimatedMicroUsd) {
      guard.cancel();
      throw new Error('Review the OpenAI input and estimated cost before sending.');
    }
    return run(guard, scope, rows, segments, misses, question);
  }
  return Object.freeze({ preview, approve, current: guard.current, cancel: guard.cancel });
}

function run(guard: ReturnType<typeof lifetime>, scope: string, rows: Rows,
  selected: readonly SemanticSegment[], misses: readonly SemanticSegment[], question: string) {
  const inputs = [...misses.map(s => s.text), question];
  let pending: SemanticBatch | undefined;
  let sent = false, finished = false, offset = 0, tokens = 0;
  let query: Int8Array | undefined;

  function check(valid: boolean) {
    if (!valid || finished) guard.cancel();
    guard.check();
  }

  function next(): SemanticBatch | null {
    check(!pending);
    if (offset === inputs.length) return null;
    sent = false;
    const batch: SemanticBatch = Object.freeze({
      body(): ReturnType<SemanticBatch['body']> {
        check(batch === pending && !sent);
        sent = true;
        return { model: MODEL, dimensions: DIMENSIONS, encoding_format: 'float',
          input: inputs.slice(offset, offset + BATCH) };
      },
    });
    pending = batch;
    return batch;
  }

  function accept(batch: SemanticBatch, response: unknown) {
    check(!!batch && batch === pending && sent);
    const slice = inputs.slice(offset, offset + BATCH);
    let parsed;
    try {
      parsed = readResponse(response, slice.length, slice.reduce((n, s) => n + byteCount(s), 0));
    } catch {
      guard.cancel();
      throw new Error(BAD_RESPONSE);
    }
    guard.check();
    for (const vector of parsed.vectors) {
      const part = misses[offset++];
      if (part) rows.get(part.video)!.segments.set(part.index, vector);
      else query = vector;
    }
    tokens += parsed.tokens;
    pending = undefined;
    guard.check();
  }

  function finish(): SemanticResult {
    check(!pending && !!query && offset === inputs.length);
    finished = true;
    const hits = selected.map(segment => Object.freeze({
      segment, similarity: similarity(query!, rows.get(segment.video)!.segments.get(segment.index)!),
    })).filter(h => h.similarity > 0);
    query = undefined;
    hits.sort((a, b) => b.similarity - a.similarity ||
      (a.segment.video === b.segment.video ? 0 : a.segment.video < b.segment.video ? -1 : 1) ||
      a.segment.startSec - b.segment.startSec || a.segment.index - b.segment.index);
    const result = Object.freeze({ hits: Object.freeze(hits.slice(0, 10)), cache: writeRows(scope, rows),
      inputTokens: tokens, current: guard.current });
    guard.check();
    return result;
  }

  return Object.freeze({ next, accept, finish, current: guard.current, cancel: guard.cancel });
}

export type SemanticPlan = Awaited<ReturnType<typeof prepareSemanticSearch>>;
export type SemanticRun = ReturnType<SemanticPlan['approve']>;
