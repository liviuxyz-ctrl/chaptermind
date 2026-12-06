import { describe, expect, it } from 'vitest';
import {
  BRIDGE_LIMITS,
  validateIsolatedWorldMessage,
  validateMainWorldMessage,
} from '../src/shared/bridge-validate';

const goodMeta = {
  videoId: 'dQw4w9WgXcQ',
  url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
  title: 'A video',
  channelName: 'A channel',
  channelUrl: '',
  durationSec: 404,
  description: 'desc',
};

describe('S-2 stopgap: MAIN -> isolated message validation', () => {
  it('accepts a well-formed CHAPTERMIND_VIDEO_DATA and strips unknown fields', () => {
    const msg = validateMainWorldMessage({
      source: 'chaptermind-main',
      type: 'CHAPTERMIND_VIDEO_DATA',
      payload: {
        meta: { ...goodMeta, injected: '<script>' },
        youtubeChapters: [{ id: 'c1', title: 'Intro', startTime: 0, endTime: 60, source: 'youtube', extra: 1 }],
        heatmapPeaks: [{ startSec: 10, endSec: 20, intensity: 4 }],
        captionTracks: [{ baseUrl: 'x' }],
      },
    });
    expect(msg?.type).toBe('CHAPTERMIND_VIDEO_DATA');
    if (msg?.type !== 'CHAPTERMIND_VIDEO_DATA') return;
    expect(msg.payload.meta).toEqual(goodMeta);
    expect(msg.payload.youtubeChapters).toEqual([
      { id: 'c1', title: 'Intro', startTime: 0, endTime: 60, source: 'youtube' },
    ]);
    expect(msg.payload.heatmapPeaks[0]?.intensity).toBe(1);
  });

  it('accepts meta: null (MAIN world found no video yet)', () => {
    const msg = validateMainWorldMessage({
      source: 'chaptermind-main',
      type: 'CHAPTERMIND_VIDEO_DATA',
      payload: { meta: null, youtubeChapters: [], heatmapPeaks: [] },
    });
    expect(msg).not.toBeNull();
  });

  it('rejects wrong source, unknown type, and malformed payloads', () => {
    expect(validateMainWorldMessage(null)).toBeNull();
    expect(validateMainWorldMessage('CHAPTERMIND_VIDEO_DATA')).toBeNull();
    expect(validateMainWorldMessage({ source: 'evil', type: 'CHAPTERMIND_VIDEO_DATA', payload: {} })).toBeNull();
    expect(validateMainWorldMessage({ source: 'chaptermind-main', type: 'OTHER', payload: {} })).toBeNull();
    expect(validateMainWorldMessage({ source: 'chaptermind-main', type: 'CHAPTERMIND_VIDEO_DATA' })).toBeNull();
    // Bad meta: invalid video id / non-finite duration / missing title
    for (const meta of [
      { ...goodMeta, videoId: '../../x' },
      { ...goodMeta, durationSec: Number.NaN },
      { ...goodMeta, title: 42 },
    ]) {
      expect(
        validateMainWorldMessage({
          source: 'chaptermind-main',
          type: 'CHAPTERMIND_VIDEO_DATA',
          payload: { meta, youtubeChapters: [] },
        })
      ).toBeNull();
    }
    // Chapters that are not an array
    expect(
      validateMainWorldMessage({
        source: 'chaptermind-main',
        type: 'CHAPTERMIND_VIDEO_DATA',
        payload: { meta: goodMeta, youtubeChapters: 'nope' },
      })
    ).toBeNull();
  });

  it('validates transcript results: drops malformed cues, caps text and rejects oversized arrays', () => {
    const msg = validateMainWorldMessage({
      source: 'chaptermind-main',
      type: 'CHAPTERMIND_TRANSCRIPT_RESULT',
      payload: {
        videoId: 'dQw4w9WgXcQ',
        cues: [
          { startSec: 1, durationSec: 2, text: 'ok' },
          { startSec: -1, durationSec: 2, text: 'negative start' },
          { startSec: 3, durationSec: 2, text: { html: true } },
          { startSec: 4, durationSec: 2, text: 'x'.repeat(BRIDGE_LIMITS.maxCueTextChars + 100) },
        ],
        error: 'e'.repeat(2000),
      },
    });
    expect(msg?.type).toBe('CHAPTERMIND_TRANSCRIPT_RESULT');
    if (msg?.type !== 'CHAPTERMIND_TRANSCRIPT_RESULT') return;
    expect(msg.payload.cues).toHaveLength(2);
    expect(msg.payload.cues[1]?.text.length).toBe(BRIDGE_LIMITS.maxCueTextChars);
    expect(msg.payload.error?.length).toBe(BRIDGE_LIMITS.maxErrorChars);

    const tooMany = new Array(BRIDGE_LIMITS.maxCues + 1).fill({ startSec: 0, durationSec: 1, text: 'a' });
    expect(
      validateMainWorldMessage({
        source: 'chaptermind-main',
        type: 'CHAPTERMIND_TRANSCRIPT_RESULT',
        payload: { videoId: 'dQw4w9WgXcQ', cues: tooMany },
      })
    ).toBeNull();
    expect(
      validateMainWorldMessage({
        source: 'chaptermind-main',
        type: 'CHAPTERMIND_TRANSCRIPT_RESULT',
        payload: { videoId: 'not a video id!', cues: [] },
      })
    ).toBeNull();
  });
});

