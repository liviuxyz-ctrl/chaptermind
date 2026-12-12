import { model, task, type Job, type Selection } from './investigation';

const permissions = {
  list_sources: 'sources.read',
  search_space: 'evidence.search',
  get_video_brief: 'brief.read',
  compare_claims: 'compare.preview',
} as const;
type Operation = keyof typeof permissions;
type Permission = typeof permissions[Operation];
type Status = 'ok' | 'invalid_arguments' | 'denied' | 'stale_snapshot' | 'quota_exceeded' |
  'cancelled' | 'unavailable' | 'conflict';

const caps = { calls: 4, excerpts: 6, excerptBytes: 4096, payloadBytes: 16384 };
type Budget = typeof caps;

/** Trusted native owner state. None of these fields are accepted from the caller. */
export interface ResearchAccess {
  caller: string;
  jobId: string;
  attempt: number;
  snapshotVersion: number;
  expires: number;
  dataClass: 'synthetic';
  selection: Selection;
  revisedAt: string[];
  operations: Operation[];
  permissions: Permission[];
  allowance: Budget;
  accepted?: Job;
}

interface Owner {
  read(): ResearchAccess;
  now(): number;
  signal: AbortSignal;
}

interface Source {
  source: string;
  revision: string;
  revisedAt: string;
  coverage: 'listing only';
}
interface Citation extends Source {
  evidence: string;
  locator: 'listing.description';
  method: 'verbatim metadata';
  text: string;
  reason: string;
}
interface Payload {
  sources?: Source[];
  citations?: Citation[];
  uncertainty: string;
  missingCoverage: string;
  experiment?: string;
  effort?: string;
}
interface Receipt {
  requestId: string | null;
  status: Status;
  snapshotVersion: number;
  elapsedMs: number;
  remaining: Budget;
  replay: boolean;
  data?: Payload;
}
interface Decision {
  phase: 'dispatch' | 'release';
  operation: Operation | null;
  status: Status;
}

const utf8 = (text: string) => new TextEncoder().encode(text).length;
const encode = (value: unknown) => JSON.stringify(value);
const alias = () => crypto.randomUUID();
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
const caveat = {
  uncertainty: 'The listings do not establish comparable settings or full-lecture performance.',
  missingCoverage: 'No transcript or controlled measurements.',
};

function validate(access: ResearchAccess, now: number) {
  const { selection: s, revisedAt } = access;
  if (!access.caller.trim() || !access.jobId.trim() || !positive(access.attempt) || !positive(access.snapshotVersion) ||
      access.dataClass !== 'synthetic' || !Number.isSafeInteger(now) || !positive(access.expires) ||
      access.expires <= now || access.expires - now > 300_000 || !positive(s.policy) ||
      !s.allowed || !s.spaceId.trim() || s.spaceId === 'all' || !s.question.toLowerCase().includes('lecture') ||
      s.evidence.length !== 2 || new Set(s.evidence.map(e => e.id)).size !== 2 ||
      s.evidence.some((e, i) => !e.available || e.spaceId !== s.spaceId || !e.id || !e.text.trim() ||
        !/^[a-f0-9]{64}$/.test(e.revision) || e.locator !== 'listing.description' ||
        !Number.isFinite(Date.parse(revisedAt[i]!)) || new Date(revisedAt[i]!).toISOString() !== revisedAt[i])) {
    throw new Error('Invalid research grant');
  }
}

// Reproduce the exact CM-106 preview digest without issuing a grant or touching its ledger.
async function comparisonHash(selection: Selection) {
  const { spaceId, policy, question } = selection;
  const excerpts = selection.evidence.map(({ id, revision, locator, text }) => ({ id, revision, locator, text }));
  const packet = { task, model, phase: 'compare', question, excerpts };
  const bytes = new TextEncoder().encode(encode([spaceId, policy, packet]));
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
}

function retained(job: Job | undefined, frozen: ResearchAccess, hash: string) {
  const { selection, accepted } = frozen;
  return !!job && !!accepted && job.id === accepted.id && job.attempt === accepted.attempt &&
    job.spaceId === selection.spaceId && job.policy === selection.policy && job.task === task &&
    job.model === model && job.hash === hash && job.state === 'draft-ready' && job.decision === 'retained' &&
    job.draft?.length === selection.evidence.length && selection.evidence.every((e, i) => {
      const row = job.draft?.[i];
      return row?.id === e.id && row.revision === e.revision && row.locator === e.locator && row.text === e.text;
    });
}

