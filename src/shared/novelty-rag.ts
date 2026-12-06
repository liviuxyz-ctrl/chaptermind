/**
 * "What's New to Me?" through the search index (v0.4 Phase 4, roadmap #25, finding G-12).
 *
 * Pure and deterministic: the service worker splits the current transcript into windows, runs
 * one `/search` per window, and hands the hits back here. Each window is then classified as
 * `known` (a kept Library video already covers it) or `new`, adjacent windows with the same
 * verdict (and, for known ones, the same source video) are merged into spans, and the result is
 * shaped as the `NoveltyReport` the panel already renders, plus additive `knownFrom` / `similarity`.
 *
 * Span boundaries are EXACT cue times: start = first cue's `startSec`, end = last cue's
 * `startSec + durationSec` (no rounding), so "already covered 3:12–4:40" is where speech really is.
 */
import type { RagSearchHit } from './rag-client';
import type { TranscriptCue, VideoMetadata } from './types';
import type { NoveltyItem, NoveltyReport } from './novelty';

/**
 * Tunables. Similarity is the worker's dense cosine (bge embeddings, int8-quantised) returned as
 * `hit.similarity`; the fused RRF `score` is rank-based and not comparable across queries, so it is
 * only used as a tiebreaker.
 *
 * - `knownThreshold` 0.78: the worker's own "related" floor is 0.40 (DEFAULT_MIN_DENSE_SIMILARITY),
 *   which admits topical neighbours. Restating the same point in other words typically lands
 *   around 0.8+ for bge-base on 60 s windows, while merely same-topic passages sit in 0.55-0.75.
 *   0.78 keeps "known" to genuine repeats; a false "known" is worse than a false "new" because
 *   it nudges the viewer to skip.
 * - `margin` 0.05: hysteresis. A window scoring in [threshold - margin, threshold) is `known`
 *   only when a neighbouring window is clearly known (>= threshold) from the same video, so a
 *   repeat that drifts slightly at its edge is not split into known/new/known flicker.
 * - `windowSec` 60 s, grown so the window count never exceeds `maxQueries` (24) — 24 searches at
 *   4 in parallel is ~6 round trips (~2 s at the worker's ~350 ms), well inside the deadline.
 * - `maxQueryChars` 480: about one minute of speech; longer queries dilute the embedding and
 *   inflate BM25 cost.
 */
export const NOVELTY_RAG_DEFAULTS = {
  windowSec: 60,
  maxQueries: 24,
  maxQueryChars: 480,
  minQueryChars: 40,
  knownThreshold: 0.78,
  margin: 0.05,
  topK: 5,
} as const;

export type NoveltyRagOptions = Partial<{ -readonly [K in keyof typeof NOVELTY_RAG_DEFAULTS]: number }>;

export interface NoveltyWindow {
  index: number;
  startSec: number;
  endSec: number;
  text: string;
  /** The search query for this window (capped to maxQueryChars, cut at a word boundary). */
  query: string;
}

export interface KnownFrom {
  videoId: string;
  title: string;
  startSec: number;
}

export interface ClassifiedWindow extends NoveltyWindow {
  verdict: 'new' | 'known';
  /** Best dense similarity to another video (0 when there was no usable hit). */
  similarity: number;
  knownFrom?: KnownFrom;
  /** Text of the matching kept chunk (for the diff quote). */
  knownQuote?: string;
}

export interface NoveltySpan {
  verdict: 'new' | 'known';
  startSec: number;
  endSec: number;
  text: string;
  similarity: number;
  knownFrom?: KnownFrom;
  knownQuote?: string;
  windowCount: number;
}

function opt(o: NoveltyRagOptions | undefined) {
  return { ...NOVELTY_RAG_DEFAULTS, ...(o ?? {}) };
}

function cueEnd(c: TranscriptCue): number {
  return c.startSec + (Number.isFinite(c.durationSec) && c.durationSec > 0 ? c.durationSec : 0);
}

