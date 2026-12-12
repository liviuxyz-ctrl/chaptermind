/** CM-116. Offline comparison of two captured builds. No provider, storage or routing access. */
import { BGE_QUERY_PREFIX, cosineInt8, quantizeInt8 } from '../../../cloudflare-rag/src/lib';

const dimensions = 768;
const floor = 0.4;
const digest = /^[a-f0-9]{64}$/;
const revision = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
type Role = 'document' | 'query';

export interface EncoderProfile {
  id: string;
  model: string;
  modelRevision: string;
  weightsDigest: string;
  tokenizerRevision: string;
  tokenizerDigest: string;
  pooling: string;
  truncation: string;
  chunker: string;
  textFormat: string;
  specialTokens: string;
  attentionMask: string;
  maxTokens: number;
  dimensions: number;
}

interface Build {
  digest: string;
  precision: string;
  reportId: string;
}

interface Partition {
  authority: string;
  spaceId: string;
  generation: number;
  watermark: number;
  profileDigest: string;
}

export interface ParityManifest extends Partition {
  approved: boolean;
  reference: Build & { verified: boolean };
  candidate: Build & { verified: boolean };
}

export interface Probe {
  id: string;
  revision: string;
  role: Role;
  text: string;
  embedText?: string;
  language: 'en' | 'ro';
}

export interface Capture extends Partition {
  profile: EncoderProfile;
  build: Build;
  rows: {
    id: string;
    revision: string;
    role: Role;
    inputDigest: string;
    tokenCount: number;
    vector: number[];
    bytes: number[];
  }[];
}

async function sha256(text: string) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
}

function requireField(condition: unknown, reason = 'incompatible_profile'): asserts condition {
  if (!condition) throw new Error(reason);
}

const nonempty = (s: string) => typeof s === 'string' && s.trim().length > 0;
const isDigest = (s: string) => typeof s === 'string' && digest.test(s);

export function profileDigest(p: EncoderProfile) {
  requireField(p.id === 'cm-bge-base-en-v1.5-v1' && p.model === 'BAAI/bge-base-en-v1.5' &&
    p.pooling === 'first-token' && p.maxTokens === 512 && p.dimensions === dimensions &&
    [p.modelRevision, p.tokenizerRevision].every(v => typeof v === 'string' && revision.test(v)) &&
    [p.truncation, p.chunker, p.textFormat,
      p.specialTokens, p.attentionMask].every(nonempty) &&
    [p.weightsDigest, p.tokenizerDigest].every(isDigest));
  // Stable field order. Runtime build, precision and report belong to the separate allowlist.
  return sha256(JSON.stringify([
    'embedding-profile.v1', p.id, p.model, p.modelRevision, p.weightsDigest,
    p.tokenizerRevision, p.tokenizerDigest, p.pooling, p.truncation, p.chunker, p.textFormat,
    ['document', 'embedText-or-text', 2000], ['query', 'trim', 2000, BGE_QUERY_PREFIX],
    p.specialTokens, p.maxTokens, p.attentionMask, p.dimensions, 'L2-Math.round-int8-127', 'cosine',
  ]));
}

export function prepareInput(role: Role, text: string, embedText?: string) {
  requireField(role === 'document' || role === 'query');
  const raw = role === 'query' ? text.trim() : embedText || text;
  const clipped = raw.slice(0, 2000);
  // In Unicode mode a pair matches its code point, only lone UTF-16 halves match this range.
  requireField(clipped.length && !/[\uD800-\uDFFF]/u.test(raw) && !/[\uD800-\uDFFF]/u.test(clipped),
    'invalid_text');
  if (role === 'document') return clipped;
  requireField(!clipped.startsWith(BGE_QUERY_PREFIX.trimEnd()), 'duplicate_prefix');
  return BGE_QUERY_PREFIX + clipped;
}

function norm(vector: number[]) {
  requireField(Array.isArray(vector) && vector.length === dimensions, 'invalid_vector');
  let squares = 0;
  for (const n of vector) {
    requireField(Number.isFinite(n), 'invalid_vector');
    squares += n * n;
  }
  requireField(Number.isFinite(squares) && squares > 0, 'invalid_vector');
  return Math.sqrt(squares);
}

export function checkedBytes(vector: number[]) {
  norm(vector);
  const bytes = quantizeInt8(vector);
  requireField(bytes.some(n => n !== 0), 'invalid_vector');
  return bytes;
}

