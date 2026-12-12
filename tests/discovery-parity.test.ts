import { describe, expect, it } from 'vitest';
import { BGE_QUERY_PREFIX, cosineInt8 } from '../src/shared/discovery/vectors';
import {
  checkedBytes, compareParity, prepareInput, profileDigest, runParityDrill, syntheticParityFixture,
  type Capture,
} from '../src/shared/discovery/parity';

type Fixture = Awaited<ReturnType<typeof syntheticParityFixture>>;
const evaluate = (f: Fixture) => compareParity(f.manifest, f.probes, f.reference, f.candidate);
const vector = (...coordinates: number[]) => [...coordinates, ...Array<number>(768 - coordinates.length).fill(0)];
function replace(capture: Capture, id: string, coordinates: number[]) {
  const row = capture.rows.find(r => r.id === id)!;
  row.vector = vector(...coordinates);
  row.bytes = [...checkedBytes(row.vector)];
}

describe('CM-116 exact encoder bytes', () => {
  it('uses the document fallback without trimming, normalizing or prefixing', () => {
    const raw = '  Început\r\n café  ';
    expect(prepareInput('document', raw, '')).toBe(raw);
    expect(prepareInput('document', 'fallback', raw)).toBe(raw);
    expect(prepareInput('document', 'fallback', '  ')).toBe('  ');
    expect(prepareInput('document', raw.normalize('NFD'))).not.toBe(raw);
    expect(prepareInput('document', raw.replace('\r\n', '\n'))).not.toBe(raw);
  });

  it('trims before clipping a query and prepends exactly one instruction', () => {
    const prefix = 'Represent this sentence for searching relevant passages: ';
    expect(BGE_QUERY_PREFIX).toBe(prefix);
    expect(prepareInput('query', '  \tșcoală \r\n')).toBe(prefix + 'școală');
    expect(prepareInput('query', ' ' + 'x'.repeat(2001))).toBe(prefix + 'x'.repeat(2000));
    expect(() => prepareInput('query', prefix + 'test')).toThrow('duplicate_prefix');
    expect(() => prepareInput('query', '   ')).toThrow('invalid_text');
  });

  it('uses UTF-16 boundaries and rejects isolated surrogates instead of encoding replacements', () => {
    for (const role of ['query', 'document'] as const) {
      expect(prepareInput(role, 'x'.repeat(1998) + '🌿y').endsWith('🌿')).toBe(true);
      for (const text of ['x'.repeat(1999) + '🌿', '\ud800', 'text\udc00']) {
        expect(() => prepareInput(role, text)).toThrow('invalid_text');
      }
    }
  });

  it('checks captured hashes against independently supplied inputs even when both builds agree', async () => {
    const f = await syntheticParityFixture();
    f.probes[0]!.text = f.probes[0]!.text.replace('\r\n', '\n');
    await expect(evaluate(f)).rejects.toThrow('input_mismatch');
    const g = await syntheticParityFixture();
    g.probes.find(p => p.language === 'ro')!.text = 'Înregistrarea încape în memorie?'.normalize('NFD');
    await expect(evaluate(g)).rejects.toThrow('input_mismatch');
    const h = await syntheticParityFixture();
    h.candidate.rows[6]!.inputDigest = h.candidate.rows[0]!.inputDigest;
    await expect(evaluate(h)).rejects.toThrow('input_mismatch');
  });
});

describe('CM-116 signed-byte checks', () => {
  it('matches hand-calculated positive and negative bytes and cosine', () => {
    const pos = checkedBytes(vector(3, 4));
    const neg = checkedBytes(vector(-3, -4));
    expect([...pos.slice(0, 2)]).toEqual([76, 102]);
    expect([...neg.slice(0, 2)]).toEqual([-76, -102]);
    expect(cosineInt8(pos, pos)).toBeCloseTo(1, 14);
    expect(cosineInt8(pos, neg)).toBeCloseTo(-1, 14);
    expect(checkedBytes(vector(-1))[0]).toBe(-127);
  });

  it('refuses zero, NaN, infinity, overflow, sparse and wrong-length input', () => {
    for (const raw of [vector(), vector(NaN), vector(Infinity), vector(Number.MAX_VALUE),
      new Array<number>(768), vector(1).slice(1), [...vector(1), 0]]) {
      expect(() => checkedBytes(raw)).toThrow('invalid_vector');
    }
  });

  it('rejects a flipped stored sign even with a valid float vector', async () => {
    const f = await syntheticParityFixture();
    f.candidate.rows[0]!.bytes[0] = -127;
    await expect(evaluate(f)).rejects.toThrow('quantization_mismatch');
  });
});

