import { describe, expect, it } from 'vitest';
import {
  computeWatchProgressUpdate,
  countByWatchStatus,
  effectiveWatchStatus,
  nextWatchStatus,
  normalizeWatchStatus,
} from '../src/shared/watch-status';

describe('Library watch triage & progress tracking', () => {
  it('normalizes unknown watch statuses to unwatched and cycles cleanly', () => {
    expect(normalizeWatchStatus('want')).toBe('want');
    expect(normalizeWatchStatus('tldr_only')).toBe('tldr_only');
    expect(normalizeWatchStatus('bogus')).toBe('unwatched');
    expect(nextWatchStatus('unwatched')).toBe('want');
    expect(nextWatchStatus('want')).toBe('watched');
    expect(nextWatchStatus('watched')).toBe('tldr_only');
    expect(nextWatchStatus('tldr_only')).toBe('unwatched');
  });

  it('auto-marks Watched at >= 80% without overriding explicit tldr_only', () => {
    const base = { watchStatus: 'want' as const, watchedSec: 0, watchedPercent: 0, durationSec: 1000 };
    const mid = computeWatchProgressUpdate(base, 350, 1000);
    expect(mid.changed).toBe(true);
    expect(mid.watchedPercent).toBe(35);
    expect(mid.watchStatus).toBe('want');

    // Tiny delta (<5%) does not trigger unnecessary writes
    const tiny = computeWatchProgressUpdate(
      { watchStatus: 'want', watchedSec: 350, watchedPercent: 35, durationSec: 1000 },
      360,
      1000
    );
    expect(tiny.changed).toBe(false);

    // Crossing 80% auto-flips to watched
    const done = computeWatchProgressUpdate(
      { watchStatus: 'want', watchedSec: 350, watchedPercent: 35, durationSec: 1000 },
      810,
      1000
    );
    expect(done.changed).toBe(true);
    expect(done.watchedPercent).toBe(81);
    expect(done.watchStatus).toBe('watched');

    // Explicit tldr_only is preserved
    const tldr = computeWatchProgressUpdate(
      { watchStatus: 'tldr_only', watchedSec: 0, watchedPercent: 0, durationSec: 1000 },
      900,
      1000
    );
    expect(tldr.watchStatus).toBe('tldr_only');
  });

  it('counts entries accurately across all 4 watch states', () => {
    const entries = [
      { watchStatus: undefined, watchedPercent: 0 },
      { watchStatus: 'want' as const },
      { watchStatus: 'watched' as const },
      { watchStatus: 'tldr_only' as const },
      { watchStatus: undefined, watchedPercent: 85 },
    ];
    expect(effectiveWatchStatus(entries[4]!)).toBe('watched');
    expect(countByWatchStatus(entries)).toEqual({
      all: 5,
      want: 1,
      unwatched: 1,
      watched: 2,
      tldr_only: 1,
    });
  });
});
