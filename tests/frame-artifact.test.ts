/**
 * Frame -> Artifact (v0.4 Phase 5, preview): pure helpers, the content-script capture with a fake
 * <video> / canvas, the chunker's 'frame' chunks and the local Library search / prompt.
 */
import { describe, expect, it } from 'vitest';
import {
  FRAME_ARTIFACTS_PER_VIDEO,
  FRAME_ARTIFACT_SUMMARY_MAX,
  FRAME_ARTIFACT_TEXT_MAX,
  FRAME_MAX_IMAGE_BYTES,
  addFrameArtifact,
  base64DecodedLength,
  capFrameSize,
  classifyCaptureException,
  frameCaptureError,
  frameCaptureSuccess,
  isBlankFrameSample,
  newFrameArtifactId,
  normalizeFrameArtifactKind,
  normalizeFrameArtifactReply,
  parseImageDataUrl,
  removeFrameArtifact,
  sanitizeFrameArtifacts,
  type FrameArtifact,
} from '../src/shared/frame-artifact';
import { buildEntryChunks, computeEntryContentHash } from '../src/shared/chunker';
import { searchKnowledgeBase } from '../src/shared/kb-storage';
import { buildKbQuestionPrompt } from '../src/shared/prompts';
import { buildRagQuestionPrompt, type RagSearchHit } from '../src/shared/rag-client';
import { captureCurrentVideoFrame } from '../src/content/capture/frame';
import type { KnowledgeEntry } from '../src/shared/types';

const RIFF_WEBP = [0x52, 0x49, 0x46, 0x46, 0x10, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20];
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0];
const JPEG = [0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1];

function dataUrl(mime: string, head: number[], totalBytes = head.length): string {
  const bytes = new Uint8Array(Math.max(totalBytes, head.length));
  bytes.set(head);
  return `data:${mime};base64,${toBase64(bytes)}`;
}

function art(o: Partial<FrameArtifact> = {}): FrameArtifact {
  return { id: 'fa-1', timeSec: 75.4, kind: 'code', text: 'const x = 1;', summary: 'A TypeScript snippet', createdAt: 1, ...o };
}

function makeEntry(o: Partial<KnowledgeEntry> = {}): KnowledgeEntry {
  return {
    videoId: 'vid12345678',
    url: '',
    title: 'Building a Vector Index',
    channelName: 'Chan',
    channelUrl: '',
    durationSec: 600,
    savedAt: 1,
    updatedAt: 2,
    aiProviderUsed: 'test',
    tldr: 'How to build it.',
    chapters: [
      { id: 'c1', title: 'Intro', startTime: 0, endTime: 60, source: 'ai' },
      { id: 'c2', title: 'The code', startTime: 60, endTime: 300, source: 'ai' },
    ],
    aiSponsors: [],
    sponsorBlockCount: 0,
    sponsorTimeStrippedSec: 0,
    keyTakeaways: [],
    entities: [],
    tags: ['vectors'],
    cleanedTranscript: [],
    ...o,
  };
}

describe('capFrameSize', () => {
  it('keeps frames at or under 1280 px and scales wider ones with the aspect ratio', () => {
    expect(capFrameSize(640, 360)).toEqual({ width: 640, height: 360 });
    expect(capFrameSize(1280, 720)).toEqual({ width: 1280, height: 720 });
    expect(capFrameSize(1920, 1080)).toEqual({ width: 1280, height: 720 });
    expect(capFrameSize(3840, 1600)).toEqual({ width: 1280, height: 533 });
    expect(capFrameSize(1920, 1080, 960)).toEqual({ width: 960, height: 540 });
  });

  it('returns null for an empty or invalid frame', () => {
    expect(capFrameSize(0, 0)).toBeNull();
    expect(capFrameSize(NaN, 10)).toBeNull();
    expect(capFrameSize(10, -1)).toBeNull();
  });
});

