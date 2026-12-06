import type { Chapter, KnowledgeEntry, TranscriptCue, VideoMetadata } from './types';
import { formatTimestamp, parseTimestamp } from './chapters';

export type NoveltyKind =
  | 'new_demo'
  | 'new_benchmark'
  | 'contradiction'
  | 'already_covered'
  | 'new_insight';

export interface NoveltyItem {
  id: string;
  kind: NoveltyKind;
  title: string;
  timestampSec: number;
  endSec: number;
  thisQuote: string;
  kbVideoId?: string;
  kbTitle?: string;
  kbTimestampSec?: number;
  kbQuote?: string;
  verdict: string;
  /** Search-index check only: best dense similarity to another kept video (0..1). */
  similarity?: number;
  /** Search-index check only: the kept chunk that already covers this span (exact kept timestamp). */
  knownFrom?: { videoId: string; title: string; startSec: number };
}

export type NoveltyMethod = 'search-index' | 'local';

export interface NoveltyReport {
  videoId: string;
  noveltyScore: number;
  comparedCount: number;
  matchedVideos: Array<{ videoId: string; title: string }>;
  items: NoveltyItem[];
  /** Which check produced the report (absent on reports from older builds = local). */
  method?: NoveltyMethod;
  /** Why the search-index check was not used, when method is 'local'. */
  fallbackReason?: string;
}

const STOP = new Set([
  'with', 'from', 'that', 'this', 'what', 'when', 'where', 'your', 'about', 'into',
  'more', 'than', 'have', 'been', 'will', 'just', 'like', 'very', 'how', 'why',
  'the', 'and', 'for', 'you', 'are', 'not', 'but', 'all', 'can', 'video', 'youtube',
]);

function tokenSet(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 4 && !STOP.has(w))
  );
}

/**
 * Finds the top kept Library entries most topically related to the current video
 * so novelty comparison focuses on videos the user has actually watched/kept.
 */
export function findRelatedKeptEntries(
  meta: Pick<VideoMetadata, 'videoId' | 'title' | 'channelName'>,
  transcript: TranscriptCue[],
  kbEntries: KnowledgeEntry[],
  limit = 5
): KnowledgeEntry[] {
  const sampleText = [
    meta.title,
    meta.channelName,
    ...transcript.slice(0, 80).map((c) => c.text),
  ].join(' ');
  const curTokens = tokenSet(sampleText);
  if (curTokens.size === 0) return [];

  const scored = kbEntries
    .filter((e) => !e.trashedAt && e.videoId !== meta.videoId)
    .map((entry) => {
      const entryTokens = tokenSet(
        [
          entry.title,
          entry.tldr,
          ...(entry.tags ?? []),
          ...(entry.entities ?? []).map((en) => `${en.name} ${en.note}`),
          ...(entry.keyTakeaways ?? []).map((t) => t.text),
        ].join(' ')
      );
      let overlap = 0;
      for (const tok of curTokens) {
        if (entryTokens.has(tok)) overlap += 1;
      }
      // Bonus for exact entity name matches inside current video's title/transcript
      const lowerSample = sampleText.toLowerCase();
      for (const en of entry.entities ?? []) {
        if (en.name.length >= 3 && lowerSample.includes(en.name.toLowerCase())) {
          overlap += 3;
        }
      }
      return { entry, overlap };
    })
    .filter((s) => s.overlap >= 2)
    .sort((a, b) => b.overlap - a.overlap);

  return scored.slice(0, limit).map((s) => s.entry);
}

