import { afterEach, expect, it, vi } from 'vitest';
import { startPlaybackResume } from '../src/content/playback/resume';

function setup(reload = false) {
  vi.useFakeTimers();
  const video = Object.assign(new EventTarget(), { readyState: 1, duration: 300, currentTime: 0, ended: false });
  const doc = Object.assign(video, { querySelector: vi.fn((): object | null => null) });
  vi.stubGlobal('document', doc);
  vi.stubGlobal('window', Object.assign(new EventTarget(), { setInterval, clearInterval }));
  const state = { enabled: true, id: 'abcdefghijk' };
  const checkpoint = vi.fn(async (_id: string, _seconds?: number | null) => 78.5);
  const stop = startPlaybackResume({
    reload, player: () => video as unknown as HTMLVideoElement, enabled: () => state.enabled,
    videoId: () => state.id, checkpoint,
  });
  return { video: doc, state, checkpoint, stop };
}

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it('samples every five seconds, follows rewinds and skips unchanged positions', () => {
  const { video, checkpoint, state, stop } = setup();
  video.currentTime = 80;
  vi.advanceTimersByTime(4999);
  expect(checkpoint).not.toHaveBeenCalled();
  vi.advanceTimersByTime(5001);
  expect(checkpoint.mock.calls).toEqual([[state.id, 80]]);
  video.currentTime = 12;
  video.dispatchEvent(new Event('seeked'));
  expect(checkpoint).toHaveBeenLastCalledWith(state.id, 12);
  video.ended = true;
  video.dispatchEvent(new Event('ended'));
  expect(checkpoint).toHaveBeenLastCalledWith(state.id, null);
  stop();
  video.ended = false;
  vi.advanceTimersByTime(5000);
  expect(checkpoint).toHaveBeenCalledTimes(3);
});

it('waits out ads and missing metadata and seeks only once on reload', async () => {
  const { video } = setup(true);
  video.readyState = 0;
  await Promise.resolve();
  video.readyState = 1;
  video.querySelector.mockReturnValueOnce({});
  video.dispatchEvent(new Event('playing'));
  expect(video.currentTime).toBe(0);
  video.dispatchEvent(new Event('playing'));
  expect(video.currentTime).toBe(78.5);
  video.currentTime = 24;
  video.dispatchEvent(new Event('playing'));
  expect(video.currentTime).toBe(24);
});

it('cancels a late restore on navigation and clears the checkpoint when tracking is disabled', async () => {
  const { state, video, checkpoint } = setup(true);
  state.id = 'zyxwvutsrqp';
  await Promise.resolve();
  expect(video.currentTime).toBe(0);
  video.currentTime = 43;
  vi.advanceTimersByTime(5000);
  state.enabled = false;
  vi.advanceTimersByTime(10000);
  expect(checkpoint.mock.calls).toEqual([['abcdefghijk'], [state.id, 43], [state.id, null]]);
});
