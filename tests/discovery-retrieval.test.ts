import { describe, expect, it } from 'vitest';
import { syntheticParityFixture } from '../src/shared/discovery/parity';
import { createRetrieval, type Label, type TrialBounds } from '../src/shared/discovery/retrieval';

// Frozen expectations for the toy coordinates. These are not human relevance judgments.
const labels: Label[] = [
  { queryId: 'exact', relevant: ['A-00'], contrary: [] },
  { queryId: 'paraphrase', relevant: ['A-00'], contrary: ['B-00'] },
  { queryId: 'negative', relevant: ['B-10'], contrary: [] },
  { queryId: 'punctuation', relevant: ['A-00'], contrary: ['B-00'] },
  { queryId: 'romanian', relevant: ['B-00'], contrary: [] },
  { queryId: 'no-match', relevant: [], contrary: [], noMatch: true },
];

const query = 'Short clip fits in 12 GB.';

async function setup(expected = labels) {
  const baseline = await syntheticParityFixture();
  let time = 0;
  const index = await createRetrieval(baseline, ['lab', 'other'], expected, () => time);
  const a = index.grant('lab');
  const b = index.grant('other');
  const trial: TrialBounds = {
    maxP95: 2, maxCost: 0,
    trials: [baseline.reference, baseline.candidate].map(c => ({
      build: c.build.digest, p50: 1, p95: 2, memory: 1, throughput: 1, retries: 0, cost: 0,
    })),
  };
  function stage() {
    const first = index.prepare(a, 8);
    const second = index.prepare(b, 8);
    second.commit();
    first.commit();
  }
  function promote() {
    stage();
    index.evaluate(8, trial).approve();
  }
  return { index, a, b, baseline, trial, stage, promote, advance: (ms: number) => { time += ms; } };
}

describe('CM-116 identity and scope', () => {
  it('rejects a matching length with the wrong model, tokenizer or unapproved build', async () => {
    const input = await syntheticParityFixture();
    for (const patch of [{ model: 'other-768' }, { tokenizerRevision: '0'.repeat(40) }, { pooling: 'mean' }]) {
      const bad = structuredClone(input);
      Object.assign(bad.candidate.profile, patch);
      await expect(createRetrieval(bad, ['lab'], labels, () => 0)).rejects.toThrow('incompatible_profile');
    }
    input.manifest.candidate.verified = false;
    await expect(createRetrieval(input, ['lab'], labels, () => 0)).rejects.toThrow('incompatible_profile');
  });

  it('refuses a capture failing measured parity even when its quantized bytes are self-consistent', async () => {
    const input = await syntheticParityFixture();
    const row = input.candidate.rows[0]!;
    row.vector[0] = -1;
    row.bytes[0] = -127;
    await expect(createRetrieval(input, ['lab'], labels, () => 0)).rejects.toThrow('parity_failed');
  });

  it('requires explicit labels, valid partitions and a named no-match control', async () => {
    const input = await syntheticParityFixture();
    await expect(createRetrieval(input, ['lab', 'lab'], labels, () => 0)).rejects.toThrow('invalid_partition');
    await expect(createRetrieval(input, ['all'], labels, () => 0)).rejects.toThrow('invalid_partition');
    await expect(setup(labels.slice(1))).rejects.toThrow('invalid_labels');
    const missing = structuredClone(labels);
    missing[0]!.relevant = [];
    await expect(setup(missing)).rejects.toThrow('invalid_labels');
  });

  it('pins inputs by value and refuses an equivalent-looking grant from a second authority', async () => {
    const { index, baseline, a } = await setup();
    const different = await setup();
    baseline.reference.rows[0]!.vector[0] = NaN;
    baseline.probes[0]!.text = 'Changed outside the index';
    const result = await index.search(a, query);
    expect(result.mode).toBe('dense');
    expect(result.hits.map(h => h.id)).toEqual(['A-00', 'A-10', 'A-20']);
    expect(result.hits[0]!.text).toContain('Short clip');
    expect(() => index.keyword(different.a, query)).toThrow('forbidden');
    await expect(index.search({ ...a }, query, { offline: true })).rejects.toThrow('forbidden');
  });

  it('falls back independently when a query has no capture or the producer is offline', async () => {
    const { index, a } = await setup();
    const offline = await index.search(a, query, { offline: true });
    expect(offline.mode).toBe('keyword-only');
    expect(offline.hits[0]!.id).toBe('A-00');
    expect(await index.search(a, 'lecture')).toMatchObject({ mode: 'keyword-only', hits: [{ id: 'B-00' }] });
    expect(index.keyword(a, 'lecture').map(row => row.id)).toEqual(['B-00']);
    expect((await index.search(a, 'Când înflorește teiul?')).hits).toEqual([]);
  });

  it.each([true, false])('rechecks grants and deletions between ranking and detail reads (offline %s)', async offline => {
    const { index, a, b } = await setup();
    const result = await index.search(a, query, { offline, afterRank: async () => index.change(a, 'A-00', null) });
    expect(result.hits.some(h => h.id === 'A-00')).toBe(false);
    expect(index.keyword(a, 'clip')).toEqual([]);
    expect(index.keyword(b, 'clip')).toHaveLength(1);
    index.prepare(a, 7).commit();
    expect((await index.search(a, query)).hits.some(h => h.id === 'A-00')).toBe(false);
    const revoked = index.search(b, query, { offline, afterRank: async () => index.revoke('other') });
    await expect(revoked).rejects.toThrow('forbidden');
    expect(() => index.keyword(b, 'clip')).toThrow('forbidden');
  });

  it('never borrows a vector captured for another chunk with the same text', async () => {
    const { index, a } = await setup();
    index.change(a, 'A-00', { revision: 'v2', text: 'One minute of audio.' });
    expect(() => index.prepare(a, 8)).toThrow('embedding_unavailable');
    expect(index.keyword(a, 'minute').map(h => h.id)).toEqual(['A-00', 'A-10']);
  });

  it('does not silently assign a new passage the old dense vector', async () => {
    const { index, a, b } = await setup();
    index.change(a, 'A-00', { revision: 'v2', text: 'Updated clip length' });
    expect(() => index.prepare(a, 7)).toThrow('embedding_unavailable');
    const changed = await index.search(a, 'Updated');
    expect(changed).toMatchObject({ mode: 'keyword-only', missing: ['A-00'], hits: [{ id: 'A-00', revision: 'v2' }] });
    expect((await index.search(b, query)).hits[0]?.revision).toBe('fixture-v1');
  });
});