export function capQuery(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  const cut = clean.slice(0, maxChars);
  const lastSpace = cut.lastIndexOf(' ');
  return (lastSpace > maxChars * 0.6 ? cut.slice(0, lastSpace) : cut).trim();
}

/**
 * Split cues into consecutive, non-overlapping windows (a cue belongs to exactly one window).
 * The chunker's `chunkTranscriptWindow` is not reused: it overlaps windows by 15 s and rounds
 * boundaries to whole seconds, which would blur span edges and double-count overlap.
 */
export function buildNoveltyWindows(cues: TranscriptCue[], options?: NoveltyRagOptions): NoveltyWindow[] {
  const o = opt(options);
  const sorted = cues
    .filter((c) => Number.isFinite(c.startSec) && c.text.replace(/\s+/g, ' ').trim())
    .sort((a, b) => a.startSec - b.startSec);
  if (sorted.length === 0) return [];
  const first = sorted[0]!.startSec;
  const last = Math.max(...sorted.map(cueEnd));
  const span = Math.max(0, last - first);
  const maxQueries = Math.max(1, Math.floor(o.maxQueries));
  const windowSec = Math.max(o.windowSec, span / maxQueries);

  const groups: TranscriptCue[][] = [];
  let current: TranscriptCue[] = [];
  let windowStart = first;
  for (const cue of sorted) {
    if (current.length > 0 && cue.startSec >= windowStart + windowSec && groups.length < maxQueries - 1) {
      groups.push(current);
      current = [];
      windowStart = cue.startSec;
    }
    current.push(cue);
  }
  if (current.length > 0) groups.push(current);

  return groups.map((g, index) => {
    const text = g.map((c) => c.text.replace(/\s+/g, ' ').trim()).join(' ');
    return {
      index,
      startSec: g[0]!.startSec,
      endSec: Math.max(...g.map(cueEnd), g[0]!.startSec),
      text,
      query: capQuery(text, o.maxQueryChars),
    };
  });
}

/** Windows worth searching (very short ones carry too little signal and stay `new`). */
export function searchableWindows(windows: NoveltyWindow[], options?: NoveltyRagOptions): NoveltyWindow[] {
  const o = opt(options);
  return windows.filter((w) => w.query.length >= o.minQueryChars);
}

const KIND_RANK: Record<string, number> = { transcript: 0, chapter: 1, overview: 2 };

function hitSimilarity(hit: RagSearchHit): number {
  const s = hit.similarity;
  return typeof s === 'number' && Number.isFinite(s) ? s : 0;
}

/**
 * True when the searches returned hits but none of them carries a numeric `similarity` (a Worker
 * older than the dense-similarity field). Without it every window would look "new", so the caller
 * must treat the search-index check as failed and run the local check instead.
 */
export function hitsLackSimilarity(hitLists: ReadonlyArray<RagSearchHit[] | undefined>): boolean {
  let anyHit = false;
  for (const list of hitLists) {
    for (const hit of list ?? []) {
      anyHit = true;
      if (typeof hit.similarity === 'number' && Number.isFinite(hit.similarity)) return false;
    }
  }
  return anyHit;
}

/** Best hit from another video: highest similarity, then exact-timestamp kinds first, then score, then id. */
export function bestForeignHit(hits: RagSearchHit[] | undefined, currentVideoId: string): RagSearchHit | null {
  let best: RagSearchHit | null = null;
  for (const h of hits ?? []) {
    if (!h?.chunk || h.chunk.videoId === currentVideoId) continue;
    if (!best) {
      best = h;
      continue;
    }
    const d = hitSimilarity(h) - hitSimilarity(best);
    if (d !== 0) {
      if (d > 0) best = h;
      continue;
    }
    const kr = (KIND_RANK[h.chunk.kind] ?? 3) - (KIND_RANK[best.chunk.kind] ?? 3);
    if (kr !== 0) {
      if (kr < 0) best = h;
      continue;
    }
    if (h.score !== best.score) {
      if (h.score > best.score) best = h;
      continue;
    }
    if (h.chunk.id < best.chunk.id) best = h;
  }
  return best;
}