export function buildNoveltyDiffPrompt(
  meta: VideoMetadata,
  chapters: Chapter[],
  transcript: TranscriptCue[],
  relatedEntries: KnowledgeEntry[]
): string {
  const chapterText =
    chapters.length > 0
      ? chapters
          .map(
            (c) =>
              `- [${formatTimestamp(c.startTime)}–${formatTimestamp(c.endTime)}] ${c.title}${c.summary ? `: ${c.summary}` : ''}`
          )
          .join('\n')
      : transcript
          .filter((_, idx) => idx % Math.max(1, Math.floor(transcript.length / 45)) === 0)
          .slice(0, 45)
          .map((c) => `[${formatTimestamp(c.startSec)}] ${c.text}`)
          .join('\n');

  const keptText = relatedEntries
    .map((e) => {
      const tks = (e.keyTakeaways ?? [])
        .slice(0, 6)
        .map((t) => `  • [${formatTimestamp(t.timestampSec)}] ${t.text}`)
        .join('\n');
      return `VIDEO id="${e.videoId}" title="${e.title}"\n  TLDR: ${e.tldr}\n${tks}`;
    })
    .join('\n\n');

  return [
    `Compare this NEW YouTube video ("${meta.title}", duration ${formatTimestamp(meta.durationSec)}) against the videos the viewer has ALREADY KEPT in their Library.`,
    'Your job: help the viewer skip repeating announcements they already heard, while surfacing genuinely NEW demos, NEW benchmarks, or CONTRADICTIONS with exact timestamps.',
    '',
    'NEW VIDEO CONTENT:',
    chapterText,
    '',
    'ALREADY KEPT IN VIEWER LIBRARY:',
    keptText || '(No closely matching videos found — mark high novelty.)',
    '',
    'Return STRICT JSON ONLY with this schema:',
    '{"noveltyScore": 65, "items": [{"kind":"new_demo|new_benchmark|contradiction|already_covered|new_insight","title":"Short title","timestampSec":120,"endSec":210,"thisQuote":"Exact claim or demo from this video","kbVideoId":"optional-id","kbTitle":"optional kept video title","kbTimestampSec":45,"kbQuote":"What the kept video already said","verdict":"Short 4-8 word verdict"}]}',
  ].join('\n');
}

export function parseNoveltyDiffResponse(
  rawText: string,
  videoId: string,
  durationSec: number,
  relatedEntries: KnowledgeEntry[],
  totalActiveKbCount: number
): NoveltyReport {
  const cleaned = rawText.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end <= start) {
    throw new Error('Could not parse novelty diff JSON.');
  }
  const parsed = JSON.parse(cleaned.slice(start, end + 1)) as {
    noveltyScore?: unknown;
    items?: Array<Record<string, unknown>>;
  };

  const validKinds = new Set<NoveltyKind>([
    'new_demo',
    'new_benchmark',
    'contradiction',
    'already_covered',
    'new_insight',
  ]);
  const rawItems = Array.isArray(parsed.items) ? parsed.items : [];
  const items: NoveltyItem[] = rawItems
    .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
    .map((x, idx) => {
      const kindStr = typeof x.kind === 'string' ? x.kind : 'new_insight';
      const kind = (validKinds.has(kindStr as NoveltyKind) ? kindStr : 'new_insight') as NoveltyKind;
      const startSec = Math.max(
        0,
        Math.min(
          durationSec || 86400,
          parseTimestamp(typeof x.timestampSec === 'number' || typeof x.timestampSec === 'string' ? x.timestampSec : 0) ?? 0
        )
      );
      const rawEnd = parseTimestamp(
        typeof x.endSec === 'number' || typeof x.endSec === 'string' ? x.endSec : startSec + 45
      );
      const endSec = Math.max(startSec + 5, Math.min(durationSec || startSec + 60, rawEnd ?? startSec + 45));
      const kbTs =
        typeof x.kbTimestampSec === 'number' || typeof x.kbTimestampSec === 'string'
          ? (parseTimestamp(x.kbTimestampSec) ?? undefined)
          : undefined;
      return {
        id: `nov-${idx}-${Math.round(startSec)}`,
        kind,
        title: typeof x.title === 'string' && x.title.trim() ? x.title.trim() : 'Highlight',
        timestampSec: Math.round(startSec),
        endSec: Math.round(endSec),
        thisQuote: typeof x.thisQuote === 'string' ? x.thisQuote.trim() : '',
        kbVideoId: typeof x.kbVideoId === 'string' && x.kbVideoId.trim() ? x.kbVideoId.trim() : undefined,
        kbTitle: typeof x.kbTitle === 'string' && x.kbTitle.trim() ? x.kbTitle.trim() : undefined,
        kbTimestampSec: kbTs !== undefined ? Math.round(kbTs) : undefined,
        kbQuote: typeof x.kbQuote === 'string' && x.kbQuote.trim() ? x.kbQuote.trim() : undefined,
        verdict: typeof x.verdict === 'string' && x.verdict.trim() ? x.verdict.trim() : kind.replace('_', ' '),
      };
    });

  const scoreRaw = Number(parsed.noveltyScore);
  const noveltyScore = Number.isFinite(scoreRaw)
    ? Math.max(0, Math.min(100, Math.round(scoreRaw)))
    : items.length > 0
      ? Math.round(
          (items.filter((i) => i.kind !== 'already_covered').length / items.length) * 100
        )
      : 100;

  return {
    videoId,
    noveltyScore,
    comparedCount: totalActiveKbCount,
    matchedVideos: relatedEntries.map((e) => ({ videoId: e.videoId, title: e.title })),
    items,
  };
}