async function validateCapture(manifest: ParityManifest, expected: Build, probes: Probe[], capture: Capture) {
  requireField(capture.authority === manifest.authority && capture.spaceId === manifest.spaceId &&
    capture.generation === manifest.generation && capture.watermark === manifest.watermark, 'stale_artifact');
  requireField(isDigest(expected.digest) && nonempty(expected.precision) && nonempty(expected.reportId) &&
    capture.build.digest === expected.digest && capture.build.precision === expected.precision &&
    capture.build.reportId === expected.reportId && capture.profileDigest === manifest.profileDigest &&
    await profileDigest(capture.profile) === manifest.profileDigest);
  requireField(capture.rows.length === probes.length, 'incomplete_suite');
  return Promise.all(probes.map(async (probe, i) => {
    const row = capture.rows[i]!;
    requireField(row?.id === probe.id && row.revision === probe.revision, 'stale_artifact');
    requireField(row.role === probe.role && Number.isInteger(row.tokenCount) &&
      row.tokenCount > 0 && row.tokenCount <= capture.profile.maxTokens);
    const prepared = prepareInput(probe.role, probe.text, probe.embedText);
    requireField(row.inputDigest === await sha256(prepared), 'input_mismatch');
    const bytes = checkedBytes(row.vector);
    requireField(Array.isArray(row.bytes) && row.bytes.length === dimensions &&
      bytes.every((b, j) => b === row.bytes[j]), 'quantization_mismatch');
    return { ...probe, bytes, vector: row.vector, tokens: row.tokenCount, inputDigest: row.inputDigest };
  }));
}

type Checked = Awaited<ReturnType<typeof validateCapture>>[number];

function scores(query: Checked, documents: Checked[]) {
  return documents.map(d => cosineInt8(query.bytes, d.bytes));
}

function documentsAtFloor(documents: Checked[], values: number[]) {
  return documents.filter((_, i) => values[i]! >= floor).map(d => d.id);
}

function topThree(documents: Checked[], values: number[]) {
  return documents.map((d, i) => ({ id: d.id, score: values[i]! }))
    .filter(r => r.score >= floor)
    .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, 3).map(r => r.id);
}

/**
 * The caller supplies the current trusted manifest and frozen probes independently of both
 * captures. Matching the supplied receipts does not authenticate an executor or approve a rollout.
 */
export async function compareParity(manifest: ParityManifest, probes: Probe[], reference: Capture, candidate: Capture) {
  requireField(manifest.approved === true && manifest.reference.verified === true && manifest.candidate.verified === true &&
    nonempty(manifest.authority) && nonempty(manifest.spaceId) &&
    Number.isSafeInteger(manifest.generation) && manifest.generation > 0 &&
    Number.isSafeInteger(manifest.watermark) && manifest.watermark >= 0 &&
    manifest.reference.digest !== manifest.candidate.digest);
  requireField(probes.length <= 32 && new Set(probes.map(p => p.id)).size === probes.length &&
    probes.every(p => /^[!-~]+$/.test(p.id) && nonempty(p.revision)) &&
    probes.filter(p => p.role === 'document').length === 6 &&
    probes.filter(p => p.role === 'query').length >= 6 &&
    ['ro', 'en'].every(lang => probes.some(p => p.role === 'query' && p.language === lang)), 'incomplete_suite');
  const ref = await validateCapture(manifest, manifest.reference, probes, reference);
  const alt = await validateCapture(manifest, manifest.candidate, probes, candidate);
  const vectorChecks = ref.map((r, i) => {
    const c = alt[i]!;
    requireField(r.tokens === c.tokens, 'token_count_mismatch');
    const nr = norm(r.vector), nc = norm(c.vector);
    const cosine = r.vector.reduce((sum, n, j) => sum + (n / nr) * (c.vector[j]! / nc), 0);
    return { id: r.id, role: r.role, inputDigest: r.inputDigest, cosine, passed: cosine >= 0.999 };
  });

  const refDocs = ref.filter(r => r.role === 'document');
  const altDocs = alt.filter(r => r.role === 'document');
  const pairs = [];
  for (const [producer, docs] of [['reference', refDocs], ['candidate', altDocs]] as const) {
    for (const [host, queries] of [['reference', ref], ['candidate', alt]] as const) {
      const checks = [];
      for (const [index, query] of queries.entries()) {
        if (query.role !== 'query') continue;
        const expected = scores(ref[index]!, refDocs);
        const actual = scores(query, docs);
        const expectedTop = topThree(refDocs, expected);
        const actualTop = topThree(docs, actual);
        const differences = actual.map((score, i) => Math.abs(score - expected[i]!));
        const sameFloor = actual.every((score, i) => (score >= floor) === (expected[i]! >= floor));
        const sameOrder = JSON.stringify(expectedTop) === JSON.stringify(actualTop);
        checks.push({ id: query.id, language: query.language, differences, sameFloor, sameOrder, actualTop,
          aboveFloor: documentsAtFloor(docs, actual),
          passed: sameOrder && sameFloor && Math.max(...differences) <= 0.01 });
      }
      pairs.push({ producer, host, checks });
    }
  }
  return {
    passed: vectorChecks.every(c => c.passed) && pairs.every(p => p.checks.every(c => c.passed)),
    productionEligible: false as const,
    manifest, vectorChecks, documentIds: refDocs.map(d => d.id), pairs,
  };
}

