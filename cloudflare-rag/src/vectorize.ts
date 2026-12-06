/**
 * Optional Cloudflare Vectorize (v2) dense store.
 *
 * D1 stays the source of truth: every chunk keeps its text, FTS row and int8 vector in D1. When a
 * `VECTORIZE` binding is configured, the dense branch of /search asks Vectorize for candidate ids
 * instead of reading every vector from D1, then re-scores those candidates against the int8 vectors
 * in D1. Without the binding nothing in this file runs.
 *
 * Nothing here touches Workers-only globals, so it type-checks under both tsconfigs and runs in
 * vitest. `VectorizeLike` is a structural subset of the v2 `Vectorize` binding class in
 * @cloudflare/workers-types (see vectorize-binding-check.ts for the compile-time proof).
 */

import { decodeInt8Blob } from './lib';

/** Metadata values accepted by Vectorize (VectorizeVectorMetadataValue in workers-types). */
export type VectorizeMetadataValue = string | number | boolean | string[];

export interface VectorizeVectorLike {
  id: string;
  values: number[] | Float32Array | Float64Array;
  namespace?: string;
  metadata?: Record<string, VectorizeMetadataValue>;
}

export interface VectorizeMatchLike {
  id: string;
  score: number;
  metadata?: Record<string, unknown>;
}

export interface VectorizeQueryOptionsLike {
  topK?: number;
  namespace?: string;
  returnValues?: boolean;
  returnMetadata?: boolean | 'all' | 'indexed' | 'none';
}

/** Structural subset of the v2 `Vectorize` binding (mutations are async and return a mutationId). */
export interface VectorizeLike {
  query(
    vector: number[] | Float32Array | Float64Array,
    options?: VectorizeQueryOptionsLike
  ): Promise<{ matches: VectorizeMatchLike[]; count: number }>;
  upsert(vectors: VectorizeVectorLike[]): Promise<{ mutationId: string }>;
  deleteByIds(ids: string[]): Promise<{ mutationId: string }>;
  describe(): Promise<{ vectorCount: number; dimensions: number }>;
}

/**
 * Dimension the Vectorize index must be created with (bge-base-en-v1.5). When EMBEDDING_MODEL
 * selects another dimension the binding is ignored and D1 serves dense search.
 */
export const VECTORIZE_DIMS = 768;
/** Vectors per upsert call. Kept below the documented per-call limit for Workers bindings (1000). */
export const VECTORIZE_UPSERT_BATCH = 500;
/** Ids per deleteByIds call. */
export const VECTORIZE_DELETE_BATCH = 500;
/**
 * Vectorize returns at most 100 matches when neither values nor full metadata are requested;
 * filtered searches over-fetch up to this many candidates and post-filter in D1.
 */
export const VECTORIZE_MAX_TOP_K = 100;
/** Default and maximum rows per /admin/vectorize-backfill call. */
export const BACKFILL_DEFAULT_LIMIT = 500;
export const BACKFILL_MAX_LIMIT = 1000;
/**
 * Suffix appended to video_meta.content_hash when the D1 write succeeded but Vectorize was not
 * updated. The next /index or /sync/push of the same content then no longer matches the stored
 * hash, so it re-indexes (reusing every stored vector, no Workers AI call) and retries Vectorize.
 */
export const VECTORIZE_PENDING_SUFFIX = '#vectorize-pending';

/**
 * Vector id for a chunk: "c" + chunks.seq. Chunk ids can be up to 200 characters, beyond
 * Vectorize's 64-byte id limit; seq is the stable INTEGER PRIMARY KEY added in migration 0002.
 */
export function vectorIdForSeq(seq: number): string {
  return `c${Math.trunc(seq)}`;
}

/** Parse a vector id back to chunks.seq; null for anything this Worker did not write. */
export function seqFromVectorId(id: string): number | null {
  const m = /^c(\d{1,16})$/.exec(id);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) ? n : null;
}

/**
 * int8 (-127..127, from an L2-normalised vector) back to floats. Cosine is scale-invariant, so
 * Vectorize cosine over these values equals cosineInt8 over the stored blobs (up to float32
 * rounding). The same values are written on index and on backfill, which keeps both idempotent.
 */
export function dequantizeInt8(vec: Int8Array): number[] {
  const out = new Array<number>(vec.length);
  for (let i = 0; i < vec.length; i++) out[i] = vec[i]! / 127;
  return out;
}

export function chunked<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export interface SeqVector {
  seq: number;
  videoId: string;
  vec: Int8Array;
}

export function toVectorizeVector(row: SeqVector): VectorizeVectorLike {
  return { id: vectorIdForSeq(row.seq), values: dequantizeInt8(row.vec), metadata: { videoId: row.videoId } };
}

export async function upsertSeqVectors(index: VectorizeLike, rows: SeqVector[]): Promise<number> {
  let n = 0;
  for (const batch of chunked(rows, VECTORIZE_UPSERT_BATCH)) {
    await index.upsert(batch.map(toVectorizeVector));
    n += batch.length;
  }
  return n;
}

export async function deleteSeqVectors(index: VectorizeLike, seqs: number[]): Promise<number> {
  let n = 0;
  for (const batch of chunked(seqs, VECTORIZE_DELETE_BATCH)) {
    await index.deleteByIds(batch.map(vectorIdForSeq));
    n += batch.length;
  }
  return n;
}

/** Result of keeping Vectorize in step with a D1 write; reported as `vectorize` in responses. */
export interface VectorizeWriteReport {
  /** true when every Vectorize call for this write succeeded. */
  updated: boolean;
  upserted: number;
  deleted: number;
  /** Present when updated is false. Generic text; the detail is in the Worker log. */
  error?: string;
}

/** Parse ?cursor= and ?limit= for the backfill route. Cursor is the last chunks.seq processed. */
export function parseBackfillParams(params: URLSearchParams): { after: number; limit: number } | { error: string } {
  const rawCursor = params.get('cursor');
  let after = 0;
  if (rawCursor != null && rawCursor !== '') {
    if (!/^\d{1,16}$/.test(rawCursor) || !Number.isSafeInteger(Number(rawCursor))) return { error: 'cursor must be a non-negative integer.' };
    after = Number(rawCursor);
  }
  const rawLimit = params.get('limit');
  const n = rawLimit == null || rawLimit.trim() === '' ? NaN : Number(rawLimit);
  const limit = Number.isFinite(n) ? Math.min(Math.max(Math.floor(n), 1), BACKFILL_MAX_LIMIT) : BACKFILL_DEFAULT_LIMIT;
  return { after, limit };
}

/** Decode a D1 row into a SeqVector, or null if its vector does not have the index dimension. */
export function rowToSeqVector(
  row: { seq: number; video_id: string; vec_int8: number[] | ArrayBuffer | ArrayBufferView },
  dims: number
): SeqVector | null {
  const vec = decodeInt8Blob(row.vec_int8);
  if (vec.length !== dims) return null;
  return { seq: Number(row.seq), videoId: row.video_id, vec };
}
