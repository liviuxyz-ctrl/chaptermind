/**
 * Crisp Voice / Silence Boost build an AudioContext graph on the page's <video>. When the video's
 * audio is already routed by another script, createMediaElementSource throws. Every later call
 * (each timeupdate, every 80 ms in Silence Boost) used to create one more AudioContext and never
 * close it: running contexts are not garbage-collected, so they piled up without bound.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

class FakeParam {
  value = 0;
  setTargetAtTime() {}
}
class FakeNode {
  frequency = new FakeParam();
  Q = new FakeParam();
  gain = new FakeParam();
  threshold = new FakeParam();
  knee = new FakeParam();
  ratio = new FakeParam();
  attack = new FakeParam();
  release = new FakeParam();
  type = '';
  fftSize = 1024;
  smoothingTimeConstant = 0;
  connect() {}
  getFloatTimeDomainData(buf: Float32Array) {
    buf.fill(0.1);
  }
}

let created = 0;
let closed = 0;
let sourceFails = true;

class FakeAudioContext {
  state = 'running';
  currentTime = 0;
  destination = {};
  constructor() {
    created += 1;
  }
  createMediaElementSource() {
    if (sourceFails) throw new Error('InvalidStateError: HTMLMediaElement already connected previously to a different MediaElementSourceNode.');
    return new FakeNode();
  }
  createAnalyser() {
    return new FakeNode();
  }
  createBiquadFilter() {
    return new FakeNode();
  }
  createDynamicsCompressor() {
    return new FakeNode();
  }
  createGain() {
    return new FakeNode();
  }
  resume() {
    return Promise.resolve();
  }
  close() {
    closed += 1;
    return Promise.resolve();
  }
}

async function load() {
  vi.resetModules();
  return import('../src/content/voice-enhancer');
}

describe('voice enhancer audio graph', () => {
  beforeEach(() => {
    created = 0;
    closed = 0;
    sourceFails = true;
    vi.stubGlobal('window', { AudioContext: FakeAudioContext });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('a video whose audio cannot be routed costs one AudioContext, closed at once, not one per call', async () => {
    const { syncCrispVoice, measureAudioRmsDb } = await load();
    const video = {} as HTMLVideoElement;
    // ~1 minute of Silence Boost (80 ms loop) plus Crisp Voice on every timeupdate.
    for (let i = 0; i < 750; i++) expect(measureAudioRmsDb(video)).toBeNull();
    for (let i = 0; i < 240; i++) expect(syncCrispVoice(video, true, 1.5)).toBe(false);
    expect(created).toBe(1);
    expect(closed).toBe(1);
  });

  it('a working video builds its graph once and reuses it', async () => {
    sourceFails = false;
    const { syncCrispVoice, measureAudioRmsDb } = await load();
    const video = {} as HTMLVideoElement;
    for (let i = 0; i < 50; i++) {
      expect(syncCrispVoice(video, true, 2)).toBe(true);
      expect(measureAudioRmsDb(video)).toBeTypeOf('number');
    }
    expect(created).toBe(1);
    expect(closed).toBe(0);
  });

  it('a failure on one video does not block another video', async () => {
    const { measureAudioRmsDb } = await load();
    measureAudioRmsDb({} as HTMLVideoElement);
    sourceFails = false;
    expect(measureAudioRmsDb({} as HTMLVideoElement)).toBeTypeOf('number');
    expect(created).toBe(2);
  });
});
