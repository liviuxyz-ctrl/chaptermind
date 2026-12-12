import { responseUnits, type Packet, type Reply } from './investigation';

export const generation = 'sample@r8';
export const schema = 'comparison.v1';
export type Format = 'messages.v2' | 'rows.v1';
type Excerpt = Packet['excerpts'][number];
type Row = [string, string, string, string];
export type Request =
  | { model: string; messages: [{ question: string }, { evidence: Excerpt[] }] }
  | { engine: string; query: string; rows: Row[] };
export type WireReply =
  | { model: string; claims: Excerpt[]; usage: { input: number; output: number } }
  | { engine: string; answers: Row[]; meter: [number, number] };

export function units(value: unknown) {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

export function encode(format: Format, packet: Packet): Request {
  if (format === 'messages.v2') return {
    model: generation, messages: [{ question: packet.question }, { evidence: structuredClone(packet.excerpts) }],
  };
  return { engine: generation, query: packet.question,
    rows: packet.excerpts.map(e => [e.id, e.revision, e.locator, e.text]) };
}

function excerpt([id, revision, locator, text]: Row): Excerpt {
  return { id, revision, locator, text };
}

// Both synthetic meters count the same canonical CM-106 packet and quotations.
// No storage, tools, retry policy or alternate destination is visible here.
export function fixtureReply(request: Request, input: number): WireReply {
  if ('messages' in request) {
    const claims = structuredClone(request.messages[1].evidence);
    return { model: request.model, claims, usage: { input, output: responseUnits(claims) } };
  }
  return { engine: request.engine, answers: structuredClone(request.rows),
    meter: [input, responseUnits(request.rows.map(excerpt))] };
}

export interface Measurement {
  input: number;
  output: number;
  reply: Reply;
}

// Invalid work can still have a valid meter. Missing or ambiguous usage is unresolved.
export function decode(format: Format, wire: WireReply, packet: Packet): Measurement {
  let input: number, output: number;
  if ('claims' in wire) {
    if (format !== 'messages.v2' || 'meter' in wire || !Object.hasOwn(wire, 'usage') ||
        !wire.usage || Array.isArray(wire.usage) || !Object.hasOwn(wire.usage, 'input') ||
        !Object.hasOwn(wire.usage, 'output') || Object.keys(wire.usage).length !== 2) throw new Error('Unknown usage');
    ({ input, output } = wire.usage);
  } else {
    if (format !== 'rows.v1' || 'usage' in wire || !Object.hasOwn(wire, 'meter') ||
        !Array.isArray(wire.meter) || wire.meter.length !== 2 || !Object.hasOwn(wire.meter, 0) ||
        !Object.hasOwn(wire.meter, 1) || Object.keys(wire.meter).length !== 2) throw new Error('Unknown usage');
    [input, output] = wire.meter;
  }
  if (![input, output].every(n => Number.isSafeInteger(n) && n > 0)) throw new Error('Unknown usage');
  const rejected: Reply = { model: '', citations: [], outputTokens: output };
  const expected = encode(format, packet);
  // Only an exact replay of the approved quotations is allowed. Compare the entire
  // envelope so an extra action, citation, model substitution or stale locator fails.
  const valid = input === units(packet) && output <= 500 && units(wire) <= 8192 &&
    JSON.stringify(wire) === JSON.stringify(fixtureReply(expected, input));
  return { input, output, reply: valid
    ? { model: packet.model, citations: 'claims' in wire ? wire.claims : wire.answers.map(excerpt), outputTokens: output }
    : rejected };
}