type Args = Record<string, unknown>;
function parse(wire: unknown): Args | undefined {
  if (typeof wire !== 'string' || wire.length > 2048 || utf8(wire) > 2048) return;
  try {
    const value = JSON.parse(wire);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch { /* Malformed attempts still count. */ }
}

function handles(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.length <= 6 &&
    value.every(v => typeof v === 'string') && new Set(value).size === value.length;
}

/** Give only tools to the native caller. The owner retains audit and the abort controller. */
export async function openResearch(owner: Owner) {
  const frozen = structuredClone(owner.read());
  validate(frozen, owner.now());
  const hash = await comparisonHash(frozen.selection);
  const snapshot = alias(), question = alias(), terms = 'lecture';
  const sources: Source[] = frozen.selection.evidence.map((e, i) => ({
    source: alias(), revision: e.revision, revisedAt: frozen.revisedAt[i]!, coverage: 'listing only',
  }));
  const citations: Citation[] = sources.map((source, i) => ({
    ...source, evidence: alias(), locator: 'listing.description', method: 'verbatim metadata',
    text: frozen.selection.evidence[i]!.text, reason: 'Approved listing for this question',
  }));
  const ceiling = { ...caps };
  function constrain(allowance: Budget) {
    for (const key of Object.keys(caps) as (keyof Budget)[]) {
      const n = allowance[key];
      ceiling[key] = Math.min(ceiling[key], positive(n) ? n : 0);
    }
  }
  constrain(frozen.allowance);
  const cache = new Map<string, { fingerprint: string; status: Status; data?: Payload }>();
  const excerpts = new Set<string>();
  const audit: Decision[] = [];
  let calls = 0, excerptBytes = 0, payloadBytes = 0;
  let listed = false, busy = false;

  function access(op?: Operation | null): Status {
    if (owner.signal.aborted) return 'cancelled';
    const current = owner.read();
    const now = owner.now();
    if (owner.signal.aborted) return 'cancelled';
    if (!Number.isSafeInteger(now) || !positive(current.expires) || now >= Math.min(frozen.expires, current.expires) ||
        current.caller !== frozen.caller || current.jobId !== frozen.jobId || current.attempt !== frozen.attempt ||
        current.dataClass !== frozen.dataClass || !current.selection.allowed ||
        current.selection.spaceId !== frozen.selection.spaceId || current.selection.policy !== frozen.selection.policy ||
        current.selection.evidence.some(e => !e.available || e.spaceId !== frozen.selection.spaceId)) return 'denied';
    if (current.snapshotVersion !== frozen.snapshotVersion || encode(current.selection) !== encode(frozen.selection) ||
        encode(current.revisedAt) !== encode(frozen.revisedAt)) return 'stale_snapshot';
    constrain(current.allowance);
    if (op === undefined) return 'ok';
    if (!op) return 'invalid_arguments';
    if (![current, frozen].every(a => a.operations.includes(op) && a.permissions.includes(permissions[op]))) return 'denied';
    if (op === 'compare_claims' && (!retained(frozen.accepted, frozen, hash) ||
        !retained(current.accepted, frozen, hash))) return 'unavailable';
    return calls > ceiling.calls ? 'quota_exceeded' : 'ok';
  }

  function resolve(op: Operation, args: Args): Status | Payload {
    const only = (...keys: string[]) => Object.keys(args).every(k => ['requestId', 'operation', ...keys].includes(k));
    switch (op) {
      case 'list_sources':
        if (!only('snapshot')) return 'invalid_arguments';
        return args.snapshot === snapshot ? { ...caveat, sources } : 'denied';
      case 'search_space': {
        if (!only('terms', 'sources') || args.terms !== terms) return 'invalid_arguments';
        const scope = args.sources;
        if (scope !== undefined && (!handles(scope) || scope.some(h => !sources.some(s => s.source === h)))) return 'denied';
        const matches = citations.filter(c => (!scope || scope.includes(c.source)) && c.text.toLowerCase().includes(terms));
        return { ...caveat, citations: matches.map(c => ({ ...c, reason: 'Frozen term appears in the listing' })) };
      }
      case 'get_video_brief': {
        if (!only('source', 'revision')) return 'invalid_arguments';
        const citation = citations.find(c => c.source === args.source);
        if (!listed || !citation) return 'denied';
        if (args.revision !== citation.revision) return 'stale_snapshot';
        return { ...caveat, citations: [citation] };
      }
      case 'compare_claims': {
        if (!only('question', 'evidence')) return 'invalid_arguments';
        const ids = args.evidence;
        if (args.question !== question || !handles(ids) || ids.some(id => !citations.some(c => c.evidence === id))) return 'denied';
        if (ids.length !== citations.length) return 'invalid_arguments';
        return { ...caveat, citations,
          experiment: 'Measure peak memory including startup for a clip and a full lecture with identical settings.',
          effort: 'Two controlled runs and one peak-memory comparison.' };
      }
    }
  }

  function remaining(): Budget {
    return { calls: Math.max(0, ceiling.calls - calls), excerpts: Math.max(0, ceiling.excerpts - excerpts.size),
      excerptBytes: Math.max(0, ceiling.excerptBytes - excerptBytes), payloadBytes: Math.max(0, ceiling.payloadBytes - payloadBytes) };
  }

  function invoke(wire: string): Receipt {
    const start = owner.now();
    const args = parse(wire);
    const id = typeof args?.requestId === 'string' && /^[a-zA-Z0-9_-]{1,48}$/.test(args.requestId) ? args.requestId : null;
    const op = typeof args?.operation === 'string' && Object.hasOwn(permissions, args.operation) ? args.operation as Operation : null;
    let replay = false;
    function receipt(status: Status, data?: Payload): Receipt {
      return { requestId: id, status, snapshotVersion: frozen.snapshotVersion, elapsedMs: Math.max(0, owner.now() - start),
        remaining: remaining(), replay, ...(data ? { data: structuredClone(data) } : {}) };
    }
    if (++calls > ceiling.calls) return receipt('quota_exceeded');
    if (busy) return receipt('denied');
    busy = true;
    try {
      const before = access(op);
      audit.push({ phase: 'dispatch', operation: op, status: before });
      if (!id || !args) return receipt(before === 'ok' ? 'invalid_arguments' : before);
      const fingerprint = encode(Object.keys(args).sort().map(k => [k, args[k]]));
      const prior = cache.get(id);
      if (before !== 'ok' || !op) {
        if (!prior) cache.set(id, { fingerprint, status: before });
        return receipt(before);
      }
      if (prior && prior.fingerprint !== fingerprint) return receipt('conflict');
      replay = !!prior;
      const result = prior ? prior.data ?? prior.status : resolve(op, args);
      const after = access(op);
      audit.push({ phase: 'release', operation: op, status: after });
      if (after !== 'ok') {
        if (!prior) cache.set(id, { fingerprint, status: after });
        return receipt(after);
      }
      const data = typeof result === 'string' ? undefined : result;
      let status: Status = typeof result === 'string' ? result : 'ok';
      if (data) {
        const rows = data.citations ?? [];
        const distinct = new Set([...excerpts, ...rows.map(c => c.evidence)]);
        const bytes = rows.reduce((n, c) => n + utf8(c.text), 0);
        const size = utf8(encode(data));
        if (distinct.size > ceiling.excerpts || excerptBytes + bytes > ceiling.excerptBytes ||
            payloadBytes + size > ceiling.payloadBytes) status = 'quota_exceeded';
        else {
          rows.forEach(c => excerpts.add(c.evidence));
          excerptBytes += bytes;
          payloadBytes += size;
          if (op === 'list_sources') listed = true;
        }
      }
      if (!prior) cache.set(id, { fingerprint, status, data: status === 'ok' ? data : undefined });
      return receipt(status, status === 'ok' ? data : undefined);
    } catch { return receipt(owner.signal.aborted ? 'cancelled' : 'unavailable'); }
    finally { busy = false; }
  }

  if (access() !== 'ok') throw new Error('Research grant changed');
  return { tools: Object.freeze({ snapshot, question, terms, invoke }), audit: () => structuredClone(audit) };
}