describe('parseImageDataUrl', () => {
  it('accepts webp, png and jpeg whose bytes match the type', () => {
    for (const [mime, head] of [['image/webp', RIFF_WEBP], ['image/png', PNG], ['image/jpeg', JPEG]] as const) {
      const r = parseImageDataUrl(dataUrl(mime, [...head], 300));
      expect(r.ok, mime).toBe(true);
      if (r.ok) {
        expect(r.mime).toBe(mime);
        expect(r.bytes).toBe(300);
      }
    }
  });

  it('rejects non-images, other image types, bad base64 and mismatched bytes', () => {
    expect(parseImageDataUrl(undefined)).toMatchObject({ ok: false, code: 'invalid-image' });
    expect(parseImageDataUrl('hello')).toMatchObject({ ok: false, code: 'invalid-image' });
    expect(parseImageDataUrl('data:text/plain;base64,aGVsbG8=')).toMatchObject({ ok: false, code: 'invalid-image' });
    expect(parseImageDataUrl(dataUrl('image/gif', [0x47, 0x49, 0x46, 0x38]))).toMatchObject({ ok: false });
    expect(parseImageDataUrl('data:image/webp;base64,abc')).toMatchObject({ ok: false, code: 'invalid-image' });
    expect(parseImageDataUrl(dataUrl('image/webp', PNG))).toMatchObject({ ok: false, code: 'invalid-image' });
    expect(parseImageDataUrl('data:image/png;base64,iVBO R w0=')).toMatchObject({ ok: false });
  });

  it('enforces the decoded size limit', () => {
    expect(parseImageDataUrl(dataUrl('image/webp', RIFF_WEBP, 2000), 1000)).toMatchObject({ ok: false, code: 'too-large' });
    expect(parseImageDataUrl(dataUrl('image/webp', RIFF_WEBP, 1000), 1000).ok).toBe(true);
    expect(parseImageDataUrl(dataUrl('image/webp', RIFF_WEBP, FRAME_MAX_IMAGE_BYTES + 3))).toMatchObject({ code: 'too-large' });
  });

  it('counts decoded base64 bytes with padding', () => {
    expect(base64DecodedLength('')).toBe(0);
    expect(base64DecodedLength('aGVsbG8=')).toBe(5);
    expect(base64DecodedLength('aGk=')).toBe(2);
    expect(base64DecodedLength('aGVsbG8h')).toBe(6);
  });
});

describe('capture result shaping', () => {
  it('error results carry a code and a readable message, never an exception', () => {
    for (const code of ['no-video', 'not-ready', 'tainted', 'blank', 'encode-failed', 'too-large'] as const) {
      const r = frameCaptureError(code);
      expect(r).toMatchObject({ ok: false, code });
      if (!r.ok) expect(r.error.length).toBeGreaterThan(10);
    }
  });

  it('a successful capture is validated and its time rounded', () => {
    const ok = frameCaptureSuccess({ dataUrl: dataUrl('image/webp', RIFF_WEBP, 100), width: 1280, height: 720, timeSec: 12.345, videoId: 'abc' });
    expect(ok).toMatchObject({ ok: true, frame: { width: 1280, height: 720, timeSec: 12.3, videoId: 'abc' } });
    expect(frameCaptureSuccess({ dataUrl: 'data:,', width: 1, height: 1, timeSec: 0, videoId: 'abc' })).toMatchObject({ ok: false, code: 'encode-failed' });
    expect(
      frameCaptureSuccess({ dataUrl: dataUrl('image/webp', RIFF_WEBP, 500), width: 1, height: 1, timeSec: 0, videoId: 'abc' }, 100)
    ).toMatchObject({ ok: false, code: 'too-large' });
  });

  it('a SecurityError means a tainted canvas', () => {
    expect(classifyCaptureException(new DOMException('tainted', 'SecurityError'))).toBe('tainted');
    expect(classifyCaptureException(new Error('x'))).toBe('encode-failed');
    expect(classifyCaptureException(null)).toBe('encode-failed');
  });

  it('detects a black (protected) sample', () => {
    expect(isBlankFrameSample(new Uint8ClampedArray([0, 0, 0, 255, 3, 2, 1, 255]))).toBe(true);
    expect(isBlankFrameSample(new Uint8ClampedArray([0, 0, 0, 255, 200, 10, 10, 255]))).toBe(false);
    expect(isBlankFrameSample([])).toBe(true);
  });
});

