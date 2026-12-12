/** CM-116. A single in-memory authority for offline captured vectors only. */
import { cosineInt8 } from '../../../cloudflare-rag/src/lib';
import { checkedBytes, compareParity, prepareInput, type Capture, type ParityManifest, type Probe } from './parity';

interface Baseline {
  manifest: ParityManifest;
  probes: Probe[];
  reference: Capture;
  candidate: Capture;
}

export interface Label {
  queryId: string;
  relevant: string[];
  contrary: string[];
  noMatch?: true;
}

interface Passage {
  id: string;
  revision: string;
  text: string;
}

interface Source {
  rows: Map<string, Passage>;
  watermark: number;
  floor: number;
  changes: { seq: number; id: string }[];
  authorized: boolean;
}

interface Indexed extends Passage {
  inputDigest: string;
  bytes: Int8Array;
}

interface Partition {
  watermark: number;
  rows: Map<string, Indexed>;
}

interface Generation {
  id: number;
  producer: Capture;
  partitions: Map<string, Partition>;
}

interface Grant {
  spaceId: string;
  authority: string;
}

/** Offline only. Milliseconds, process RSS bytes, queries/second, retry count and provider USD. */
export interface Trial {
  build: string;
  p50: number;
  p95: number;
  memory: number;
  throughput: number;
  retries: number;
  cost: number;
}

export interface TrialBounds {
  maxP95: number;
  maxCost: number;
  trials: Trial[];
}

function check(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error(reason);
}

const ascii = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const sorted = <T extends { id: string; score: number }>(rows: T[]) =>
  rows.sort((a, b) => b.score - a.score || ascii(a.id, b.id)).slice(0, 5);

function dense(partition: Partition, query: Int8Array) {
  return sorted([...partition.rows.values()].map(({ id, revision, bytes }) =>
    ({ id, revision, score: cosineInt8(bytes, query) })).filter(row => row.score >= 0.4));
}

function lexical(source: Source, text: string) {
  const terms = new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu));
  return sorted([...source.rows.values()].map(({ id, revision, text }) => {
    const words = new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu));
    return { id, revision, score: [...terms].filter(term => words.has(term)).length };
  }).filter(row => row.score > 0));
}

function checkTrials(bounds: TrialBounds, generations: Generation[]) {
  const finite = (n: number) => Number.isFinite(n) && n >= 0;
  check(finite(bounds?.maxP95) && finite(bounds.maxCost) && bounds.trials.length === 2, 'missing_limits');
  for (const generation of generations) {
    const t = bounds.trials.find(t => t.build === generation.producer.build.digest);
    check(t && [t.p50, t.p95, t.memory, t.throughput, t.cost, t.retries].every(finite) &&
      t.p50 <= t.p95 && t.p95 <= bounds.maxP95 && t.cost <= bounds.maxCost &&
      t.memory > 0 && t.throughput > 0 && Number.isSafeInteger(t.retries), 'resource_gate');
  }
}

/**
 * The caller owns the trusted baseline, labels and clock. This rehearsal binds two
 * generations to the same semantic profile, each with a single captured build.
 * The capture is a finite lookup table. Unknown text cannot acquire a made-up vector.
 */
