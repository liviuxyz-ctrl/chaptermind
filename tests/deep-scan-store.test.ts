import { describe, expect, it } from 'vitest';
import { sanitizeDeepScanSegments } from '../src/background/services/deep-scan-store';

describe('sanitizeDeepScanSegments', () => {
  it('preserves valid segments with disabled flags and sorts chronologically', () => {
    const out = sanitizeDeepScanSegments([
      {
        uuid: 'ai-2',
        category: 'filler',
        actionType: 'skip',
        startTime: 240,
        endTime: 280,
        description: 'Rambling recap',
        source: 'ai',
        disabled: true,
      },
      {
        uuid: 'ai-1',
        category: 'sponsor',
        actionType: 'skip',
        startTime: 60,
        endTime: 105,
        description: 'Ad read',
        source: 'ai',
      },
      // Invalid (end <= start) should be dropped
      { uuid: 'bad', category: 'filler', actionType: 'skip', startTime: 50, endTime: 40, source: 'ai' },
      { uuid: 'before', category: 'filler', actionType: 'skip', startTime: -5, endTime: -1, source: 'ai' },
    ]);

    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ uuid: 'ai-1', startTime: 60, endTime: 105, source: 'ai' });
    expect(out[0]!.disabled).toBeUndefined();
    expect(out[1]).toMatchObject({
      uuid: 'ai-2',
      startTime: 240,
      endTime: 280,
      source: 'ai',
      disabled: true,
    });
  });

  it('returns empty array on non-array input', () => {
    expect(sanitizeDeepScanSegments(null)).toEqual([]);
    expect(sanitizeDeepScanSegments({})).toEqual([]);
  });
});