describe('captureCurrentVideoFrame (fake video and canvas)', () => {
  type Opts = { sample?: number[]; encode?: (q: number, w: number) => string; drawThrows?: Error; getImageDataThrows?: Error };
  function fakeDoc(o: Opts = {}) {
    const made: Array<{ width: number; height: number }> = [];
    const doc = {
      createElement: () => {
        const canvas = {
          width: 0,
          height: 0,
          getContext: () => ({
            drawImage: () => {
              if (o.drawThrows) throw o.drawThrows;
            },
            getImageData: () => {
              if (o.getImageDataThrows) throw o.getImageDataThrows;
              return { data: new Uint8ClampedArray(o.sample ?? [120, 130, 140, 255]) };
            },
          }),
          toDataURL: (_type: string, q: number) =>
            (o.encode ?? (() => dataUrl('image/webp', RIFF_WEBP, 200)))(q, canvas.width),
        };
        made.push(canvas);
        return canvas;
      },
    } as unknown as Document;
    return { doc, made };
  }
  const video = (o: Partial<HTMLVideoElement> = {}) =>
    ({ readyState: 4, videoWidth: 1920, videoHeight: 1080, currentTime: 83.27, ...o }) as HTMLVideoElement;

  it('captures a 1280 px WebP with the video time and id', () => {
    const { doc, made } = fakeDoc();
    const r = captureCurrentVideoFrame(video(), 'dQw4w9WgXcQ', doc);
    expect(r).toMatchObject({ ok: true, frame: { width: 1280, height: 720, timeSec: 83.3, videoId: 'dQw4w9WgXcQ' } });
    expect(made.at(-1)).toMatchObject({ width: 1280, height: 720 });
  });

  it('reports a missing or not-ready video (no picture, e.g. audio only)', () => {
    expect(captureCurrentVideoFrame(null, 'x', fakeDoc().doc)).toMatchObject({ ok: false, code: 'no-video' });
    expect(captureCurrentVideoFrame(video(), null, fakeDoc().doc)).toMatchObject({ ok: false, code: 'no-video' });
    expect(captureCurrentVideoFrame(video({ readyState: 1 }), 'x', fakeDoc().doc)).toMatchObject({ ok: false, code: 'not-ready' });
    expect(captureCurrentVideoFrame(video({ videoWidth: 0, videoHeight: 0 }), 'x', fakeDoc().doc)).toMatchObject({ ok: false, code: 'not-ready' });
  });

  it('turns a SecurityError (tainted canvas) into an error result instead of throwing', () => {
    const tainted = new DOMException('The canvas has been tainted', 'SecurityError');
    expect(captureCurrentVideoFrame(video(), 'x', fakeDoc({ getImageDataThrows: tainted }).doc)).toMatchObject({ ok: false, code: 'tainted' });
    expect(captureCurrentVideoFrame(video(), 'x', fakeDoc({ encode: () => { throw tainted; } }).doc)).toMatchObject({ ok: false, code: 'tainted' });
    expect(captureCurrentVideoFrame(video(), 'x', fakeDoc({ drawThrows: new Error('boom') }).doc)).toMatchObject({ ok: false, code: 'encode-failed' });
  });

  it('reports a black frame (protected video) as blank', () => {
    expect(captureCurrentVideoFrame(video(), 'x', fakeDoc({ sample: [0, 0, 0, 255, 0, 0, 0, 255] }).doc)).toMatchObject({ ok: false, code: 'blank' });
  });

  it('retries smaller when the first encode is too large, then gives up with too-large', () => {
    const big = dataUrl('image/webp', RIFF_WEBP, FRAME_MAX_IMAGE_BYTES + 10);
    const small = dataUrl('image/webp', RIFF_WEBP, 1000);
    const retry = captureCurrentVideoFrame(video(), 'x', fakeDoc({ encode: (_q, w) => (w > 960 ? big : small) }).doc);
    expect(retry).toMatchObject({ ok: true, frame: { width: 960, height: 540 } });
    expect(captureCurrentVideoFrame(video(), 'x', fakeDoc({ encode: () => big }).doc)).toMatchObject({ ok: false, code: 'too-large' });
  });
});

