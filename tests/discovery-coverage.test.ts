import { expect, it } from 'vitest';
import { buildBrief } from '../src/shared/discovery/brief';
import { comparisonSample, loadComparison, sourceFailures, withoutLecture } from '../src/shared/discovery/comparison';
import { openJournal } from '../src/shared/discovery/journal';

it.each(['lab', 'rel', 'bench'])('isolates an unreadable %s inbox and restores the original order', async missing => {
  const available = new Set<string>();
  const input = await loadComparison(2, 'dev', 'normal', async (_, original) => {
    if (original.feedId === missing) throw new Error('injected');
    available.add(original.feedId);
    return original;
  });
  expect(available.size).toBe(2);
  expect(sourceFailures(input)).toEqual([missing]);
  const brief = buildBrief(input);
  expect(brief.coverage).toBe('Incomplete');
  expect(brief.ranked.length).toBeGreaterThan(0);
  expect(brief.ranked.flatMap(s => s.members).some(m => m.feedId === missing)).toBe(false);
  expect(input.upstream?.some(m => m.feedId === missing)).toBe(false);
  await expect(openJournal(input)).rejects.toThrow('Invalid morning input');
  const recovered = await loadComparison(2, 'dev', 'normal', async (_, original) => original);
  expect(buildBrief(recovered)).toEqual(buildBrief(await comparisonSample(2, 'dev')));
});

it('keeps unavailable coverage distinct from an empty success with the same cutoff', async () => {
  const down = await loadComparison(1, 'dev', 'outage');
  const empty = await loadComparison(1, 'dev', 'empty');
  expect(buildBrief(down)).toMatchObject({ ranked: [], coverage: 'Incomplete' });
  expect(buildBrief(empty)).toMatchObject({ ranked: [], coverage: 'Current' });
  expect(sourceFailures(down)).toEqual(['bench', 'lab', 'rel']);
  expect(sourceFailures(empty)).toEqual([]);
  expect(down.now).toEqual(empty.now);
});

it('withdraws the lecture from both projections without replacing the scored morning', async () => {
  const input = await comparisonSample(2, 'dev');
  const before = structuredClone(input);
  const original = buildBrief(input);
  const versions = original.ranked.filter(s => s.lead.kind === 'video').map(s => s.lead.seq);
  expect(versions).toEqual([3, 4]);
  const projection = withoutLecture(input);
  expect(JSON.stringify(projection)).not.toMatch(/cmPilot0002|ran out of memory on the same GPU|full-lecture/);
  const result = buildBrief(projection);
  expect(result).toMatchObject({ coverage: 'Incomplete', pending: 0 });
  for (const order of [result.newest, result.ranked]) {
    expect(order.filter(s => s.lead.kind === 'video').map(s => s.lead.seq)).toEqual([3]);
  }
  expect(result.statuses.find(s => s.feedId === 'lab')).toMatchObject({ cursor: 4, coverage: 'Incomplete' });
  await expect(openJournal(projection)).rejects.toThrow('Invalid morning input');
  expect(input).toEqual(before);
  expect(buildBrief(input)).toEqual(original);
});

it('withdrawal never restores a missing source or bypasses a prior decision', async () => {
  const input = await comparisonSample(2, 'dev');
  const clip = buildBrief(input).ranked.find(s => s.lead.itemId === 'cmPilot0001')!.lead;
  const hidden = buildBrief({ ...withoutLecture(input), feedback: [{
    id: 'hide', spaceId: 'dev', watchId: input.watchId, action: 'known',
    feedId: clip.feedId, itemId: clip.itemId, revision: clip.revision,
  }] });
  expect(hidden.ranked.some(s => s.lead.kind === 'video')).toBe(false);
  const down = await loadComparison(2, 'dev', 'outage');
  expect(buildBrief(withoutLecture(down)).ranked).toEqual([]);
  const first = await comparisonSample(1, 'dev');
  expect(withoutLecture(first)).toEqual(first);
});
