import { cosineInt8, quantizeInt8 } from './chunker';

// Wire version, cache bounds and score precision must match Android's SemanticVectors.
export const MODEL = 'text-embedding-3-small';
export const DIMENSIONS = 512;
export const MAX_CUES = 20_000;
export const BAD_SCOPE = 'Refresh the saved videos for this account and review the selection again.';
export const BAD_CACHE = 'These saved vectors are incompatible. Review or clear them before searching.';
export const BAD_RESPONSE = 'OpenAI did not return a complete set of usable embeddings.';
const MAX_ROWS = 512;
const MAX_VECTORS = 2048;

export function ensure(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export function record(value: unknown, message: string): Record<string, unknown> {
  ensure(value && typeof value === 'object' && !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value)), message);
  return value as Record<string, unknown>;
}

export function integer(value: unknown, min: number, max: number, message: string): number {
  ensure(typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max, message);
  return value;
}

export function videoId(value: unknown, message = BAD_SCOPE): string {
  ensure(typeof value === 'string' && /^[A-Za-z0-9_-]{11}$/.test(value), message);
  return value;
}

export function revision(value: unknown, message = BAD_SCOPE): number {
  return integer(value, 1, Number.MAX_SAFE_INTEGER, message);
}

export function active(row: Record<string, unknown>): boolean {
  return (row.trashedAt == null || row.trashedAt === 0)
    && (row.stance == null || ['', 'adopt', 'disagree', 'caveat'].some(s => s === row.stance));
}

export async function digest(text: string): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function semanticScope(origin: string, owner: string): Promise<string> {
  ensure(typeof origin === 'string' && origin.length <= 261 &&
    /^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(origin) &&
    typeof owner === 'string' && /^user_[A-Za-z0-9_-]{1,128}$/.test(owner), BAD_SCOPE);
  return digest('cm-semantic-v1\n' + origin + '\n' + owner);
}

function encode(vector: Int8Array): string {
  return btoa(String.fromCharCode(...new Uint8Array(vector.buffer, vector.byteOffset, vector.length)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function validVector(vector: Int8Array): boolean {
  let square = 0;
  for (const n of vector) {
    if (n === -128) return false;
    square += n * n;
  }
  return vector.length === DIMENSIONS && Math.abs(Math.sqrt(square) - 127) <= Math.sqrt(DIMENSIONS) / 2;
}

function decode(blob: unknown): Int8Array {
  ensure(typeof blob === 'string' && /^[A-Za-z0-9_-]{683}$/.test(blob), BAD_CACHE);
  const bytes = atob(blob.replace(/-/g, '+').replace(/_/g, '/') + '=');
  const vector = Int8Array.from(bytes, c => c.charCodeAt(0));
  ensure(encode(vector) === blob && validVector(vector), BAD_CACHE);
  return vector;
}

interface Row<T> { video: string; revision: number; source: string; segments: T }
export interface SemanticCache {
  v: 1;
  scope: string;
  model: typeof MODEL;
  dimensions: typeof DIMENSIONS;
  rows: Row<[number, string][]>[];
}
export type Rows = Map<string, Row<Map<number, Int8Array>>>;

// Accept only authenticated local cache records from the current origin and owner.
export function readRows(scope: string, cached: unknown): Rows {
  const rows: Rows = new Map();
  if (cached == null) return rows;
  const data = record(cached, BAD_CACHE);
  ensure(Object.keys(data).length === 5 && data.v === 1 && data.scope === scope &&
    data.model === MODEL && data.dimensions === DIMENSIONS &&
    Array.isArray(data.rows) && data.rows.length <= MAX_ROWS, BAD_CACHE);
  let count = 0;
  for (const value of data.rows) {
    const row = record(value, BAD_CACHE);
    const video = videoId(row.video, BAD_CACHE);
    ensure(Object.keys(row).length === 4 && !rows.has(video) &&
      typeof row.source === 'string' && /^[0-9a-f]{64}$/.test(row.source) &&
      Array.isArray(row.segments) && row.segments.length > 0 &&
      row.segments.length <= MAX_VECTORS - count, BAD_CACHE);
    const segments = new Map<number, Int8Array>();
    count += row.segments.length;
    for (const pair of row.segments) {
      ensure(Array.isArray(pair) && pair.length === 2, BAD_CACHE);
      const index = integer(pair[0], 0, MAX_CUES - 1, BAD_CACHE);
      ensure(!segments.has(index), BAD_CACHE);
      segments.set(index, decode(pair[1]));
    }
    rows.set(video, { video, revision: revision(row.revision, BAD_CACHE), source: row.source, segments });
  }
  return rows;
}

export function checkCapacity(rows: Rows, extra: number): void {
  for (const row of rows.values()) extra += row.segments.size;
  ensure(rows.size <= MAX_ROWS && extra <= MAX_VECTORS,
    'The private vector cache is full. Review saved videos or clear it before searching.');
}

export function writeRows(scope: string, rows: Rows): SemanticCache {
  checkCapacity(rows, 0);
  return { v: 1, scope, model: MODEL, dimensions: DIMENSIONS, rows: [...rows.keys()].sort().map(video => {
    const row = rows.get(video)!;
    const segments: [number, string][] = [...row.segments].sort(([a], [b]) => a - b)
      .map(([index, vector]) => [index, encode(vector)]);
    return { video, revision: row.revision, source: row.source, segments };
  }) };
}

export function similarity(a: Int8Array, b: Int8Array): number {
  return Math.round(Math.max(-1, Math.min(1, cosineInt8(a, b))) * 1_000_000) / 1_000_000;
}

export function readResponse(raw: unknown, count: number, maxTokens: number) {
  const response = record(raw, BAD_RESPONSE);
  const usage = record(response.usage, BAD_RESPONSE);
  const tokens = integer(usage.prompt_tokens, 1, maxTokens, BAD_RESPONSE);
  ensure(response.object === 'list' && response.model === MODEL && response.error == null &&
    usage.total_tokens === tokens && Array.isArray(response.data) && response.data.length === count,
    BAD_RESPONSE);
  const vectors: Int8Array[] = [];
  for (const item of response.data) {
    const part = record(item, BAD_RESPONSE);
    const index = integer(part.index, 0, count - 1, BAD_RESPONSE);
    const values = part.embedding;
    ensure(part.object === 'embedding' && !vectors[index] &&
      Array.isArray(values) && values.length === DIMENSIONS, BAD_RESPONSE);
    let square = 0;
    for (const n of values) {
      ensure(typeof n === 'number' && Math.abs(n) <= 1.001, BAD_RESPONSE);
      square += n * n;
    }
    ensure(Math.sqrt(square) >= 1e-12, BAD_RESPONSE);
    vectors[index] = quantizeInt8(values);
    ensure(validVector(vectors[index]!), BAD_RESPONSE);
  }
  return { tokens, vectors };
}