describe('CM-110 isolated rebuild and rollback', () => {
  it.each(['authority', 'generation', 'spaceId', 'profile', 'producer', 'report', 'watermark', 'attempt', 'precision'])(
    'rejects a staged batch with the wrong %s', async field => {
      const { index, a, trial } = await setup();
      const work = index.prepare(a, 8);
      Object.assign(work.batch, { [field]: 'other' });
      expect(work.commit).toThrow('incompatible_profile');
      expect(() => index.evaluate(8, trial)).toThrow('incomplete_partition');
      expect(index.activeGeneration()).toBe(7);
    });

  it.each(['omit', 'duplicate', 'nonfinite', 'unverified', 'dimension', 'role', 'digest', 'revision'])(
    'rejects the whole batch after %s with no serving mutation', async fault => {
      const { index, a, b, trial } = await setup();
      const work = index.prepare(a, 8);
      const rows = work.batch.rows;
      const last = rows.at(-1)!;
      if (fault === 'omit') rows.pop();
      if (fault === 'duplicate') last.id = rows[0]!.id;
      if (fault === 'nonfinite') last.vector[0] = NaN;
      if (fault === 'unverified') last.vector[0] = 9;
      if (fault === 'dimension') last.vector.pop();
      if (fault === 'role') last.role = 'query';
      if (fault === 'digest') last.inputDigest = rows[0]!.inputDigest;
      if (fault === 'revision') last.revision = 'expired';
      expect(work.commit).toThrow();
      expect(work.commit).toThrow('stale_attempt');
      index.prepare(b, 8).commit();
      expect(() => index.evaluate(8, trial)).toThrow('incomplete_partition');
      expect((await index.search(a, query)).generation).toBe(7);
    });

  it('fences superseded attempts, revocation and mid-build deletion', async () => {
    const { index, a, b, trial } = await setup();
    const superseded = index.prepare(a, 8);
    const pending = index.prepare(a, 8);
    expect(superseded.commit).toThrow('stale_attempt');
    index.change(a, 'A-10', null);
    expect(pending.commit).toThrow('stale_attempt');
    expect(index.keyword(a, 'audio')).toEqual([]);
    const revoked = index.prepare(b, 8);
    index.revoke('other');
    expect(revoked.commit).toThrow('forbidden');
    expect(() => index.evaluate(8, trial)).toThrow();
  });

  it('keeps measurement reads isolated, current and dense-only', async () => {
    const { index, a, stage, trial, advance } = await setup();
    await expect(index.measureSearch(a, query, undefined as unknown as number)).rejects.toThrow('unknown_generation');
    await expect(index.measureSearch(a, query, 8)).rejects.toThrow('incomplete_partition');
    stage();
    expect((await index.measureSearch(a, query, 8)).generation).toBe(8);
    expect((await index.search(a, query)).generation).toBe(7);
    await expect(index.measureSearch({ ...a }, query, 8)).rejects.toThrow('forbidden');
    await expect(index.measureSearch(a, 'unknown', 8)).rejects.toThrow('incomplete_partition');
    index.evaluate(8, trial).approve();
    const pending = index.measureSearch(a, query, 7);
    advance(7 * 86400000);
    await expect(pending).rejects.toThrow('rollback_expired');
  });

  it.each(['p50', 'p95', 'memory', 'throughput', 'cost', 'retries'])(
    'blocks switching with missing %s evidence', async field => {
      const { index, stage, trial } = await setup();
      stage();
      Reflect.deleteProperty(trial.trials[1]!, field);
      expect(() => index.evaluate(8, trial)).toThrow('resource_gate');
      expect(index.activeGeneration()).toBe(7);
    });

  it('requires all partitions and explicit approval at unchanged watermarks', async () => {
    const { index, a, b, trial } = await setup();
    index.prepare(a, 8).commit();
    expect(() => index.evaluate(8, trial)).toThrow('incomplete_partition');
    index.prepare(b, 8).commit();
    const review = index.evaluate(8, trial);
    expect(review.productionEligible).toBe(false);
    expect(review.observations).toHaveLength(12);
    expect(review.observations.every(o => o.after.contrary && o.after.recall === 1)).toBe(true);
    expect(index.activeGeneration()).toBe(7);
    index.change(b, 'A-10', null);
    expect(review.approve).toThrow('stale_evaluation');
    expect(index.activeGeneration()).toBe(7);
  });

  it('keeps rollback and promotion closed without resource bounds or contrary evidence', async () => {
    const { index, trial, stage } = await setup();
    stage();
    for (const bounds of [{ ...trial, maxCost: NaN }, { ...trial, trials: [] }, { ...trial, maxP95: 1 }]) {
      expect(() => index.evaluate(8, bounds)).toThrow();
    }
    const bad = structuredClone(labels);
    bad[0]!.contrary = ['B-00'];
    const other = await setup(bad);
    other.stage();
    expect(() => other.index.evaluate(8, other.trial)).toThrow('quality_gate');
  });

  it('rejects a read spanning cutover, catches up both partitions and restores the edited revision', async () => {
    const { index, trial, stage, a, b } = await setup();
    stage();
    const late = index.prepare(a, 8, true);
    const review = index.evaluate(8, trial);
    await expect(index.search(a, query, { afterRank: async () => review.approve() })).rejects.toThrow('stale_read');
    expect(late.commit).toThrow('stale_attempt');
    expect((await index.search(b, query)).generation).toBe(8);
    index.change(a, 'A-00', { revision: 'corrected', text: '  Short clip fits in 12 GB.\r\n' });
    index.change(b, 'A-10', null);
    for (const s of [a, b]) index.prepare(s, 8).commit();
    expect(() => index.evaluate(7, trial)).toThrow('incomplete_partition');
    for (const s of [a, b]) index.prepare(s, 7).commit();
    const rollback = index.evaluate(7, trial);
    rollback.approve();
    expect((await index.search(a, query)).hits[0]).toMatchObject({ revision: 'corrected' });
    expect((await index.search(b, query)).hits.some(h => h.id === 'A-10')).toBe(false);
    expect(() => index.prepare(a, 8)).toThrow('unknown_generation');
  });

  it('requires a new snapshot after a log gap and uses keywords until verified restoration', async () => {
    const { index, trial, promote, a } = await setup();
    promote();
    index.change(a, 'B-20', null);
    index.prepare(a, 8).commit();
    index.compact(a);
    expect(() => index.prepare(a, 7)).toThrow('history_gap');
    expect((await index.search(a, query)).mode).toBe('keyword-only');
    expect(() => index.evaluate(7, trial)).toThrow('incomplete_partition');
    index.prepare(a, 7, true).commit();
    index.evaluate(7, trial).approve();
    expect((await index.search(a, query)).mode).toBe('dense');
  });

  it('expires the rollback window even after an evaluation was issued', async () => {
    const { index, trial, promote, advance } = await setup();
    promote();
    const rollback = index.evaluate(7, trial);
    advance(7 * 86400000);
    expect(rollback.approve).toThrow('rollback_expired');
    expect(index.activeGeneration()).toBe(8);
  });
});
