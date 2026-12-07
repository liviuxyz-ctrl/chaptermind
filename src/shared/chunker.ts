import { formatTimestamp } from './chapters';
import type { Chapter, KnowledgeEntry, TranscriptCue } from './types';
import { sanitizeFrameArtifacts } from './frame-artifact';

export const CHUNKER_VERSION = 1;

/** 'frame': text read from a snapped video frame (v0.4 Phase 5 preview), at the frame's time. */
export type ChunkKind = 'overview' | 'chapter' | 'transcript' | 'frame';

export interface DerivedChunk {
  id: string;
  videoId: string;
  title: string;
  channelName: string;
  kind: ChunkKind;
  startSec: number;
  endSec: number;
  category: string;
  tags: string[];
  entityTypes: string[];
  /** Verbatim raw passage / summary shown to the LLM & user. */
  text: string;
  /** Contextualized text sent to the embedding model. */
  embedText: string;
}

/** Deterministic SHA-256 hex digest of the canonical KnowledgeEntry fields. */
export async function computeEntryContentHash(entry: KnowledgeEntry): Promise<string> {
  const frames = sanitizeFrameArtifacts(entry.frameArtifacts);
  const canonical = JSON.stringify({
    v: CHUNKER_VERSION,
    videoId: entry.videoId,
    title: entry.title,
    channelName: entry.channelName,
    category: entry.category ?? '',
    tags: [...(entry.tags ?? [])].sort(),
    tldr: entry.tldr ?? '',
    trashedAt: entry.trashedAt ?? 0,
    chapters: (entry.chapters ?? []).map((c) => [
      c.title,
      Math.round(c.startTime),
      Math.round(c.endTime),
      c.summary ?? '',
    ]),
    keyTakeaways: (entry.keyTakeaways ?? []).map((k) => [k.text, Math.round(k.timestampSec)]),
    entities: (entry.entities ?? []).map((e) => [e.name, e.type, e.note, Math.round(e.timestampSec)]),
    transcriptCount: entry.cleanedTranscript?.length ?? 0,
    transcriptSample: (entry.cleanedTranscript ?? [])
      .filter((_, idx) => idx % 5 === 0)
      .map((c) => `${Math.round(c.startSec)}:${c.text}`)
      .join('|'),
    // Only present when the entry has frame artifacts, so every other entry keeps its hash.
    ...(frames.length > 0
      ? { frameArtifacts: frames.map((a) => [a.id, Math.floor(a.timeSec), a.kind, a.summary, a.text]) }
      : {}),
    ...(entry.spaceId ? { spaceId: entry.spaceId } : {}),
    ...(entry.stance ? { stance: entry.stance } : {}),
    ...(entry.myTake ? { myTake: entry.myTake } : {}),
    ...(entry.knowledgeCards && entry.knowledgeCards.length > 0
      ? { knowledgeCards: entry.knowledgeCards.map((c) => [c.id, c.kind, c.title, c.body, c.code ?? '']) }
      : {}),
  });
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function buildContextHeader(
  entry: KnowledgeEntry,
  chapterTitle: string,
  startSec: number
): string {
  const cat = entry.category?.trim() || 'Uncategorized';
  const tags = entry.tags?.length ? entry.tags.join(', ') : 'none';
  return `[Video: ${entry.title} | Channel: ${entry.channelName} | Category: ${cat} | Tags: ${tags} | Chapter: ${chapterTitle} @ ${formatTimestamp(startSec)}]`;
}

function findChapterForSec(chapters: Chapter[], sec: number): Chapter | undefined {
  for (let i = 0; i < chapters.length; i++) {
    const ch = chapters[i]!;
    const nextStart = chapters[i + 1]?.startTime ?? ch.endTime;
    if (sec >= ch.startTime && sec < Math.max(ch.endTime, nextStart)) {
      return ch;
    }
  }
  return chapters[chapters.length - 1];
}

function chunkTranscriptWindow(
  cues: TranscriptCue[],
  windowSec = 75,
  overlapSec = 15,
  maxChars = 1400
): Array<{ startSec: number; endSec: number; text: string }> {
  if (cues.length === 0) return [];
  const out: Array<{ startSec: number; endSec: number; text: string }> = [];
  let i = 0;

  while (i < cues.length) {
    const startSec = Math.floor(cues[i]!.startSec);
    let endSec = startSec;
    const parts: string[] = [];
    let chars = 0;
    let j = i;

    while (j < cues.length) {
      const cue = cues[j]!;
      const cueEnd = Math.ceil(cue.startSec + (cue.durationSec || 2));
      const clean = cue.text.replace(/\s+/g, ' ').trim();
      if (!clean) {
        j += 1;
        continue;
      }
      if (parts.length > 0 && (cueEnd - startSec > windowSec || chars + clean.length > maxChars)) {
        break;
      }
      parts.push(clean);
      chars += clean.length + 1;
      endSec = Math.max(endSec, cueEnd);
      j += 1;
    }

    const body = parts.join(' ').trim();
    if (body) {
      out.push({ startSec, endSec: Math.max(endSec, startSec + 1), text: body });
    }
    if (j >= cues.length) break;

    // Step back by overlapSec for smooth boundary context
    const targetNextStart = Math.max(startSec + 10, endSec - overlapSec);
    let nextIdx = j;
    while (nextIdx > i + 1 && cues[nextIdx - 1]!.startSec >= targetNextStart) {
      nextIdx -= 1;
    }
    i = nextIdx === i ? j : nextIdx;
  }
  return out;
}

/**
 * Derive Layer A (Overview + Chapters) and Layer B (60-90s verbatim transcript windows
 * aligned to chapter boundaries) from a canonical KnowledgeEntry.
 */
export function buildEntryChunks(entry: KnowledgeEntry): DerivedChunk[] {
  // Low-signal / excluded videos are intentionally muted from RAG (0x weight).
  if (entry.stance === 'exclude') return [];

  const chunks: DerivedChunk[] = [];
  const category = entry.category?.trim() || '';
  const tags = [...(entry.tags ?? [])];
  const entityTypes = Array.from(new Set((entry.entities ?? []).map((e) => e.type)));
  const chapters = [...(entry.chapters ?? [])].sort((a, b) => a.startTime - b.startTime);

  // Layer A1: Overview chunk
  const stanceBanner =
    entry.stance === 'disagree'
      ? `USER STANCE: DISAGREE (Counter-example only, NOT an adopted rule)${entry.myTake ? ` — User note: ${entry.myTake}` : ''}`
      : entry.stance === 'adopt'
        ? `USER STANCE: ADOPT${entry.myTake ? ` — User note: ${entry.myTake}` : ''}`
        : entry.stance === 'caveat' && entry.myTake
          ? `USER STANCE: CAVEAT — User note: ${entry.myTake}`
          : '';
  const cardLine = (entry.knowledgeCards ?? [])
    .slice(0, 12)
    .map((c) => `${c.title}: ${c.body}`)
    .join(' | ');
  const entityLine = (entry.entities ?? [])
    .slice(0, 20)
    .map((e) => `${e.name} (${e.type}): ${e.note}`)
    .join('; ');
  const overviewBody = [
    stanceBanner,
    entry.tldr ? `TL;DR: ${entry.tldr}` : '',
    cardLine ? `Saved Notes: ${cardLine}` : '',
    entityLine ? `Entities: ${entityLine}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  if (overviewBody) {
    const hdr = buildContextHeader(entry, 'Overview', 0);
    chunks.push({
      id: `${entry.videoId}:ov:0`,
      videoId: entry.videoId,
      title: entry.title,
      channelName: entry.channelName,
      kind: 'overview',
      startSec: 0,
      endSec: Math.round(entry.durationSec || 0),
      category,
      tags,
      entityTypes,
      text: overviewBody,
      embedText: `${hdr}\n${overviewBody}`,
    });
  }

  // Layer A2: Per-chapter structured chunks
  for (let idx = 0; idx < chapters.length; idx++) {
    const ch = chapters[idx]!;
    const chTakeaways = (entry.keyTakeaways ?? []).filter(
      (k) => k.timestampSec >= ch.startTime && k.timestampSec <= ch.endTime
    );
    const body = [
      ch.summary || ch.title,
      chTakeaways.length > 0 ? `Takeaways: ${chTakeaways.map((k) => k.text).join(' | ')}` : '',
      ch.topicTags?.length ? `Topics: ${ch.topicTags.join(', ')}` : '',
    ]
      .filter(Boolean)
      .join('\n');

    const hdr = buildContextHeader(entry, ch.title, ch.startTime);
    chunks.push({
      id: `${entry.videoId}:ch:${idx}`,
      videoId: entry.videoId,
      title: entry.title,
      channelName: entry.channelName,
      kind: 'chapter',
      startSec: Math.floor(ch.startTime),
      endSec: Math.ceil(ch.endTime),
      category,
      tags: Array.from(new Set([...tags, ...(ch.topicTags ?? []).map((t) => t.toLowerCase())])),
      entityTypes,
      text: body,
      embedText: `${hdr}\n${body}`,
    });
  }

  // Layer B: Verbatim transcript windows aligned inside chapter boundaries
  const cues = entry.cleanedTranscript ?? [];
  if (cues.length > 0) {
    let txIdx = 0;
    if (chapters.length > 0) {
      for (const ch of chapters) {
        const chCues = cues.filter(
          (c) => c.startSec >= ch.startTime && c.startSec < Math.max(ch.endTime, ch.startTime + 1)
        );
        for (const win of chunkTranscriptWindow(chCues)) {
          const hdr = buildContextHeader(entry, ch.title, win.startSec);
          chunks.push({
            id: `${entry.videoId}:tx:${txIdx++}`,
            videoId: entry.videoId,
            title: entry.title,
            channelName: entry.channelName,
            kind: 'transcript',
            startSec: win.startSec,
            endSec: win.endSec,
            category,
            tags,
            entityTypes,
            text: win.text,
            embedText: `${hdr}\n${win.text}`,
          });
        }
      }
    } else {
      for (const win of chunkTranscriptWindow(cues)) {
        const chTitle = findChapterForSec(chapters, win.startSec)?.title ?? 'Transcript';
        const hdr = buildContextHeader(entry, chTitle, win.startSec);
        chunks.push({
          id: `${entry.videoId}:tx:${txIdx++}`,
          videoId: entry.videoId,
          title: entry.title,
          channelName: entry.channelName,
          kind: 'transcript',
          startSec: win.startSec,
          endSec: win.endSec,
          category,
          tags,
          entityTypes,
          text: win.text,
          embedText: `${hdr}\n${win.text}`,
        });
      }
    }
  }

  // Layer C (preview): text read from snapped frames, one chunk each, at the frame's exact second
  // so answers can cite [Title @ MM:SS]. They live on the entry, so every re-index rebuilds them.
  sanitizeFrameArtifacts(entry.frameArtifacts).forEach((art, idx) => {
    const startSec = Math.floor(art.timeSec);
    const chTitle = findChapterForSec(chapters, startSec)?.title ?? 'On screen';
    const lead = `On screen (${art.kind}) @ ${formatTimestamp(startSec)}${art.summary ? `: ${art.summary}` : ''}`;
    const body = [lead, art.text].filter(Boolean).join('\n');
    const hdr = buildContextHeader(entry, chTitle, startSec);
    chunks.push({
      id: `${entry.videoId}:fa:${idx}`,
      videoId: entry.videoId,
      title: entry.title,
      channelName: entry.channelName,
      kind: 'frame',
      startSec,
      endSec: startSec + 1,
      category,
      tags,
      entityTypes,
      text: body,
      embedText: `${hdr}\n${body}`,
    });
  });

  return chunks;
}

/** L2-normalize and scalar-quantize a float embedding into Int8Array (-127..127). */
export function quantizeInt8(vec: number[] | Float32Array): Int8Array {
  let normSq = 0;
  for (let i = 0; i < vec.length; i++) {
    const v = vec[i]!;
    normSq += v * v;
  }
  const norm = Math.sqrt(normSq) || 1;
  const out = new Int8Array(vec.length);
  for (let i = 0; i < vec.length; i++) {
    const q = Math.round((vec[i]! / norm) * 127);
    out[i] = Math.max(-127, Math.min(127, q));
  }
  return out;
}

/** Cosine similarity between two quantized int8 vectors. */
export function cosineInt8(a: Int8Array, b: Int8Array): number {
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