/**
 * Deterministic zero-API fallback novelty comparison when no AI key is configured.
 */
export function buildLocalNoveltyFallback(
  meta: VideoMetadata,
  chapters: Chapter[],
  transcript: TranscriptCue[],
  relatedEntries: KnowledgeEntry[],
  totalActiveKbCount: number
): NoveltyReport {
  if (relatedEntries.length === 0) {
    return {
      videoId: meta.videoId,
      noveltyScore: 100,
      comparedCount: totalActiveKbCount,
      matchedVideos: [],
      items: [
        {
          id: 'nov-all-new',
          kind: 'new_insight',
          title: 'Fresh topic not in your Library yet',
          timestampSec: 0,
          endSec: Math.min(meta.durationSec || 60, 60),
          thisQuote: meta.title,
          verdict: '100% new compared to your Library',
        },
      ],
    };
  }

  const keptIndex = relatedEntries.map((e) => ({
    entry: e,
    tokens: tokenSet([e.title, e.tldr, ...(e.keyTakeaways ?? []).map((t) => t.text)].join(' ')),
  }));

  const items: NoveltyItem[] = [];
  const sections =
    chapters.length > 0
      ? chapters.map((c) => ({ title: c.title, startSec: c.startTime, endSec: c.endTime }))
      : [{ title: meta.title, startSec: 0, endSec: Math.min(meta.durationSec || 120, 120) }];

  for (let i = 0; i < sections.length; i++) {
    const sec = sections[i]!;
    const snippet = transcript
      .filter((c) => c.startSec >= sec.startSec && c.startSec < sec.endSec)
      .slice(0, 6)
      .map((c) => c.text.trim())
      .join(' ')
      .slice(0, 180);
    const secTokens = tokenSet(`${sec.title} ${snippet}`);
    let bestMatch: { entry: KnowledgeEntry; ratio: number } | null = null;
    for (const k of keptIndex) {
      let overlap = 0;
      for (const tok of secTokens) {
        if (k.tokens.has(tok)) overlap += 1;
      }
      const ratio = secTokens.size > 0 ? overlap / secTokens.size : 0;
      if (!bestMatch || ratio > bestMatch.ratio) {
        bestMatch = { entry: k.entry, ratio };
      }
    }

    if (bestMatch && bestMatch.ratio >= 0.35) {
      items.push({
        id: `nov-rep-${i}`,
        kind: 'already_covered',
        title: sec.title,
        timestampSec: Math.round(sec.startSec),
        endSec: Math.round(sec.endSec),
        thisQuote: snippet || sec.title,
        kbVideoId: bestMatch.entry.videoId,
        kbTitle: bestMatch.entry.title,
        kbTimestampSec: bestMatch.entry.keyTakeaways[0]?.timestampSec ?? 0,
        kbQuote: bestMatch.entry.tldr.slice(0, 160),
        verdict: `Overlaps with "${bestMatch.entry.title.slice(0, 32)}"`,
      });
    } else if (/demo|benchmark|live|eval|test/i.test(`${sec.title} ${snippet}`)) {
      items.push({
        id: `nov-new-${i}`,
        kind: /benchmark|eval/i.test(`${sec.title} ${snippet}`) ? 'new_benchmark' : 'new_demo',
        title: sec.title,
        timestampSec: Math.round(sec.startSec),
        endSec: Math.round(sec.endSec),
        thisQuote: snippet || sec.title,
        verdict: 'Likely new demo / benchmark',
      });
    }
  }

  const repeatCount = items.filter((i) => i.kind === 'already_covered').length;
  const noveltyScore =
    sections.length > 0 ? Math.max(0, Math.round(((sections.length - repeatCount) / sections.length) * 100)) : 100;

  return {
    videoId: meta.videoId,
    noveltyScore,
    comparedCount: totalActiveKbCount,
    matchedVideos: relatedEntries.map((e) => ({ videoId: e.videoId, title: e.title })),
    items,
  };
}
