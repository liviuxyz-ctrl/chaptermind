import { describe, expect, it } from 'vitest';
import { handleRequest, type Env, type R2BucketLike } from '../cloudflare-rag/src/index';

const TINY_WEBP_B64 = 'UklGRhAAAABXRUJQAAAAAA==';
const TINY_WEBP = `data:image/webp;base64,${TINY_WEBP_B64}`;

function makeFakeR2(): R2BucketLike & { store: Map<string, { bytes: Uint8Array; contentType?: string }> } {
  const store = new Map<string, { bytes: Uint8Array; contentType?: string }>();
  return {
    store,
    async put(key, value, opts) {
      const bytes =
        value instanceof Uint8Array
          ? value
          : value instanceof ArrayBuffer
            ? new Uint8Array(value)
            : new TextEncoder().encode(String(value));
      store.set(key, { bytes, contentType: opts?.httpMetadata?.contentType });
    },
    async get(key) {
      const hit = store.get(key);
      if (!hit) return null;
      return {
        httpMetadata: { contentType: hit.contentType },
        async arrayBuffer() {
          return hit.bytes.slice().buffer;
        },
      };
    },
    async delete(key) {
      store.delete(key);
    },
  };
}

function makeWorkerEnv(bucket?: R2BucketLike): Env {
  const noopStmt = {
    bind() {
      return this;
    },
    async first() {
      return null;
    },
    async all() {
      return { results: [] };
    },
  };
  return {
    DB: { prepare: () => noopStmt, batch: async () => [] },
    AI: { run: async () => ({}) },
    RAG_API_KEY: 'test-rag-secret-key',
    ...(bucket ? { FRAMES_BUCKET: bucket } : {}),
  };
}

describe('Cloudflare Worker R2 frame photo routes', () => {
  const ctx = { waitUntil: () => {} };
  const authHeaders = { Authorization: 'Bearer test-rag-secret-key', 'Content-Type': 'application/json' };

  it('PUT / GET / DELETE /frame-image/:videoId/:artifactId round-trips WebP cleanly via R2', async () => {
    const r2 = makeFakeR2();
    const env = makeWorkerEnv(r2);

    const putRes = await handleRequest(
      new Request('https://rag.example.workers.dev/frame-image/vid12345678/art_001', {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify({ dataUrl: TINY_WEBP }),
      }),
      env,
      ctx
    );
    expect(putRes.status).toBe(200);
    expect(r2.store.has('frames/vid12345678/art_001.webp')).toBe(true);

    const getRes = await handleRequest(
      new Request('https://rag.example.workers.dev/frame-image/vid12345678/art_001', {
        method: 'GET',
        headers: authHeaders,
      }),
      env,
      ctx
    );
    expect(getRes.status).toBe(200);
    const body = (await getRes.json()) as { ok: boolean; dataUrl: string };
    expect(body.ok).toBe(true);
    expect(body.dataUrl).toBe(TINY_WEBP);

    const delRes = await handleRequest(
      new Request('https://rag.example.workers.dev/frame-image/vid12345678/art_001', {
        method: 'DELETE',
        headers: authHeaders,
      }),
      env,
      ctx
    );
    expect(delRes.status).toBe(200);
    expect(r2.store.size).toBe(0);

    const afterGet = await handleRequest(
      new Request('https://rag.example.workers.dev/frame-image/vid12345678/art_001', {
        method: 'GET',
        headers: authHeaders,
      }),
      env,
      ctx
    );
    expect(afterGet.status).toBe(404);
  });

  it('returns 503 when FRAMES_BUCKET is not bound on the Worker', async () => {
    const env = makeWorkerEnv(undefined);
    const res = await handleRequest(
      new Request('https://rag.example.workers.dev/frame-image/vid12345678/art_001', {
        method: 'GET',
        headers: authHeaders,
      }),
      env,
      ctx
    );
    expect(res.status).toBe(503);
  });
});
