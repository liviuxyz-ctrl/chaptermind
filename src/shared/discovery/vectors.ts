// Keep in sync with the Worker via the integrated vector conformance test.
export const BGE_QUERY_PREFIX = 'Represent this sentence for searching relevant passages: ';

/** L2-normalize and scalar-quantize a float embedding into Int8Array (-127..127). */
export function quantizeInt8(vec: ArrayLike<number>): Int8Array {
  let normSq = 0;
  for (let i = 0; i < vec.length; i++) normSq += vec[i]! * vec[i]!;
  const norm = Math.sqrt(normSq) || 1;
  const out = new Int8Array(vec.length);
  for (let i = 0; i < vec.length; i++) {
    out[i] = Math.max(-127, Math.min(127, Math.round((vec[i]! / norm) * 127)));
  }
  return out;
}

/** Cosine similarity of two int8 vectors. Mismatched lengths throw instead of silently truncating (R-5). */
export function cosineInt8(a: Int8Array, b: Int8Array): number {
  if (a.length !== b.length) {
    throw new RangeError(`Vector dimension mismatch: ${a.length} vs ${b.length}`);
  }
  if (a.length === 0) return 0;
  let dot = 0;
  let magA = 0;
  let magB = 0;
  for (let i = 0; i < a.length; i++) {
    const av = a[i]!;
    const bv = b[i]!;
    dot += av * bv;
    magA += av * av;
    magB += bv * bv;
  }
  const denom = Math.sqrt(magA) * Math.sqrt(magB);
  return denom > 0 ? dot / denom : 0;
}
