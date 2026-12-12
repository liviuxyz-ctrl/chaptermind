import { describe, expect, it } from 'vitest';
import { checkRanking, runRetrievalEvidence, summarizeSearch } from '../src/shared/discovery/retrieval-evidence';

function meter(step = 2) {
  let time = 0;
  let bytes = 1000;
  return { nowMs: () => time += step, rssBytes: () => ++bytes };
}

describe('CM-116 measured offline replay', () => {
  it('uses nearest ranks and counts only timed calls for throughput', () => {
    const ms = Array.from({ length: 120 }, (_, i) => 120 - i);
    expect(summarizeSearch(ms)).toEqual({ samples: 120, p50: 60, p95: 114, throughput: 120000 / 7260 });
    for (const bad of [ms.slice(1), ms.map(n => n === 5 ? NaN : n), Array(120).fill(0)]) {
      expect(() => summarizeSearch(bad)).toThrow('incomplete_latency');
    }
  });

  it('rejects shared ranking mistakes even if both captures agree', () => {
    expect(() => checkRanking('paraphrase', ['B-00'])).toThrow('recall_gate');
    expect(() => checkRanking('paraphrase', ['A-00'])).toThrow('contrary_gate');
    expect(() => checkRanking('no-match', ['A-00'])).toThrow('recall_gate');
    expect(() => checkRanking('unknown', [])).toThrow('invalid_ranking');
  });

  it('measures each paired build again after changes and restores the edited partitions', async () => {
    const report = await runRetrievalEvidence(meter());
    expect(report.productionEligible).toBe(false);
    expect(report.finalGeneration).toBe(7);
    expect(report.cutover.updates).toEqual([{ generation: 8, rows: 12, retries: 1, elapsedMs: 2 }]);
    expect(report.rollback.updates.map(u => [u.generation, u.rows])).toEqual([[8, 1], [7, 1]]);
    const runs = [...report.cutover.runs, ...report.rollback.runs];
    expect(runs.map(r => r.capture)).toEqual(['mock-reference', 'mock-candidate', 'mock-candidate', 'mock-reference']);
    for (const [i, run] of runs.entries()) {
      expect(run.trial).toMatchObject({ samples: 120, p50: 2, p95: 2, throughput: 500,
        memory: 1000 + (i + 1) * 120, cost: 0, retries: Number(i === 1) });
      expect(run.observations).toHaveLength(12);
      expect(run.observations.filter(o => o.language === 'ro')).toHaveLength(4);
      expect(run.observations.filter(o => o.contraryFound.includes('B-00'))).toHaveLength(4);
      const exact = run.observations.filter(o => o.queryId === 'exact');
      expect(exact[0]!.hits[0]).toEqual({ id: 'A-00', revision: i < 2 ? 'fixture-v1' : 'corrected' });
      expect(exact[1]!.hits.some(h => h.id === 'A-10')).toBe(i < 2);
    }
  });

  it('fails closed on a missing sample in the second build or a measured p95 above the limit', async () => {
    let calls = 0;
    await expect(runRetrievalEvidence({ ...meter(), rssBytes: () => ++calls === 150 ? NaN : 42 }))
      .rejects.toThrow('missing_memory');
    await expect(runRetrievalEvidence(meter(101))).rejects.toThrow('resource_gate');
    await expect(runRetrievalEvidence(meter(0))).rejects.toThrow('missing_replay_time');
  });
});
