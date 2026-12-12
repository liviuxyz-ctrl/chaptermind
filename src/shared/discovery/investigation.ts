/** CM-106. The pilot has no remote route. A priced fixture exercises accounting only. */
export const limits = Object.freeze({ excerpts: 6, calls: 2, input: 8000, output: 1000, duration: 90_000, daily: 3 });
export const task = 'compareClaims.v1';
export const model = 'fixture-comparison.v1';

export interface Evidence {
  id: string;
  revision: string;
  locator: string;
  text: string;
  spaceId: string;
  available: boolean;
}

export interface Selection {
  spaceId: string;
  question: string;
  evidence: Evidence[];
  policy: number;
  allowed: boolean;
}

type Excerpt = Pick<Evidence, 'id' | 'revision' | 'locator' | 'text'>;
export interface Packet {
  task: typeof task;
  model: typeof model;
  phase: 'compare' | 'critique';
  question: string;
  excerpts: Excerpt[];
}

export interface Reply {
  model: string;
  citations: Excerpt[];
  outputTokens: number;
}

export interface Adapter {
  destination: string;
  model: string;
  local: boolean;
  ready: boolean;
  /** Integer fixture credits. No actual hosted billing or credentials. */
  credits: number;
  send(packet: Packet, signal: AbortSignal): Promise<Reply>;
}

interface Grant {
  id: string;
  spaceId: string;
  hash: string;
  policy: number;
  destination: string;
  credits: number;
  expires: number;
  critique: boolean;
}

type State = 'queued' | 'waiting' | 'running' | 'failed' | 'cancelled' | 'needs reconciliation' | 'draft-ready';

export interface Job extends Grant {
  task: typeof task;
  model: typeof model;
  limits: typeof limits;
  day: string;
  state: State;
  reason: string;
  attempt: number;
  deadline: number;
  reserved: number;
  expectedOutput?: number;
  spent: number;
  input: number;
  output: number;
  draft?: Excerpt[];
  decision?: 'retained' | 'discarded';
}

export type UsageReceipt = Pick<Job, 'spaceId' | 'id' | 'attempt' | 'hash' | 'destination' | 'credits'> & Pick<Reply, 'model' | 'outputTokens'>;

export interface Ledger {
  /** Serialize synchronous edits across all Spaces and resolve only after commit. */
  edit<T>(update: (jobs: Job[]) => T): Promise<T>;
}

interface Dependencies {
  now(): number;
  read(): Selection;
  ledger: Ledger;
  adapter: Adapter;
  perRunCredits?: number;
  dailyCredits?: number;
}

const valid = (n: number) => Number.isSafeInteger(n) && n >= 0;
const utcDay = (now: number) => new Date(now).toISOString().slice(0, 10);
const active = (j: Job) => j.state === 'running' || j.state === 'queued';

function packet(selection: Selection, phase: Packet['phase']): Packet {
  const { spaceId, question, evidence, allowed } = selection;
  if (!allowed || !spaceId.trim() || spaceId === 'all' || !question.trim() ||
      !evidence.length || evidence.length > limits.excerpts || new Set(evidence.map(e => e.id)).size !== evidence.length ||
      evidence.some(e => !e.available || e.spaceId !== spaceId || !e.id || !e.revision || !e.locator || !e.text.trim())) {
    throw new Error('Unavailable evidence or permission');
  }
  const excerpts = evidence.map(({ id, revision, locator, text }) => ({ id, revision, locator, text }));
  return { task, model, phase, question, excerpts };
}

const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

// The only allowed response is the exact set of supplied quotations. Both
// fixture formats use this canonical representation for their usage receipt.
export function responseUnits(citations: Packet['excerpts']) {
  return bytes({ model, citations }).length;
}

async function digest(value: unknown) {
  const hash = await crypto.subtle.digest('SHA-256', bytes(value));
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
}

function expire(jobs: Job[], now: number) {
  for (const j of jobs) {
    if (active(j) && now >= j.deadline) {
      j.state = j.reserved ? 'needs reconciliation' : 'failed';
      j.reason = 'Deadline reached';
    }
  }
}

function settle(j: Job, outputTokens: number) {
  j.spent += j.reserved;
  j.reserved = 0;
  delete j.expectedOutput;
  // Preserve reported usage even when the draft must be rejected.
  if (valid(outputTokens)) j.output += outputTokens;
}

function stop(j: Job, reason: string) {
  j.state = j.reserved ? 'needs reconciliation' : 'failed';
  j.reason = reason;
}