describe('CM-110 and CM-116 generation, identity and provenance', () => {
  it('pins model and tokenizer artifacts and fails closed on missing identity or stale encoder settings', async () => {
    const f = await syntheticParityFixture();
    expect(await profileDigest(f.reference.profile)).toBe(f.manifest.profileDigest);
    for (const patch of [
      { model: 'Other/also-768' }, { modelRevision: '' }, { tokenizerRevision: 'previous' },
      { weightsDigest: 'a'.repeat(64) }, { tokenizerDigest: 'b'.repeat(64) }, { pooling: 'mean' },
      { textFormat: 'future' }, { chunker: 'other' }, { specialTokens: '' }, { attentionMask: 'altered' },
      { maxTokens: 1024 }, { dimensions: 384 }, { truncation: 'silent' },
    ]) {
      const bad = structuredClone(f);
      Object.assign(bad.candidate.profile, patch);
      await expect(evaluate(bad)).rejects.toThrow('incompatible_profile');
    }
  });

  it('binds both measurements to separate approved builds and the current manifest', async () => {
    const f = await syntheticParityFixture();
    for (const patch of [{ digest: 'c'.repeat(64) }, { precision: '' }, { reportId: 'stale' }]) {
      const bad = structuredClone(f);
      Object.assign(bad.candidate.build, patch);
      await expect(evaluate(bad)).rejects.toThrow('incompatible_profile');
    }
    await expect(evaluate({ ...f, candidate: f.reference })).rejects.toThrow('incompatible_profile');
    f.manifest.candidate.verified = false;
    await expect(evaluate(f)).rejects.toThrow('incompatible_profile');
    f.manifest.candidate.verified = true;
    f.manifest.approved = false;
    await expect(evaluate(f)).rejects.toThrow('incompatible_profile');
  });

  it('does not accept an old generation, partition, source revision or reordered output', async () => {
    const f = await syntheticParityFixture();
    for (const patch of [{ generation: 8 }, { spaceId: 'other' }, { authority: 'copy' }, { watermark: 5 }]) {
      await expect(evaluate({ ...f, manifest: { ...f.manifest, ...patch } })).rejects.toThrow('stale_artifact');
    }
    const reordered = structuredClone(f);
    reordered.candidate.rows.reverse();
    await expect(evaluate(reordered)).rejects.toThrow('stale_artifact');
    f.candidate.rows[0]!.revision = 'expired';
    await expect(evaluate(f)).rejects.toThrow('stale_artifact');
  });

  it('refuses incomplete coverage, duplicate IDs, role confusion and excessive token counts', async () => {
    const f = await syntheticParityFixture();
    for (const patch of [{ role: 'query' }, { tokenCount: 513 }, { tokenCount: 0 }]) {
      const bad = structuredClone(f);
      Object.assign(bad.candidate.rows[0]!, patch);
      await expect(evaluate(bad)).rejects.toThrow('incompatible_profile');
    }
    const truncated = structuredClone(f);
    truncated.candidate.rows[1]!.tokenCount--;
    await expect(evaluate(truncated)).rejects.toThrow('token_count_mismatch');
    f.candidate.rows.pop();
    await expect(evaluate(f)).rejects.toThrow('incomplete_suite');
    f.probes[0]!.id = f.probes[1]!.id;
    await expect(evaluate(f)).rejects.toThrow('incomplete_suite');
  });
});

