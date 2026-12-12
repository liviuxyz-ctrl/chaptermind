import { syntheticParityFixture } from './parity';
import { createRetrieval, type Label } from './retrieval';

const labels: Label[] = [
  { queryId: 'exact', relevant: ['A-00'], contrary: [] },
  { queryId: 'paraphrase', relevant: ['A-00'], contrary: ['B-00'] },
  { queryId: 'negative', relevant: ['B-10'], contrary: [] },
  { queryId: 'punctuation', relevant: ['A-00'], contrary: ['B-00'] },
  { queryId: 'romanian', relevant: ['B-00'], contrary: [] },
  { queryId: 'no-match', relevant: [], contrary: [], noMatch: true },
];
const spaces = ['lab', 'other'];
const rounds = 10;
const limits = { maxP95: 100, maxCost: 0 };

interface Meter {
  nowMs(): number;
  rssBytes(): number;
}

function requireEvidence(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Error(reason);
}

export function summarizeSearch(ms: number[]) {
  requireEvidence(ms.length === rounds * labels.length * spaces.length &&
    Array.from(ms).every(n => Number.isFinite(n) && n > 0), 'incomplete_latency');
  const ordered = ms.slice().sort((a, b) => a - b);
  const rank = (p: number) => ordered[Math.ceil(p * ordered.length) - 1]!;
  return { samples: ms.length, p50: rank(0.5), p95: rank(0.95),
    throughput: 1000 * ms.length / ms.reduce((a, b) => a + b) };
}

// Recompute from returned IDs independently of the authority's quality gate.
export function checkRanking(queryId: string, ids: string[]) {
  const label = labels.find(l => l.queryId === queryId);
  requireEvidence(label && ids.length <= 5 && new Set(ids).size === ids.length, 'invalid_ranking');
  const recallAt5 = label.noMatch ? null :
    label.relevant.filter(id => ids.includes(id)).length / label.relevant.length;
  requireEvidence(label.noMatch ? !ids.length : recallAt5 === 1, 'recall_gate');
  requireEvidence(label.contrary.every(id => ids.includes(id)), 'contrary_gate');
  return { recallAt5, noMatch: !!label.noMatch, contraryFound: label.contrary.slice() };
}

export async function runRetrievalEvidence(meter: Meter) {
  const fixture = await syntheticParityFixture();
  const { reference, candidate, probes, manifest } = fixture;
  const queries = probes.filter(p => p.role === 'query');
  const documents = probes.filter(p => p.role === 'document');
  const index = await createRetrieval(fixture, spaces, labels, () => 0);
  const grants = spaces.map(index.grant);

  function replay(generation: number, fresh: boolean) {
    const start = meter.nowMs();
    let retries = 0;
    let rows = 0;
    for (const grant of grants) {
      let work = index.prepare(grant, generation, fresh);
      // Exercise exactly one rejected batch per full rebuild.
      if (fresh && grant === grants[0]) {
        work.batch.rows.pop();
        try {
          work.commit();
          throw new Error('incomplete_batch_accepted');
        } catch (error) {
          if (!(error instanceof Error) || error.message !== 'incomplete_batch') throw error;
          retries++;
          work = index.prepare(grant, generation, fresh);
        }
      }
      work.commit();
      rows += work.batch.rows.length;
    }
    const elapsedMs = meter.nowMs() - start;
    requireEvidence(Number.isFinite(elapsedMs) && elapsedMs > 0, 'missing_replay_time');
    return { generation, rows, elapsedMs, retries };
  }

  async function measure(generation: number, retries: number, edited: boolean) {
    const { build } = generation === manifest.generation ? reference : candidate;
    const durations = [];
    const observations = [];
    let memory = 0;
    for (let round = 0; round < rounds; round++) {
      for (const grant of grants) {
        for (const query of queries) {
          const start = meter.nowMs();
          const result = await index.measureSearch(grant, query.text, generation);
          durations.push(meter.nowMs() - start);
          const rss = meter.rssBytes();
          requireEvidence(Number.isSafeInteger(rss) && rss > 0, 'missing_memory');
          memory = Math.max(memory, rss);
          const { spaceId, watermark, hits } = result;
          requireEvidence(result.generation === generation && spaceId === grant.spaceId &&
            watermark === manifest.watermark + Number(edited), 'wrong_partition');
          for (const hit of hits) {
            const doc = documents.find(d => d.id === hit.id);
            requireEvidence(doc && !(edited && spaceId === 'other' && doc.id === 'A-10') &&
              hit.revision === (edited && spaceId === 'lab' && doc.id === 'A-00' ? 'corrected' : doc.revision),
            'stale_hit');
          }
          const quality = checkRanking(query.id, hits.map(h => h.id));
          if (!round) observations.push({ spaceId, watermark, queryId: query.id, language: query.language,
            hits: hits.map(({ id, revision }) => ({ id, revision })), ...quality });
        }
      }
    }
    // Only local capture lookups exist. The provider charge is zero by construction.
    const trial = { build: build.digest, ...summarizeSearch(durations), memory, retries, cost: 0 };
    return { generation, capture: build.reportId, trial, observations };
  }

  async function switchTo(target: number, edited: boolean) {
    const from = index.activeGeneration();
    const updates = edited ? [replay(from, false), replay(target, false)] : [replay(target, true)];
    const runs = [];
    for (const generation of [from, target]) {
      const retries = updates.filter(u => u.generation === generation).reduce((sum, u) => sum + u.retries, 0);
      runs.push(await measure(generation, retries, edited));
    }
    const decision = index.evaluate(target, { ...limits, trials: runs.map(r => r.trial) });
    requireEvidence(index.activeGeneration() === from && decision.productionEligible === false, 'unsafe_cutover');
    decision.approve();
    requireEvidence(index.activeGeneration() === target, 'cutover_failed');
    for (const grant of grants) {
      const result = await index.search(grant, queries.find(q => q.id === 'exact')!.text);
      const expected = runs[1]!.observations.find(o => o.spaceId === grant.spaceId && o.queryId === 'exact')!;
      requireEvidence(result.mode === 'dense' && result.generation === target &&
        JSON.stringify(result.hits.map(({ id, revision }) => ({ id, revision }))) === JSON.stringify(expected.hits),
      'serving_mismatch');
    }
    return { from, to: target, updates, runs };
  }

  const cutover = await switchTo(manifest.generation + 1, false);
  index.change(grants[0]!, 'A-00', { revision: 'corrected', text: documents.find(d => d.id === 'A-00')!.text });
  index.change(grants[1]!, 'A-10', null);
  const rollback = await switchTo(manifest.generation, true);
  return {
    scope: 'Synthetic Node capture replay only. No model or provider. Excludes electricity and hardware.',
    productionEligible: false as const, profile: manifest.profileDigest, limits,
    units: { p50: 'ms/search', p95: 'ms/search', memory: 'max sampled process RSS bytes',
      throughput: 'searches/second of timed calls', retries: 'repeated batches', cost: 'provider USD per run' },
    cutover, rollback, finalGeneration: index.activeGeneration(),
  };
}
