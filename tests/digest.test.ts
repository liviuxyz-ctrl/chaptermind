import { describe, expect, it } from 'vitest';
import {
  DIGEST_LIMITS,
  UNCATEGORIZED,
  buildDigest,
  digestFilename,
  formatLocalDate,
  isDigestPreset,
  renderDigestMarkdown,
  resolveDigestPeriod,
  startOfLocalWeek,
} from '../src/shared/digest';
import { escapeMarkdownInline } from '../src/shared/markdown-escape';
import { buildYouTubeTimestampUrl, formatTimestampLabel } from '../src/shared/youtube-url';
import type { KnowledgeEntry } from '../src/shared/types';

const local = (y: number, m: number, d: number, h = 12, min = 0) => new Date(y, m - 1, d, h, min).getTime();

let n = 0;
function entry(o: Partial<KnowledgeEntry> = {}): KnowledgeEntry {
  n += 1;
  const id = o.videoId ?? `vid${String(n).padStart(8, '0')}`;
  return {
    videoId: id,
    url: `https://www.youtube.com/watch?v=${id}`,
    title: `Video ${n}`,
    channelName: 'Chan',
    channelUrl: '',
    durationSec: 600,
    savedAt: local(2026, 12, 2),
    updatedAt: 0,
    aiProviderUsed: 't',
    tldr: 'tl;dr',
    chapters: [],
    aiSponsors: [],
    sponsorBlockCount: 0,
    sponsorTimeStrippedSec: 0,
    keyTakeaways: [],
    entities: [],
    tags: [],
    cleanedTranscript: [],
    ...o,
  };
}

// 2026-12-02 is a Wednesday.
const WED = local(2026, 12, 2, 15);

describe('week boundaries (local time)', () => {
  it('Monday start by default', () => {
    const s = startOfLocalWeek(WED);
    expect(formatLocalDate(s.getTime())).toBe('2026-11-30');
    expect(s.getHours()).toBe(0);
  });
  it('configurable week start (Sunday, Wednesday)', () => {
    expect(formatLocalDate(startOfLocalWeek(WED, 0).getTime())).toBe('2026-11-29');
    expect(formatLocalDate(startOfLocalWeek(WED, 3).getTime())).toBe('2026-12-02');
  });
  it('invalid week start falls back to Monday', () => {
    expect(formatLocalDate(startOfLocalWeek(WED, 9).getTime())).toBe('2026-11-30');
  });
  it('the start day itself at 00:00 belongs to the new week', () => {
    const mon = local(2026, 11, 30, 0, 0);
    expect(formatLocalDate(startOfLocalWeek(mon).getTime())).toBe('2026-11-30');
    const sunLate = local(2026, 11, 29, 23, 59);
    expect(formatLocalDate(startOfLocalWeek(sunLate).getTime())).toBe('2026-11-23');
  });
  it('presets', () => {
    const tw = resolveDigestPeriod('this_week', WED);
    expect(formatLocalDate(tw.from)).toBe('2026-11-30');
    expect(formatLocalDate(tw.to)).toBe('2026-12-07');
    expect(tw.label).toBe('2026-11-30 to 2026-12-06');
    const lw = resolveDigestPeriod('last_week', WED);
    expect(formatLocalDate(lw.from)).toBe('2026-11-23');
    expect(lw.to).toBe(tw.from);
    const l30 = resolveDigestPeriod('last_30_days', WED);
    expect(formatLocalDate(l30.to)).toBe('2026-12-03');
    expect(formatLocalDate(l30.from)).toBe('2026-11-03');
    expect(isDigestPreset('last_week')).toBe(true);
    expect(isDigestPreset('yesterday')).toBe(false);
  });
});