// Fixed coordinates exercise arithmetic only. They are unrelated to any encoder's output.
export async function syntheticParityFixture() {
  const profile: EncoderProfile = {
    id: 'cm-bge-base-en-v1.5-v1', model: 'BAAI/bge-base-en-v1.5', dimensions,
    modelRevision: await sha256('fixture model revision'), weightsDigest: await sha256('fixture weights'),
    tokenizerRevision: await sha256('fixture tokenizer revision'), tokenizerDigest: await sha256('fixture tokenizer'),
    pooling: 'first-token', truncation: 'reject', chunker: 'fixture-v1', textFormat: 'cm116-v1',
    specialTokens: 'synthetic-start-end', attentionMask: 'synthetic-mask', maxTokens: 512,
  };
  const partition = { authority: 'fixture', spaceId: 'lab', generation: 7, watermark: 4,
    profileDigest: await profileDigest(profile) };
  const build = async (name: string) => ({
    digest: await sha256(name), precision: 'synthetic-f64', reportId: name, verified: true,
  });
  const manifest = { ...partition, approved: true, reference: await build('mock-reference'), candidate: await build('mock-candidate') };
  const rows: [string, Role, 'en' | 'ro', string, number[]][] = [
    ['A-00', 'document', 'en', '  Short clip fits in 12 GB.\r\n', [1, 0]],
    ['A-10', 'document', 'en', 'One minute of audio.', [4, 3]],
    ['A-20', 'document', 'en', 'Peak memory was not logged.', [3, 4]],
    ['B-00', 'document', 'en', 'The full lecture exceeds 12 GB.', [0, 1]],
    ['B-10', 'document', 'en', 'The longer run failed.', [-3, 4]],
    ['B-20', 'document', 'en', 'Same device, longer recording.', [-4, 3]],
    ['exact', 'query', 'en', ' Short clip fits in 12 GB. ', [1, 0]],
    ['paraphrase', 'query', 'en', 'Will a recording fit?', [4, 3]],
    ['negative', 'query', 'en', 'Which run did not finish?', [0, 1]],
    ['punctuation', 'query', 'en', '12 GB?!', [3, 4]],
    ['romanian', 'query', 'ro', 'Înregistrarea încape în memorie?', [0, 1]],
    ['no-match', 'query', 'ro', 'Când înflorește teiul?', [0, 0, 1]],
  ];
  const probes = rows.map(([id, role, language, text]) => ({ id, role, language, text, revision: 'fixture-v1' }));
  const samples = await Promise.all(probes.map(async (probe, i) => {
    const vector = Array<number>(dimensions).fill(0);
    vector.splice(0, rows[i]![4].length, ...rows[i]![4]);
    return {
      id: probe.id, role: probe.role, revision: probe.revision, tokenCount: 12,
      inputDigest: await sha256(prepareInput(probe.role, probe.text)), vector, bytes: [...checkedBytes(vector)],
    };
  }));
  function capture(build: Build): Capture {
    return structuredClone({ ...partition, build, profile, rows: samples });
  }
  return { manifest, probes, reference: capture(manifest.reference), candidate: capture(manifest.candidate) };
}

export async function runParityDrill() {
  const { manifest, probes, reference, candidate } = await syntheticParityFixture();
  const report = await compareParity(manifest, probes, reference, candidate);
  const rejections = [];
  for (const [fault, code] of [['wrong-model', 'incompatible_profile'], ['previous-generation', 'stale_artifact']] as const) {
    const bad = structuredClone(candidate);
    if (fault === 'wrong-model') bad.profile.model = 'synthetic-other-768';
    else bad.generation--;
    try {
      await compareParity(manifest, probes, reference, bad);
      throw new Error('Invalid synthetic capture accepted');
    } catch (error) {
      if (!(error instanceof Error) || error.message !== code) throw error;
      rejections.push({ fault, code });
    }
  }
  return { label: 'Synthetic gate rehearsal · no real model tested', ...report, rejections };
}
