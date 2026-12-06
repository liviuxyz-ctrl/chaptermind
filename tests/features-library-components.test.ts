/** Pure helpers behind the F3 / F5 panel components (no DOM environment in this test suite). */
import { describe, expect, it } from 'vitest';
import { DIGEST_PRESET_OPTIONS, digestSummaryText, parseDigestReply } from '../src/sidepanel/components/digest-view';
import { clipItemLabel, moveAvailability } from '../src/sidepanel/components/clip-collections';
import { buildDigest } from '../src/shared/digest';

describe('digest-view helpers', () => {
  it('offers the three presets in order', () => {
    expect(DIGEST_PRESET_OPTIONS.map((o) => o.value)).toEqual(['this_week', 'last_week', 'last_30_days']);
  });
  it('parseDigestReply narrows good replies and surfaces errors', () => {
    const digest = buildDigest([], { from: 0, to: 10 });
    const good = { ok: true, digest, markdown: '# x\n', filename: 'a.md' };
    expect(parseDigestReply(good)).toBe(good);
    expect(parseDigestReply({ ok: false, error: 'nope' })).toEqual({ ok: false, error: 'nope' });
    expect(parseDigestReply(undefined)).toEqual({ ok: false, error: 'Could not build the digest.' });
    expect(parseDigestReply({ ok: true })).toMatchObject({ ok: false });
  });
  it('digestSummaryText', () => {
    const d = buildDigest([], { from: 0, to: 10 });
    expect(digestSummaryText(d)).toBe('0 videos · 0 new entities');
    expect(digestSummaryText({ ...d, totals: { videos: 1, minutesSaved: 4, newEntities: 1 } })).toBe(
      '1 video · 4 min skipped · 1 new entity'
    );
  });
});

describe('clip-collections helpers', () => {
  it('moveAvailability', () => {
    expect(moveAvailability(0, 3)).toEqual({ up: false, down: true });
    expect(moveAvailability(1, 3)).toEqual({ up: true, down: true });
    expect(moveAvailability(2, 3)).toEqual({ up: true, down: false });
    expect(moveAvailability(0, 1)).toEqual({ up: false, down: false });
  });
  it('clipItemLabel', () => {
    expect(clipItemLabel({ videoId: 'abc', startSec: 65 }, 'Talk')).toBe('Talk @ 1:05');
    expect(clipItemLabel({ videoId: 'abc', startSec: 5, endSec: 3600 })).toBe('abc @ 0:05–1:00:00');
  });
});