describe('artifact normalisation and lists', () => {
  it('normalises kinds: unknown -> other', () => {
    expect(normalizeFrameArtifactKind('CODE')).toBe('code');
    expect(normalizeFrameArtifactKind('slide')).toBe('slide');
    expect(normalizeFrameArtifactKind('chart')).toBe('other');
    expect(normalizeFrameArtifactKind(7)).toBe('other');
  });

  it('reads a Worker reply strictly and caps lengths', () => {
    expect(normalizeFrameArtifactReply({ kind: 'table', text: ' | a | b | ', summary: 'Benchmarks' })).toEqual({
      kind: 'table',
      text: '| a | b |',
      summary: 'Benchmarks',
    });
    const long = normalizeFrameArtifactReply({ kind: 'code', text: 'x'.repeat(FRAME_ARTIFACT_TEXT_MAX + 50), summary: 's'.repeat(999) })!;
    expect(long.text.length).toBe(FRAME_ARTIFACT_TEXT_MAX);
    expect(long.summary.length).toBe(FRAME_ARTIFACT_SUMMARY_MAX);
    expect(normalizeFrameArtifactReply({ kind: 'code', text: '', summary: '' })).toBeNull();
    expect(normalizeFrameArtifactReply('text')).toBeNull();
    expect(normalizeFrameArtifactReply([1])).toBeNull();
    expect(normalizeFrameArtifactReply({ text: 5, summary: 'only summary' })).toEqual({ kind: 'other', text: '', summary: 'only summary' });
  });

  it('adds, replaces by id, caps to the newest and keeps time order', () => {
    let list: FrameArtifact[] = [];
    for (let i = 0; i < FRAME_ARTIFACTS_PER_VIDEO + 5; i++) {
      list = addFrameArtifact(list, art({ id: `a${i}`, timeSec: 1000 - i, createdAt: i }));
    }
    expect(list).toHaveLength(FRAME_ARTIFACTS_PER_VIDEO);
    expect(list.some((a) => a.id === 'a0')).toBe(false); // the oldest went first
    expect(list.map((a) => a.timeSec)).toEqual([...list.map((a) => a.timeSec)].sort((a, b) => a - b));
    const replaced = addFrameArtifact(list, art({ id: 'a10', text: 'new', createdAt: 99 }));
    expect(replaced.filter((a) => a.id === 'a10')).toHaveLength(1);
    expect(replaced.find((a) => a.id === 'a10')?.text).toBe('new');
    expect(removeFrameArtifact(replaced, 'a10').some((a) => a.id === 'a10')).toBe(false);
    expect(newFrameArtifactId(1000, () => 0.5)).toMatch(/^fa-[a-z0-9]+-[a-z0-9]+$/);
  });

  it('sanitises stored lists (imports may carry anything)', () => {
    const clean = sanitizeFrameArtifacts([
      art({ id: 'ok', timeSec: 30 }),
      { id: 'ok', timeSec: 40, kind: 'code', text: 'dup', summary: '' },
      { id: '', timeSec: 1, text: 'x' },
      { id: 'no-time', text: 'x' },
      { id: 'bad-kind', timeSec: 5, kind: 'evil', text: 'y', summary: '' },
      null,
      'junk',
    ]);
    expect(clean.map((a) => a.id)).toEqual(['bad-kind', 'ok']);
    expect(clean[0]!.kind).toBe('other');
    expect(sanitizeFrameArtifacts('nope')).toEqual([]);
  });
});