export async function createRetrieval(baseline: Baseline, spaces: string[], labels: Label[], now: () => number) {
  const { manifest, probes, reference, candidate } = structuredClone(baseline);
  const partitions = spaces.slice();
  const frozenLabels = structuredClone(labels);
  const documents = probes.filter(p => p.role === 'document');
  const queries = probes.filter(p => p.role === 'query');
  check(Number.isSafeInteger(manifest.watermark) && manifest.watermark < Number.MAX_SAFE_INTEGER, 'invalid_watermark');
  check(partitions.length && new Set(partitions).size === partitions.length &&
    partitions.every(s => s && s.trim() === s && s !== 'all'), 'invalid_partition');
  check(frozenLabels.length === queries.length && queries.every(q => frozenLabels.some(l => l.queryId === q.id)) &&
    frozenLabels.some(l => l.contrary.length) && frozenLabels.every(l => {
      const ids = [...l.relevant, ...l.contrary];
      return (l.noMatch === true ? !ids.length : l.relevant.length > 0) &&
        new Set(ids).size === ids.length && ids.every(id => documents.some(d => d.id === id));
    }), 'invalid_labels');
  const parity = await compareParity(manifest, probes, reference, candidate);
  check(parity.passed, 'parity_failed');

  const sources = new Map<string, Source>();
  const grants = new Map<string, Grant>();
  const generations = new Map<number, Generation>();
  const attempts = new Map<Generation, Map<string, object>>();
  let nextAttempt = 0;
  let version = 0;
  let activation = 0;
  let active: Generation = { id: manifest.generation, producer: reference, partitions: new Map() };
  const shadow: Generation = { id: active.id + 1, producer: candidate, partitions: new Map() };
  check(Number.isSafeInteger(shadow.id), 'generation_overflow');
  let rollbackUntil: number | undefined;
  let keywordOnly = false;
  generations.set(active.id, active);
  generations.set(shadow.id, shadow);

  function authorized(grant: Grant) {
    const source = sources.get(grant.spaceId);
    check(source?.authorized && grants.get(grant.spaceId) === grant, 'forbidden');
    return source;
  }

  function generation(id: number) {
    const index = generations.get(id);
    check(index, 'unknown_generation');
    if (rollbackUntil !== undefined && index !== active) check(now() < rollbackUntil, 'rollback_expired');
    return index;
  }

  function capture(index: Generation, role: Probe['role'], text: string, chunkId?: string) {
    const input = prepareInput(role, text);
    const i = probes.findIndex(p => p.role === role && (chunkId === undefined || chunkId === p.id) &&
      prepareInput(role, p.text, p.embedText) === input);
    return index.producer.rows[i];
  }

  function grant(spaceId: string) {
    const token = grants.get(spaceId);
    check(token && sources.get(spaceId)?.authorized, 'forbidden');
    return token;
  }

  function revoke(spaceId: string) {
    const source = authorized(grant(spaceId));
    source.authorized = false;
    grants.delete(spaceId);
    for (const index of generations.values()) index.partitions.delete(spaceId);
    version++;
  }

  // Keep the last revision authoritative even while both generations are behind.
  // Removing stale rows immediately also fences detail reads already in flight.
  function change(token: Grant, id: string, next: { revision: string; text: string } | null) {
    const source = authorized(token);
    const previous = source.rows.get(id);
    check(documents.some(d => d.id === id), 'unknown_chunk');
    check(source.watermark < Number.MAX_SAFE_INTEGER - 1, 'watermark_overflow');
    if (next) {
      check(next.revision.trim() && next.revision !== previous?.revision && next.text.trim(), 'invalid_revision');
      prepareInput('document', next.text);
      source.rows.set(id, { id, revision: next.revision, text: next.text });
    } else {
      check(previous, 'unknown_chunk');
      source.rows.delete(id);
    }
    source.changes.push({ seq: ++source.watermark, id });
    for (const index of generations.values()) index.partitions.get(token.spaceId)?.rows.delete(id);
    version++;
  }

  function compact(token: Grant) {
    const source = authorized(token);
    source.changes.length = 0;
    source.floor = source.watermark + 1;
    version++;
  }

  // Build off to the side. The returned envelope is untrusted until commit.
  function prepare(token: Grant, id: number, fresh = false) {
    const source = authorized(token);
    const index = generation(id);
    const prior = index.partitions.get(token.spaceId);
    const reset = fresh || !prior;
    if (!reset && prior.watermark + 1 < source.floor) {
      if (rollbackUntil !== undefined && index !== active) keywordOnly = true;
      throw new Error('history_gap');
    }
    const changed = reset ? [...source.rows.keys()] :
      [...new Set(source.changes.filter(c => c.seq > prior.watermark).map(c => c.id))];
    const rows = new Map(reset ? [] : prior.rows);
    const expected = [];
    for (const key of changed.sort(ascii)) {
      rows.delete(key);
      const doc = source.rows.get(key);
      if (!doc) continue;
      const sample = capture(index, 'document', doc.text, key);
      check(sample, 'embedding_unavailable');
      expected.push({ id: key, revision: doc.revision, role: 'document', inputDigest: sample.inputDigest,
        vector: sample.vector });
    }
    const envelope = {
      authority: manifest.authority, spaceId: token.spaceId, generation: id, profile: manifest.profileDigest,
      attempt: ++nextAttempt, precision: index.producer.build.precision,
      producer: index.producer.build.digest, report: index.producer.build.reportId, watermark: source.watermark,
      rows: expected,
    };
    const batch = structuredClone(envelope);
    const issuedActivation = activation;
    const pending = attempts.get(index) ?? new Map<string, object>();
    attempts.set(index, pending);
    pending.set(token.spaceId, batch);

    function commit() {
      authorized(token);
      generation(id);
      check(pending.get(token.spaceId) === batch && issuedActivation === activation &&
        envelope.watermark === source.watermark, 'stale_attempt');
      pending.delete(token.spaceId);
      const { rows: incoming, ...scope } = structuredClone(batch);
      const { rows: wanted, ...expectedScope } = envelope;
      check(JSON.stringify(scope) === JSON.stringify(expectedScope), 'incompatible_profile');
      check(Array.isArray(incoming) && incoming.length === wanted.length, 'incomplete_batch');
      for (const [i, row] of incoming.entries()) {
        const original = wanted[i]!;
        check(row?.id === original.id && row.role === original.role && row.revision === original.revision &&
          row.inputDigest === original.inputDigest && Object.keys(row).length === 5, 'invalid_row');
        const bytes = checkedBytes(row.vector);
        check(original.vector.every((v, j) => v === row.vector[j]), 'unverified_vector');
        rows.set(row.id, { ...source.rows.get(row.id)!, inputDigest: row.inputDigest, bytes });
      }
      check(rows.size === source.rows.size && [...rows].every(([key, row]) =>
        source.rows.get(key)?.revision === row.revision), 'incomplete_partition');
      index.partitions.set(token.spaceId, { rows, watermark: source.watermark });
      version++;
    }
    return { batch, commit };
  }

  for (const spaceId of partitions) {
    const rows = new Map(documents.map(d => [d.id, { id: d.id, revision: d.revision, text: d.embedText || d.text }]));
    sources.set(spaceId, { rows, watermark: manifest.watermark, floor: manifest.watermark + 1, changes: [], authorized: true });
    grants.set(spaceId, Object.freeze({ spaceId, authority: manifest.authority }));
    prepare(grant(spaceId), active.id).commit();
  }

  function keyword(token: Grant, text: string) {
    const source = authorized(token);
    check(text.trim(), 'empty_query');
    return lexical(source, text);
  }

  /** A read can never join previously ranked IDs to replacement detail rows. */
  async function read(token: Grant, text: string, options: {
    offline?: boolean;
    afterRank?: () => Promise<void>;
  } = {}, measurement?: { id: number }) {
    const source = authorized(token);
    const pinned = measurement ? generation(measurement.id) : active;
    const epoch = activation;
    const partition = pinned.partitions.get(token.spaceId);
    const query = !keywordOnly && !options.offline && partition?.watermark === source.watermark
      ? capture(pinned, 'query', text) : undefined;
    if (measurement) check(query, 'incomplete_partition');
    const ranked = query && partition ? dense(partition, checkedBytes(query.vector)) : keyword(token, text);
    const watermark = source.watermark;
    await options.afterRank?.();
    authorized(token);
    check(epoch === activation && generation(pinned.id) === pinned && pinned.partitions.get(token.spaceId) === partition &&
      (!query || !keywordOnly), 'stale_read');
    const hits = ranked.flatMap(hit => {
      const row = source.rows.get(hit.id);
      if (!row || row.revision !== hit.revision || watermark !== source.watermark) return [];
      return [{ ...hit, text: row.text }];
    });
    const missing = [...source.rows.keys()].filter(id => !partition?.rows.has(id));
    if (measurement) check(!missing.length && watermark === source.watermark, 'incomplete_partition');
    return { hits, mode: query ? 'dense' : 'keyword-only', generation: pinned.id, missing,
      profile: manifest.profileDigest, watermark, spaceId: token.spaceId };
  }

  function evaluate(target: number, bounds: TrialBounds) {
    const next = generation(target);
    check(next !== active, 'already_active');
    checkTrials(bounds, [active, next]);
    const evaluated = version;
    const observations = [];
    for (const [spaceId, source] of sources) {
      authorized(grant(spaceId));
      const current = active.partitions.get(spaceId);
      const proposed = next.partitions.get(spaceId);
      check(current && proposed && current.watermark === source.watermark &&
        proposed.watermark === source.watermark, 'incomplete_partition');
      for (const label of frozenLabels) {
        const compare = (index: Generation, part: Partition) => {
          const q = index.producer.rows.find(r => r.role === 'query' && r.id === label.queryId)!;
          const hits = dense(part, checkedBytes(q.vector));
          check(hits.every(h => source.rows.get(h.id)?.revision === h.revision), 'forbidden_hit');
          const present = new Set(hits.map(h => h.id));
          const recall = label.relevant.length
            ? label.relevant.filter(id => present.has(id)).length / label.relevant.length
            : Number(present.size === 0);
          return { hits, recall, contrary: label.contrary.every(id => present.has(id)) };
        };
        const before = compare(active, current);
        const after = compare(next, proposed);
        check(after.contrary && after.recall >= before.recall, 'quality_gate');
        observations.push({ spaceId, watermark: source.watermark, queryId: label.queryId, before, after });
      }
    }
    function approve() {
      check(evaluated === version && generation(target) === next, 'stale_evaluation');
      const until = now() + 7 * 86400000;
      check(Number.isSafeInteger(until), 'invalid_clock');
      active = next;
      activation++;
      if (active === shadow) rollbackUntil = until;
      else {
        rollbackUntil = undefined;
        generations.delete(shadow.id);
      }
      keywordOnly = false;
      version++;
    }
    return {
      from: active.id, to: next.id, profile: manifest.profileDigest, trials: structuredClone(bounds),
      observations, productionEligible: false as const, approve,
    };
  }

  // Rehearsal only. Compare a staged partition without activating it or falling back to keywords.
  function measureSearch(token: Grant, text: string, id: number) {
    return read(token, text, {}, { id });
  }

  function search(token: Grant, text: string, options?: Parameters<typeof read>[2]) {
    return read(token, text, options);
  }

  return { grant, revoke, change, compact, prepare, search, measureSearch, keyword, evaluate,
    activeGeneration: () => active.id };
}