/**
 * Classify each window from its hits (`hitsByWindow[i]` belongs to `windows[i]`; missing = no hits).
 * Hits from `currentVideoId` are ignored (the video may already be in the index).
 */
export function classifyNoveltyWindows(
  windows: NoveltyWindow[],
  hitsByWindow: ReadonlyArray<RagSearchHit[] | undefined>,
  currentVideoId: string,
  options?: NoveltyRagOptions
): ClassifiedWindow[] {
  const o = opt(options);
  const best = windows.map((_, i) => bestForeignHit(hitsByWindow[i], currentVideoId));
  const sims = best.map((h) => (h ? hitSimilarity(h) : 0));
  const strong = sims.map((s) => s >= o.knownThreshold);

  return windows.map((w, i) => {
    const hit = best[i];
    const sim = sims[i]!;
    let known = strong[i]!;
    if (!known && hit && sim >= o.knownThreshold - o.margin) {
      const sameVideoStrongNeighbour = [i - 1, i + 1].some(
        (j) => j >= 0 && j < windows.length && strong[j] && best[j]?.chunk.videoId === hit.chunk.videoId
      );
      known = sameVideoStrongNeighbour;
    }
    const base: ClassifiedWindow = { ...w, verdict: known ? 'known' : 'new', similarity: round4(sim) };
    if (known && hit) {
      base.knownFrom = { videoId: hit.chunk.videoId, title: hit.chunk.title, startSec: hit.chunk.startSec };
      base.knownQuote = hit.chunk.text;
    }
    return base;
  });
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

/**
 * Merge adjacent windows with the same verdict (known windows also need the same source video).
 * A merged known span keeps the earliest source timestamp and the highest similarity.
 */
export function mergeNoveltySpans(classified: ClassifiedWindow[]): NoveltySpan[] {
  const spans: NoveltySpan[] = [];
  for (const w of [...classified].sort((a, b) => a.startSec - b.startSec)) {
    const prev = spans[spans.length - 1];
    const sameGroup =
      prev &&
      prev.verdict === w.verdict &&
      (w.verdict === 'new' || prev.knownFrom?.videoId === w.knownFrom?.videoId);
    if (prev && sameGroup) {
      prev.endSec = Math.max(prev.endSec, w.endSec);
      prev.text = `${prev.text} ${w.text}`;
      prev.windowCount += 1;
      if (w.similarity > prev.similarity) {
        prev.similarity = w.similarity;
        if (w.knownQuote) prev.knownQuote = w.knownQuote;
      }
      if (w.knownFrom && prev.knownFrom && w.knownFrom.startSec < prev.knownFrom.startSec) {
        prev.knownFrom = { ...prev.knownFrom, startSec: w.knownFrom.startSec };
      }
      continue;
    }
    spans.push({
      verdict: w.verdict,
      startSec: w.startSec,
      endSec: w.endSec,
      text: w.text,
      similarity: w.similarity,
      knownFrom: w.knownFrom ? { ...w.knownFrom } : undefined,
      knownQuote: w.knownQuote,
      windowCount: 1,
    });
  }
  return spans;
}

function mmss(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = String(s % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${r}` : `${m}:${r}`;
}

function shortTitle(text: string, max = 60): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length <= max ? t : `${t.slice(0, max - 1).trimEnd()}…`;
}

/**
 * Build the panel's NoveltyReport from merged spans. `noveltyScore` is the share of transcript
 * time that is new (by span duration). Known spans become `already_covered` items with
 * `kbVideoId` / `kbTitle` / `kbTimestampSec` (exact kept timestamp) and the additive `knownFrom`.
 */
export function buildRagNoveltyReport(input: {
  meta: Pick<VideoMetadata, 'videoId' | 'title' | 'durationSec'>;
  spans: NoveltySpan[];
  comparedCount: number;
}): NoveltyReport {
  const { meta, spans } = input;
  const total = spans.reduce((acc, s) => acc + Math.max(0, s.endSec - s.startSec), 0);
  const knownDur = spans
    .filter((s) => s.verdict === 'known')
    .reduce((acc, s) => acc + Math.max(0, s.endSec - s.startSec), 0);
  const noveltyScore = total > 0 ? Math.max(0, Math.min(100, Math.round(((total - knownDur) / total) * 100))) : 100;

  const matched = new Map<string, string>();
  const items: NoveltyItem[] = spans.map((s, idx) => {
    const quote = shortTitle(s.text, 220);
    if (s.verdict === 'known' && s.knownFrom) {
      if (!matched.has(s.knownFrom.videoId)) matched.set(s.knownFrom.videoId, s.knownFrom.title);
      return {
        id: `nov-rag-${idx}-${Math.floor(s.startSec)}`,
        kind: 'already_covered',
        title: shortTitle(s.text),
        timestampSec: s.startSec,
        endSec: s.endSec,
        thisQuote: quote,
        kbVideoId: s.knownFrom.videoId,
        kbTitle: s.knownFrom.title,
        kbTimestampSec: s.knownFrom.startSec,
        kbQuote: s.knownQuote ? shortTitle(s.knownQuote, 220) : undefined,
        verdict: `Already in "${shortTitle(s.knownFrom.title, 32)}" @ ${mmss(s.knownFrom.startSec)}`,
        similarity: s.similarity,
        knownFrom: { ...s.knownFrom },
      };
    }
    const isBench = /benchmark|eval/i.test(s.text);
    const isDemo = /demo|live|let me show/i.test(s.text);
    return {
      id: `nov-rag-${idx}-${Math.floor(s.startSec)}`,
      kind: isBench ? 'new_benchmark' : isDemo ? 'new_demo' : 'new_insight',
      title: shortTitle(s.text),
      timestampSec: s.startSec,
      endSec: s.endSec,
      thisQuote: quote,
      verdict: 'Not in your Library',
      similarity: s.similarity,
    };
  });

  return {
    videoId: meta.videoId,
    noveltyScore,
    comparedCount: input.comparedCount,
    matchedVideos: [...matched].map(([videoId, title]) => ({ videoId, title })),
    items,
    method: 'search-index',
  };
}

/** Error thrown by runBoundedSearches when the overall deadline passes. */
export class NoveltyDeadlineError extends Error {
  constructor(ms: number) {
    super(`Search-index novelty check exceeded ${ms} ms`);
    this.name = 'NoveltyDeadlineError';
  }
}

/**
 * Run `search` for every query with at most `concurrency` in flight. Rejects on the first error
 * or when `deadlineMs` passes (in-flight calls are abandoned; no new ones start).
 */
export function runBoundedSearches<T>(
  queries: string[],
  search: (query: string) => Promise<T>,
  opts: { concurrency: number; deadlineMs: number }
): Promise<T[]> {
  const results = new Array<T>(queries.length);
  if (queries.length === 0) return Promise.resolve(results);
  return new Promise<T[]>((resolve, reject) => {
    let next = 0;
    let done = 0;
    let settled = false;
    const timer = setTimeout(() => finish(new NoveltyDeadlineError(opts.deadlineMs)), opts.deadlineMs);
    function finish(err?: unknown) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(results);
    }
    function launch() {
      if (settled || next >= queries.length) return;
      const i = next++;
      Promise.resolve()
        .then(() => search(queries[i]!))
        .then(
          (r) => {
            results[i] = r;
            done += 1;
            if (done === queries.length) finish();
            else launch();
          },
          (e) => finish(e ?? new Error('search failed'))
        );
    }
    for (let k = 0; k < Math.max(1, Math.floor(opts.concurrency)); k++) launch();
  });
}