describe('buildDigest', () => {
  const p = resolveDigestPeriod('this_week', WED);

  it('empty week', () => {
    const d = buildDigest([], { from: p.from, to: p.to });
    expect(d.totals).toEqual({ videos: 0, minutesSaved: 0, newEntities: 0 });
    expect(d.groups).toEqual([]);
    expect(renderDigestMarkdown(d)).toContain('_Nothing was saved in this period._');
  });

  it('period edges: from inclusive, to exclusive; trashed excluded', () => {
    const atFrom = entry({ savedAt: p.from, title: 'at-from' });
    const beforeFrom = entry({ savedAt: p.from - 1, title: 'before' });
    const atTo = entry({ savedAt: p.to, title: 'at-to' });
    const lastMs = entry({ savedAt: p.to - 1, title: 'last-ms' });
    const trashed = entry({ savedAt: p.from + 1000, title: 'trashed', trashedAt: 5 });
    const d = buildDigest([atFrom, beforeFrom, atTo, lastMs, trashed], { from: p.from, to: p.to });
    const titles = d.groups.flatMap((g) => g.entries.map((e) => e.title)).sort();
    expect(titles).toEqual(['at-from', 'last-ms']);
    expect(d.totals.videos).toBe(2);
  });

  it('groups by category in preferred order, others alphabetical, Uncategorized last', () => {
    const es = [
      entry({ category: 'Zeta' }),
      entry({}),
      entry({ category: 'Alpha' }),
      entry({ category: 'Learning' }),
      entry({ category: ' Work / Sub ' }),
    ];
    const d = buildDigest(es, { from: p.from, to: p.to, categories: ['Learning', 'Work / Sub'] });
    expect(d.groups.map((g) => g.category)).toEqual(['Learning', 'Work / Sub', 'Alpha', 'Zeta', UNCATEGORIZED]);
  });

  it('entries newest first; ordering is stable regardless of input order', () => {
    const a = entry({ videoId: 'aaaaaaaaaaa', savedAt: p.from + 10 });
    const b = entry({ videoId: 'bbbbbbbbbbb', savedAt: p.from + 10 });
    const c = entry({ videoId: 'ccccccccccc', savedAt: p.from + 20 });
    const d1 = buildDigest([a, b, c], { from: p.from, to: p.to });
    const d2 = buildDigest([c, b, a], { from: p.from, to: p.to });
    expect(d1).toEqual(d2);
    expect(d1.groups[0]!.entries.map((e) => e.videoId)).toEqual(['ccccccccccc', 'bbbbbbbbbbb', 'aaaaaaaaaaa']);
  });

  it('top takeaways bounded with timestamped urls; minutes saved summed', () => {
    const e = entry({
      videoId: 'dQw4w9WgXcQ',
      sponsorTimeStrippedSec: 150,
      keyTakeaways: [1, 2, 3, 4, 5].map((i) => ({ text: `t${i}`, timestampSec: i * 61.7 })),
    });
    const e2 = entry({ sponsorTimeStrippedSec: 30 });
    const d = buildDigest([e, e2], { from: p.from, to: p.to });
    const de = d.groups[0]!.entries.find((x) => x.videoId === 'dQw4w9WgXcQ')!;
    expect(de.topTakeaways).toHaveLength(DIGEST_LIMITS.takeawaysPerEntry);
    expect(de.topTakeaways[0]).toEqual({ text: 't1', sec: 61, url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=61s' });
    expect(de.url).toBe('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    expect(d.totals.minutesSaved).toBe(3);
  });

  it('caps the number of entries and flags truncation', () => {
    const es = Array.from({ length: DIGEST_LIMITS.entries + 5 }, (_, i) => entry({ savedAt: p.from + i }));
    const d = buildDigest(es, { from: p.from, to: p.to });
    expect(d.truncated).toBe(true);
    expect(d.totals.videos).toBe(DIGEST_LIMITS.entries + 5);
    expect(d.groups.reduce((s, g) => s + g.entries.length, 0)).toBe(DIGEST_LIMITS.entries);
  });

  it('new entities vs possible updates (case-insensitive, trashed earlier saves ignored)', () => {
    const old = entry({
      title: 'Old',
      savedAt: p.from - 86_400_000 * 3,
      entities: [{ name: 'Claude', type: 'model', note: '', timestampSec: 0 }],
    });
    const oldTrashed = entry({
      title: 'Gone',
      savedAt: p.from - 1000,
      trashedAt: 1,
      entities: [{ name: 'Vitest', type: 'tool', note: '', timestampSec: 0 }],
    });
    const cur = entry({
      title: 'New',
      savedAt: p.from + 5000,
      entities: [
        { name: 'claude ', type: 'model', note: '', timestampSec: 0 },
        { name: 'Vitest', type: 'tool', note: '', timestampSec: 0 },
        { name: 'beta', type: 'concept', note: '', timestampSec: 0 },
      ],
    });
    const d = buildDigest([cur, oldTrashed, old], { from: p.from, to: p.to });
    expect(d.newEntities.map((x) => x.name)).toEqual(['beta', 'Vitest']);
    expect(d.newEntities[0]!.firstSeenIn).toBe('New');
    expect(d.totals.newEntities).toBe(2);
    expect(d.possibleUpdates).toEqual([
      {
        entity: 'claude',
        earlier: { title: 'Old', date: formatLocalDate(old.savedAt) },
        later: { title: 'New', date: formatLocalDate(cur.savedAt) },
      },
    ]);
  });

  it('caps new entities', () => {
    const e = entry({
      entities: Array.from({ length: 50 }, (_, i) => ({ name: `E${String(i).padStart(2, '0')}`, type: 'tool' as const, note: '', timestampSec: 0 })),
    });
    const d = buildDigest([e], { from: p.from, to: p.to });
    expect(d.newEntities).toHaveLength(DIGEST_LIMITS.newEntities);
    expect(d.totals.newEntities).toBe(50);
  });

  it('invalid ranges produce an empty digest instead of throwing', () => {
    const d = buildDigest([entry()], { from: p.to, to: p.from });
    expect(d.totals.videos).toBe(0);
  });
});

describe('renderDigestMarkdown', () => {
  const p = resolveDigestPeriod('this_week', WED);

  it('renders headings, links, takeaways and sections', () => {
    const old = entry({ title: 'Old', savedAt: p.from - 10, entities: [{ name: 'GPT', type: 'model', note: '', timestampSec: 0 }] });
    const e = entry({
      videoId: 'dQw4w9WgXcQ',
      title: 'Great talk',
      category: 'Learning',
      sponsorTimeStrippedSec: 120,
      keyTakeaways: [{ text: 'Point one', timestampSec: 75 }],
      entities: [
        { name: 'GPT', type: 'model', note: '', timestampSec: 0 },
        { name: 'Rust', type: 'concept', note: '', timestampSec: 0 },
      ],
    });
    const d = buildDigest([e, old], { from: p.from, to: p.to, preset: 'this_week', label: p.label });
    const md = renderDigestMarkdown(d);
    expect(md).toContain('# ChapterMind digest: 2026-11-30 to 2026-12-06');
    expect(md).toContain('1 video saved · 2 min of sponsors/filler skipped · 1 new entity');
    expect(md).toContain('## Learning (1)');
    expect(md).toContain('### [Great talk](https://www.youtube.com/watch?v=dQw4w9WgXcQ) (Chan)');
    expect(md).toContain('- [1:15](https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=75s) Point one');
    expect(md).toContain('## New this period');
    expect(md).toContain('**Rust** (concept), first seen in Great talk');
    expect(md).toContain('## May update earlier saves');
    expect(md.endsWith('\n')).toBe(true);
    expect(digestFilename(d)).toBe('chaptermind-digest-2026-11-30.md');
  });

  it('escapes saved text so it cannot inject links, headings or HTML', () => {
    const e = entry({
      videoId: 'dQw4w9WgXcQ',
      title: '](https://evil.example) [click',
      tldr: 'line\n# Heading\n<img src=x onerror=alert(1)>',
      keyTakeaways: [{ text: '![x](https://evil.example/a.png) see www.evil.example', timestampSec: 1 }],
    });
    const md = renderDigestMarkdown(buildDigest([e], { from: p.from, to: p.to }));
    expect(md).not.toMatch(/\]\(https:\/\/evil/);
    expect(md).not.toMatch(/^# Heading/m);
    expect(md).not.toMatch(/(^|[^\\])<img/);
    expect(md).toContain('\\<img');
    expect(md).not.toContain('www.evil');
    expect(md).toContain('\\]\\(https\\://evil.example\\) \\[click');
  });

  it('entries with a non-YouTube id render without links', () => {
    const e = entry({ videoId: 'bad', title: 'No link', keyTakeaways: [{ text: 'x', timestampSec: 5 }] });
    const md = renderDigestMarkdown(buildDigest([e], { from: p.from, to: p.to }));
    expect(md).toContain('### No link');
    expect(md).toContain('- 0:05 x');
  });
});

describe('helpers', () => {
  it('escapeMarkdownInline', () => {
    expect(escapeMarkdownInline('a*b_c`d')).toBe('a\\*b\\_c\\`d');
    expect(escapeMarkdownInline('1. item')).toBe('1\\. item');
    expect(escapeMarkdownInline('x y\r\nz')).toBe('x y z');
    expect(escapeMarkdownInline(null)).toBe('');
    expect(escapeMarkdownInline('abcdef', 4)).toBe('abc…');
  });
  it('youtube url helpers', () => {
    expect(buildYouTubeTimestampUrl('dQw4w9WgXcQ', 90.9)).toBe('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=90s');
    expect(buildYouTubeTimestampUrl('dQw4w9WgXcQ', -4)).toBe('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    expect(buildYouTubeTimestampUrl('javascript:alert(1)', 3)).toBe('');
    expect(formatTimestampLabel(3725)).toBe('1:02:05');
    expect(formatTimestampLabel(65)).toBe('1:05');
  });
});
