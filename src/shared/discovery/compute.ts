import { investigation, model, responseUnits, task, type Adapter, type Job, type Ledger, type Selection } from './investigation';
import { decode, encode, generation, schema, units, type Format, type Measurement, type Request, type WireReply } from './compute-wire';

const prompt = 'p3';
const maxInput = 4000;
const maxOutput = 500;
const cues = [
  { id: 'E1', revision: '4', locator: 'transcript:[12,21)s', text: 'A short clip fits.' },
  { id: 'E2', revision: '2', locator: 'ocr:43s:crop(10,20,440,120)', text: 'Only a short clip was shown.' },
];

export function j17(): Selection {
  return { spaceId: 'lab', allowed: true, policy: 9, question: 'Can the full lecture fit?',
    evidence: cues.map(cue => ({ ...cue, spaceId: 'lab', available: true })) };
}

export function endpoint(format: Format, checkedAt: number) {
  return {
    id: 'pc-' + format, origin: 'fixture://local-pc', local: true, format, task, schema,
    generation, prompt, modality: 'text', context: 8192, output: 512, batch: 1,
    cancellation: 'signal', meter: 'canonical-bytes.v1', pricing: 'fixture.v1',
    conformance: 'j17.v1/' + format + '/' + generation, ready: true, checkedAt,
  };
}

type Endpoint = ReturnType<typeof endpoint>;
export function route(node: Endpoint, now: number) {
  if (!node.local || node.origin !== 'fixture://local-pc') return 'Private input requires local execution';
  if (!['messages.v2', 'rows.v1'].includes(node.format) || node.id !== 'pc-' + node.format ||
      node.task !== task || node.schema !== schema || node.generation !== generation || node.prompt !== prompt ||
      node.conformance !== endpoint(node.format, now).conformance) return 'Unverified task or generation';
  if (node.modality !== 'text' || node.batch !== 1 || node.cancellation !== 'signal' ||
      node.meter !== 'canonical-bytes.v1' || node.pricing !== 'fixture.v1' ||
      !Number.isSafeInteger(node.context) || node.context < maxInput + maxOutput ||
      !Number.isSafeInteger(node.output) || node.output < maxOutput) return 'Unsupported capability';
  if (!node.ready || !Number.isSafeInteger(now) || !Number.isSafeInteger(node.checkedAt) ||
      now < node.checkedAt || now - node.checkedAt > 60_000) return 'Waiting for fresh local health';
  return 'Approved local fixture';
}

interface Options {
  now(): number;
  ledger: Ledger;
  read(): Selection;
  node: Endpoint;
  /** A non-billable test credit per request. */
  credits?: 0 | 1;
  /** Changes on claim replacement or a selection switch, even when returning to lab. */
  claim(): string | null;
  send(request: Request, input: number, signal: AbortSignal): Promise<WireReply>;
}

interface Trace {
  generation: string;
  format: Format;
  elapsed: number;
  input: number;
  output: number;
  resultHash?: string;
}
type ComparisonJob = Job & { compute?: Trace };

async function digest(value: unknown) {
  const data = new TextEncoder().encode(JSON.stringify(value));
  const result = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(result), n => n.toString(16).padStart(2, '0')).join('');
}

// The aliases map to exactly two authorized observations. Missing OCR, an audio
// substitution or a different crop requires a new task, never an inferred citation.
function selection(source: Selection): Selection {
  const expected = j17();
  const valid = source.spaceId === expected.spaceId && source.policy === expected.policy &&
    source.evidence.length === cues.length && cues.every((cue, i) => {
      const row = source.evidence[i]!;
      return row.id === cue.id && row.revision === cue.revision && row.locator === cue.locator && row.text === cue.text;
    });
  const question = JSON.stringify({ prompt, schema, generation, question: source.question });
  return { ...source, question, allowed: valid && source.allowed && !!source.question.trim() };
}

/** One isolated J17 approval. The CM-106 owner remains the only admission and commit authority. */
export async function prepareComparison(options: Options) {
  const { node, now, ledger, send, credits = 0 } = options;
  const { id: destination, format } = node;
  const reason = route(node, now());
  if (reason !== 'Approved local fixture') throw new Error(reason);
  const claim = options.claim();
  if (!claim) throw new Error('Missing execution claim');
  let id: string;
  let trace: Trace | undefined;
  const eligible = () => options.claim() === claim && options.node === node && node.id === destination && node.format === format &&
    route(node, now()) === 'Approved local fixture';
  let frozen: string | undefined;
  const read = () => {
    const current = selection(options.read());
    frozen ??= JSON.stringify(current);
    return { ...current, allowed: current.allowed && eligible() };
  };

  // Include usage in the same terminal ledger edit even if the answer lost a
  // race with cancellation. A late meter can settle a hold but cannot add a draft.
  function account(jobs: ComparisonJob[]) {
    const job = jobs.find(j => j.id === id);
    if (!trace || !job || job.compute || job.attempt !== 1 || job.state === 'running') return;
    if (job.state === 'cancelled' || job.state === 'needs reconciliation') {
      job.spent += job.reserved;
      job.reserved = 0;
      job.output = trace.output;
      if (job.state === 'needs reconciliation') job.state = 'failed';
    }
    const { resultHash, ...usage } = trace;
    job.compute = job.state === 'draft-ready' ? { ...usage, resultHash } : usage;
  }
  const tracked: Ledger = {
    edit: update => ledger.edit(jobs => {
      const result = update(jobs);
      account(jobs);
      return result;
    }),
  };

  const adapter: Adapter = {
    destination, model, local: true, credits,
    get ready() { return eligible(); },
    async send(packet, signal) {
      signal.throwIfAborted();
      if (!eligible()) throw new Error('Route unavailable');
      const started = now();
      const raw = await send(encode(format, packet), units(packet), signal);
      const measured: Measurement = decode(format, raw, packet);
      const { input, output, reply } = measured;
      const resultHash = reply.model ? await digest([schema, generation, grant.hash, reply.citations]) : undefined;
      trace = { generation, format, input, output, elapsed: now() - started, resultHash };
      if (signal.aborted) await ledger.edit(account);
      return reply;
    },
  };
  const owner = investigation({ now, read, ledger: tracked, adapter, perRunCredits: 1, dailyCredits: 1 });
  const { grant, request } = await owner.preview();
  id = grant.id;
  if (units(request) > maxInput || responseUnits(request.excerpts) > maxOutput) throw new Error('J17 budget exceeded');
  return {
    preview: {
      id, inputHash: grant.hash, destination, generation, task, schema, prompt, format, reason,
      fields: encode(format, request), expires: grant.expires, maxInput, maxOutput, credits,
    },
    run: (): Promise<ComparisonJob> => owner.run(grant),
    cancel: () => owner.cancel(grant.spaceId, id),
    receipt: (resultHash: string) => ledger.edit((jobs: ComparisonJob[]) => {
      const job = jobs.find(j => j.id === id && j.spaceId === grant.spaceId);
      if (!job || job.state !== 'draft-ready' || !resultHash || job.compute?.resultHash !== resultHash ||
          JSON.stringify(selection(options.read())) !== frozen) throw new Error('Stale receipt');
      return { id, inputHash: grant.hash, ...job.compute, spent: job.spent };
    }),
  };
}