describe('CM-116 numerical compatibility is distinct from rank and floor decisions', () => {
  it('replays the synthetic drill deterministically for every document and query pairing', async () => {
    const drill = await runParityDrill();
    expect(drill.label).toContain('no real model tested');
    expect(drill.productionEligible).toBe(false);
    expect(drill.passed).toBe(true);
    expect(drill.vectorChecks).toHaveLength(12);
    expect(drill.pairs).toHaveLength(4);
    expect(drill.rejections).toEqual([
      { fault: 'wrong-model', code: 'incompatible_profile' },
      { fault: 'previous-generation', code: 'stale_artifact' },
    ]);
    for (const pair of drill.pairs) {
      expect(pair.checks.filter(q => q.language === 'ro')).toHaveLength(2);
      expect(pair.checks.filter(q => q.language === 'en')).toHaveLength(4);
      expect(pair.checks.find(q => q.id === 'no-match')?.actualTop).toEqual([]);
      expect(pair.checks.find(q => q.id === 'exact')?.actualTop).toEqual(['A-00', 'A-10', 'A-20']);
    }
    expect(JSON.parse(JSON.stringify(drill))).toEqual(await runParityDrill());
  });

  it('catches a pre-quantization failure even when retrieval scores are identical', async () => {
    const f = await syntheticParityFixture();
    replace(f.candidate, 'no-match', [0, 0, 0, 1]);
    const report = await evaluate(f);
    expect(report.vectorChecks.at(-1)).toMatchObject({ cosine: 0, passed: false });
    expect(report.pairs.every(p => p.checks.every(q => q.passed))).toBe(true);
    expect(report.passed).toBe(false);
  });

  it('blocks score drift above 0.01 even if raw cosine is above 0.999', async () => {
    const f = await syntheticParityFixture();
    replace(f.candidate, 'A-00', [100, 2]);
    const report = await evaluate(f);
    expect(report.vectorChecks[0]!.passed).toBe(true);
    const cross = report.pairs.find(p => p.producer === 'candidate' && p.host === 'reference')!;
    expect(cross.checks.some(c => Math.max(...c.differences) > 0.01)).toBe(true);
    expect(report.passed).toBe(false);
  });

  it('blocks a top-three reorder at an ASCII tie despite small score differences', async () => {
    const f = await syntheticParityFixture();
    replace(f.reference, 'A-10', [3, 4]);
    replace(f.candidate, 'A-10', [3, 4]);
    replace(f.candidate, 'A-20', [77, 101]);
    const report = await evaluate(f);
    const exact = report.pairs.at(-1)!.checks[0]!;
    expect(report.pairs[0]!.checks[0]!.actualTop).toEqual(['A-00', 'A-10', 'A-20']);
    expect(exact.actualTop).toEqual(['A-00', 'A-20', 'A-10']);
    expect(Math.max(...exact.differences)).toBeLessThan(0.01);
    expect(exact.sameFloor).toBe(true);
    expect(exact.sameOrder).toBe(false);
    expect(report.passed).toBe(false);
  });

  it('includes equality at 0.4 and catches a small floor crossing outside the top three', async () => {
    const f = await syntheticParityFixture();
    // Equal squared norms 16010, signed dot 6404. These coordinates quantize to themselves.
    const q = [105, 13, 3, 2, 69, 5, 4, 1];
    const d = [105, 13, 3, 2, -69, -5, -4, -1];
    expect(cosineInt8(checkedBytes(vector(...q)), checkedBytes(vector(...d)))).toBe(0.4);
    for (const c of [f.reference, f.candidate]) {
      replace(c, 'no-match', q);
      replace(c, 'B-10', d);
      replace(c, 'B-20', [51, 116]);
    }
    replace(f.candidate, 'B-20', [50, 117]);
    const report = await evaluate(f);
    expect(report.pairs[0]!.checks.at(-1)!.aboveFloor).toContain('B-10');
    const exact = report.pairs.at(-1)!.checks[0]!;
    expect(exact.sameOrder).toBe(true);
    expect(exact.sameFloor).toBe(false);
    expect(Math.max(...exact.differences)).toBeLessThan(0.01);
    expect(report.passed).toBe(false);
  });
});
