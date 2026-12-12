import { expect, it } from 'vitest';
import * as worker from '../cloudflare-rag/src/lib';
import * as app from '../src/shared/discovery/vectors';

it('keeps discovery vectors compatible with Worker indexing and scoring', () => {
  expect(app.BGE_QUERY_PREFIX).toBe(worker.BGE_QUERY_PREFIX);
  for (const size of [0, 1, 384, 768, 1024]) {
    const input = Float32Array.from({ length: size }, (_, i) => Math.cos(i * 0.3));
    const query = Float32Array.from({ length: size }, (_, i) => Math.sin(i * 0.2));
    const a = app.quantizeInt8(input);
    expect(a).toEqual(worker.quantizeInt8(input));
    for (const b of [app.quantizeInt8(query), new Int8Array(size), a]) {
      expect(app.cosineInt8(a, b)).toBe(worker.cosineInt8(a, b));
    }
    for (const api of [worker, app]) {
      expect(() => api.cosineInt8(a, new Int8Array(size + 1))).toThrow(RangeError);
    }
  }
});
