import { expect, it } from 'vitest';
import { buildBrief } from '../src/shared/discovery/brief';
import { comparisonSample, loadComparison, sourceFailures } from '../src/shared/discovery/comparison';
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