// The only factual output permitted is a verbatim listing with its exact locator.
// Neither adapter can add a conclusion, a tool request or a new evidence handle.
function validate(reply: Reply, request: Packet) {
  if (reply?.model !== model || Object.keys(reply).length !== 3 || !Array.isArray(reply.citations) ||
      reply.citations.length !== request.excerpts.length || !valid(reply.outputTokens) || !reply.outputTokens) return false;
  return request.excerpts.every((e, i) => {
    const r = reply.citations[i];
    return r && Object.keys(r).length === 4 && r.id === e.id && r.revision === e.revision &&
      r.locator === e.locator && r.text === e.text;
  });
}

/** Reopening a job cannot dispatch again. Each approval is bound to the exact preview. */
export function investigation(deps: Dependencies) {
  const { now, read, ledger, adapter, perRunCredits = 0, dailyCredits = 0 } = deps;
  const issued = new WeakSet<Grant>();
  const cancelled = new Map<string, string>();
  const controllers = new Map<string, AbortController>();

  async function preview(critique = false) {
    const selection = read();
    const request = packet(selection, 'compare');
    const grant: Grant = {
      id: crypto.randomUUID(), spaceId: selection.spaceId, policy: selection.policy,
      destination: adapter.destination, credits: adapter.credits, expires: now() + 5 * 60_000, critique,
      hash: await digest([selection.spaceId, selection.policy, request]),
    };
    issued.add(grant);
    return { grant: Object.freeze(grant), request };
  }

  function authorize(grant: Grant, frozen: Packet) {
    const selection = read();
    if (cancelled.get(grant.id) === grant.spaceId || selection.spaceId !== grant.spaceId || selection.policy !== grant.policy || !selection.allowed ||
        now() >= grant.expires || !adapter.local || adapter.model !== model || !adapter.destination ||
        adapter.destination !== grant.destination || adapter.credits !== grant.credits) return false;
    try {
      return JSON.stringify(packet(selection, 'compare')) === JSON.stringify(frozen);
    } catch { return false; }
  }

  async function run(approval: Grant): Promise<Job> {
    if (!issued.has(approval)) throw new Error('Fresh preview required');
    const grant = structuredClone(approval);
    const frozen = packet(read(), 'compare');
    if (grant.hash !== await digest([grant.spaceId, grant.policy, frozen])) throw new Error('Preview changed');
    const queued = await ledger.edit(jobs => {
      const t = now();
      expire(jobs, t);
      // Stop can precede both the digest and the first IndexedDB transaction.
      const stopped = cancelled.get(grant.id) === grant.spaceId;
      if (!stopped && !authorize(grant, frozen)) throw new Error('Preview expired or changed');
      if (jobs.some(j => j.id === grant.id)) throw new Error('Approval already used');
      if (jobs.some(active)) throw new Error('Another investigation is active');
      const day = utcDay(t);
      const today = jobs.filter(j => j.day === day);
      if (today.length >= limits.daily) throw new Error('Daily limit reached');
      const maximum = grant.credits * (grant.critique ? 2 : 1);
      const used = jobs.reduce((n, j) => n + j.reserved + (j.day === day ? j.spent : 0), 0);
      if (![grant.credits, perRunCredits, dailyCredits, maximum, used + maximum].every(valid) ||
          maximum > perRunCredits || used + maximum > dailyCredits) throw new Error('Credit limit exceeded');
      const j: Job = { ...grant, task, model, limits, day, attempt: 0, deadline: grant.expires,
        state: 'queued', reason: '', input: 0, output: 0, reserved: 0, spent: 0 };
      if (stopped) {
        j.state = 'cancelled';
        j.reason = 'Stopped before dispatch';
      }
      jobs.push(j);
      return j;
    });

    if (queued.state === 'cancelled') return queued;
    const controller = new AbortController();
    controllers.set(grant.id, controller);
    const locate = (jobs: Job[]) => {
      const j = jobs.find(row => row.id === queued.id && row.spaceId === queued.spaceId);
      if (!j) throw new Error('Missing investigation');
      return j;
    };
    try {
      for (const phase of grant.critique ? ['compare', 'critique'] as const : ['compare'] as const) {
        const request = { ...frozen, phase };
        // One UTF-8 byte per synthetic input token, including task and schema fields.
        const cost = bytes(request).length;
        const expected = responseUnits(request.excerpts);
        const dispatch = await ledger.edit(jobs => {
          const t = now();
          expire(jobs, t);
          const j = locate(jobs);
          if (!active(j)) return j;
          if (cancelled.get(j.id) === j.spaceId) {
            j.state = 'cancelled';
            j.reason = 'Stopped before dispatch';
          } else if (!authorize(grant, frozen) || utcDay(t) !== j.day) stop(j, 'Preview expired or changed');
          else if (!adapter.ready) {
            j.state = 'waiting';
            j.reason = 'Local adapter unavailable. New approval required.';
          } else if (j.input + cost > limits.input || j.attempt >= limits.calls) stop(j, 'Request limit exceeded');
          else if (expected > limits.output - j.output) stop(j, 'Output limit exceeded');
          else {
            if (!j.attempt) j.deadline = Math.min(t + limits.duration, grant.expires);
            j.state = 'running';
            j.attempt++;
            j.input += cost;
            j.reserved = grant.credits;
            if (j.reserved) j.expectedOutput = expected;
          }
          return j;
        });
        if (dispatch.state !== 'running') return dispatch;
        let reply: Reply | undefined;
        try {
          if (!controller.signal.aborted && now() < dispatch.deadline && authorize(grant, frozen) && adapter.ready) {
            const alarm = setTimeout(() => controller.abort(), Math.max(0, dispatch.deadline - now()));
            try {
              const aborted = new Promise<undefined>(resolve =>
                controller.signal.addEventListener('abort', () => resolve(undefined), { once: true }));
              reply = await Promise.race([adapter.send(structuredClone(request), controller.signal), aborted]);
            } finally { clearTimeout(alarm); }
          }
        } catch { /* A missing receipt is not evidence that a call was free. */ }
        const result = await ledger.edit(jobs => {
          expire(jobs, now());
          const j = locate(jobs);
          if (j.state !== 'running' || j.attempt !== dispatch.attempt) return j;
          if (cancelled.get(j.id) === j.spaceId) {
            j.state = 'cancelled';
            j.reason = 'Stopped by reviewer';
          } else if (!reply) stop(j, 'Missing adapter receipt');
          else {
            settle(j, reply.outputTokens);
            if (!authorize(grant, frozen)) stop(j, 'Evidence or authorization changed');
            else if (!validate(reply, request)) stop(j, 'Invalid evidence citation or response');
            else if (j.output > limits.output) stop(j, 'Output limit exceeded');
            else if (reply.outputTokens !== expected) stop(j, 'Unexpected output usage');
            else if (!grant.critique || phase === 'critique') {
              j.draft = frozen.excerpts;
              j.state = 'draft-ready';
              j.reason = 'Listing citations checked. Human assessment pending.';
            }
          }
          return j;
        });
        if (result.state !== 'running') return result;
      }
      throw new Error('Incomplete investigation');
    } finally { controllers.delete(grant.id); }
  }

  function cancel(spaceId: string, id: string) {
    cancelled.set(id, spaceId);
    return ledger.edit(jobs => {
      const j = jobs.find(job => job.id === id && job.spaceId === spaceId);
      if (j && (active(j) || j.state === 'needs reconciliation')) {
        j.state = 'cancelled';
        j.reason = 'Stopped by reviewer';
        return true;
      }
      return false;
    }).then(cancelled => {
      if (cancelled) controllers.get(id)?.abort();
      return cancelled;
    });
  }

  /** Trusted owner only. A fixed-price fixture receipt can settle usage, never output. */
  function reconcile(receipt: UsageReceipt) {
    const { spaceId, id, attempt, hash, destination, model, credits, outputTokens } = receipt;
    return ledger.edit(jobs => {
      const j = jobs.find(job => job.id === id && job.spaceId === spaceId);
      if (!j || (j.state !== 'cancelled' && j.state !== 'needs reconciliation') ||
          !j.reserved || j.reserved !== credits || j.attempt !== attempt || j.hash !== hash ||
          j.destination !== destination || j.model !== model || !valid(outputTokens) ||
          j.expectedOutput !== outputTokens) return false;
      settle(j, outputTokens);
      if (j.state === 'needs reconciliation') {
        j.state = 'failed';
        j.reason = 'Usage reconciled without a draft';
      }
      return true;
    });
  }

  function decide(spaceId: string, id: string, decision: 'retained' | 'discarded') {
    return ledger.edit(jobs => {
      const j = jobs.find(job => job.id === id && job.spaceId === spaceId);
      if (!j || j.state !== 'draft-ready' || !j.draft || j.decision) throw new Error('Stale decision');
      j.decision = decision;
      if (decision === 'discarded') delete j.draft;
    });
  }

  function history(spaceId: string) {
    return ledger.edit(jobs => {
      const t = now();
      expire(jobs, t);
      const scoped = jobs.filter(job => job.spaceId === spaceId);
      const drafts = scoped.filter(j => j.state === 'draft-ready' && j.draft && !j.decision);
      return { latest: scoped.at(-1), drafts, retained: scoped.filter(j => j.decision === 'retained'),
        used: jobs.filter(j => j.day === utcDay(t)).length };
    });
  }
  return { preview, run, cancel, reconcile, decide, history };
}