describe('S-2 stopgap: isolated -> MAIN message validation', () => {
  it('accepts the three known commands', () => {
    expect(validateIsolatedWorldMessage({ source: 'chaptermind-isolated', type: 'CHAPTERMIND_REQUEST_VIDEO_DATA' })).toEqual({
      type: 'CHAPTERMIND_REQUEST_VIDEO_DATA',
    });
    expect(
      validateIsolatedWorldMessage({
        source: 'chaptermind-isolated',
        type: 'CHAPTERMIND_FETCH_TRANSCRIPT',
        videoId: 'dQw4w9WgXcQ',
        forceRefresh: true,
      })
    ).toEqual({ type: 'CHAPTERMIND_FETCH_TRANSCRIPT', videoId: 'dQw4w9WgXcQ', forceRefresh: true });
    expect(
      validateIsolatedWorldMessage({ source: 'chaptermind-isolated', type: 'CHAPTERMIND_SEEK_TO', seconds: 12.5 })
    ).toEqual({ type: 'CHAPTERMIND_SEEK_TO', seconds: 12.5 });
  });

  it('rejects bad video ids, non-finite seeks and unknown types', () => {
    expect(
      validateIsolatedWorldMessage({
        source: 'chaptermind-isolated',
        type: 'CHAPTERMIND_FETCH_TRANSCRIPT',
        videoId: 'abc"><img>',
      })
    ).toBeNull();
    expect(
      validateIsolatedWorldMessage({ source: 'chaptermind-isolated', type: 'CHAPTERMIND_SEEK_TO', seconds: Number.POSITIVE_INFINITY })
    ).toBeNull();
    expect(
      validateIsolatedWorldMessage({ source: 'chaptermind-isolated', type: 'CHAPTERMIND_SEEK_TO', seconds: '10' })
    ).toBeNull();
    expect(validateIsolatedWorldMessage({ source: 'chaptermind-main', type: 'CHAPTERMIND_REQUEST_VIDEO_DATA' })).toBeNull();
    expect(validateIsolatedWorldMessage({ source: 'chaptermind-isolated', type: 'CHAPTERMIND_EVAL' })).toBeNull();
  });
});

describe('transcript result source (strong vs weak binding)', () => {
  const base = { source: 'chaptermind-main', type: 'CHAPTERMIND_TRANSCRIPT_RESULT' } as const;
  const cues = [{ startSec: 1, durationSec: 2, text: 'ok' }];

  it('passes a known source through', () => {
    for (const src of ['caption-track', 'dom-panel', 'dom-panel-replaced']) {
      const msg = validateMainWorldMessage({ ...base, payload: { videoId: 'dQw4w9WgXcQ', cues, source: src } });
      expect(msg?.type === 'CHAPTERMIND_TRANSCRIPT_RESULT' && msg.payload.source).toBe(src);
    }
  });

  it('drops a missing or unknown source (counts as weak)', () => {
    for (const src of [undefined, 'strong', 42, { kind: 'caption-track' }]) {
      const msg = validateMainWorldMessage({ ...base, payload: { videoId: 'dQw4w9WgXcQ', cues, source: src } });
      expect(msg?.type).toBe('CHAPTERMIND_TRANSCRIPT_RESULT');
      if (msg?.type !== 'CHAPTERMIND_TRANSCRIPT_RESULT') return;
      expect('source' in msg.payload).toBe(false);
    }
  });
});