describe('chunker: frame chunks', () => {
  it('emits one frame chunk per artifact at its exact second, inside the matching chapter', () => {
    const entry = makeEntry({
      frameArtifacts: [art({ id: 'b', timeSec: 125.9, kind: 'table', text: '| model | score |', summary: 'Benchmark table' }), art()],
    });
    const frames = buildEntryChunks(entry).filter((c) => c.kind === 'frame');
    expect(frames).toHaveLength(2);
    expect(frames[0]).toMatchObject({ id: 'vid12345678:fa:0', startSec: 75, endSec: 76, kind: 'frame', title: 'Building a Vector Index' });
    expect(frames[0]!.text).toContain('On screen (code) @ 1:15: A TypeScript snippet');
    expect(frames[0]!.text).toContain('const x = 1;');
    expect(frames[0]!.embedText).toContain('Chapter: The code @ 1:15');
    expect(frames[1]).toMatchObject({ startSec: 125, endSec: 126 });
    expect(frames[1]!.text).toContain('| model | score |');
  });

  it('entries without artifacts produce no frame chunks and keep their content hash', async () => {
    const plain = makeEntry();
    expect(buildEntryChunks(plain).some((c) => c.kind === 'frame')).toBe(false);
    const hashPlain = await computeEntryContentHash(plain);
    expect(await computeEntryContentHash({ ...plain, frameArtifacts: [] })).toBe(hashPlain);
    const withArt = await computeEntryContentHash({ ...plain, frameArtifacts: [art()] });
    expect(withArt).not.toBe(hashPlain);
    expect(await computeEntryContentHash({ ...plain, frameArtifacts: [art({ text: 'changed' })] })).not.toBe(withArt);
  });

  it('a re-index rebuilds the frame chunks from the entry (they survive)', () => {
    const entry = makeEntry({ frameArtifacts: [art()] });
    const first = buildEntryChunks(entry).filter((c) => c.kind === 'frame');
    const again = buildEntryChunks(structuredClone(entry)).filter((c) => c.kind === 'frame');
    expect(again).toEqual(first);
  });

  it('Ask the Library cites a frame hit as [Title @ MM:SS]', () => {
    const chunk = buildEntryChunks(makeEntry({ frameArtifacts: [art()] })).find((c) => c.kind === 'frame')!;
    const hit: RagSearchHit = { score: 1, vectorRank: 1, keywordRank: 1, chunk };
    const prompt = buildRagQuestionPrompt('what code is shown?', [hit]);
    expect(prompt).toContain('"Building a Vector Index" (Chan) @ 1:15');
    expect(prompt).toContain('youtu.be/vid12345678?t=75');
  });
});

describe('local Library search and prompt', () => {
  it('finds a video by text that was only on screen, at the frame time', () => {
    const entries = [makeEntry({ frameArtifacts: [art({ text: 'cosineInt8(a, b)', summary: 'Similarity function' })] })];
    const [hit] = searchKnowledgeBase(entries, 'cosineInt8');
    expect(hit?.bestTimestampSec).toBe(75);
  });

  it('lists frames in the local question prompt only when there are some', () => {
    expect(buildKbQuestionPrompt('q', [makeEntry()])).not.toContain('On screen (read from video frames)');
    const p = buildKbQuestionPrompt('q', [makeEntry({ frameArtifacts: [art()] })]);
    expect(p).toContain('On screen (read from video frames)');
    expect(p).toContain('[1:15] code: A TypeScript snippet');
  });
});

/** Base64 without Node Buffer (tests are type-checked with DOM libs only). */
function toBase64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
