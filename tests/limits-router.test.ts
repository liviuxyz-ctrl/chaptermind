/**
 * LIMITS_GET through the real service-worker router (src/background/index.ts) with a mocked chrome.*
 * and a stubbed network: sender policy, every row group, the old-Worker (404) path, recorded AI
 * provider headers, and that no secret reaches the panel.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const RUNTIME_ID = 'cmlimitstestid';
const EXT_ORIGIN = `chrome-extension://${RUNTIME_ID}/`;

const SECRETS = {
  rag: 'rag-secret-key-0001',
  gh: 'ghp_limitsTestToken0123456789abcdef',
  ai: 'sk-proj-limitsTestKey0123456789abcdefgh',
};

const h = vi.hoisted(() => ({
  local: {} as Record<string, unknown>,
  session: {} as Record<string, unknown>,
  entries: [] as Array<{ videoId: string; trashedAt?: number }>,
  worker: { status: 200, body: {} as unknown },
  github: { status: 200, body: {} as unknown },
  fetched: [] as Array<{ url: string; auth: string | null }>,
  aiHeaders: null as Headers | null,
}));

vi.mock('../src/shared/kb-storage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/kb-storage')>();
  return { ...actual, getAllEntries: async () => h.entries, getEntry: async () => null, putEntry: async () => {}, deleteEntry: async () => {} };
});

type Listener = (msg: unknown, sender: unknown, sendResponse: (r: unknown) => void) => boolean;
let listener: Listener;

function makeStorageArea(store: Record<string, unknown>) {
  return {
    QUOTA_BYTES: 10_485_760,
    get: async (key: string) => (key in store ? { [key]: store[key] } : {}),
    set: async (items: Record<string, unknown>) => {
      Object.assign(store, structuredClone(items));
    },
    remove: async (key: string) => {
      delete store[key];
    },
    getBytesInUse: async () => JSON.stringify(store).length,
  };
}

beforeAll(async () => {
  const noopEvent = { addListener: () => {} };
  vi.stubGlobal('chrome', {
    runtime: {
      id: RUNTIME_ID,
      getURL: (p: string) => `${EXT_ORIGIN}${p}`,
      sendMessage: async () => undefined,
      onMessage: { addListener: (fn: Listener) => (listener = fn) },
      onInstalled: noopEvent,
      onStartup: noopEvent,
      getPlatformInfo: () => {},
      lastError: undefined,
    },
    storage: { local: makeStorageArea(h.local), session: makeStorageArea(h.session) },
    tabs: { query: async () => [], sendMessage: async () => undefined, create: async () => ({}), update: async () => ({}), remove: async () => {}, onRemoved: noopEvent },
    windows: { update: async () => ({}) },
  });
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    h.fetched.push({ url, auth: new Headers(init?.headers).get('Authorization') });
    const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
    if (url === 'https://rag.example.workers.dev/limits') return json(h.worker.status, h.worker.body);
    if (url === 'https://api.github.com/rate_limit') return json(h.github.status, h.github.body);
    if (url === 'https://api.openai.com/v1/chat/completions') {
      const headers: Record<string, string> = {};
      h.aiHeaders?.forEach((v, k) => (headers[k] = v));
      return json(200, { model: 'gpt-test', choices: [{ message: { content: 'hello' } }] }, headers);
    }
    return new Response('not found', { status: 404 });
  });
  await import('../src/background/index');
});

const panel = { id: RUNTIME_ID, url: `${EXT_ORIGIN}sidepanel.html` };
const youtubeTab = { id: RUNTIME_ID, url: 'https://www.youtube.com/watch?v=abc', origin: 'https://www.youtube.com', tab: { id: 11 } };

function send(msg: Record<string, unknown>, sender: unknown = panel): Promise<any> {
  return new Promise((resolve) => {
    const asyncReply = listener(msg, sender, (r) => resolve(r));
    if (!asyncReply) setTimeout(() => resolve({ __noReply: true }), 0);
  });
}

const WORKER_REPLY = {
  ok: true,
  version: 1,
  serverTime: Date.now(),
  d1: { sizeBytes: 400_000_000, videoCount: 3, chunkCount: 40, kbEntryCount: 3 },
  workersAi: { day: '2026-12-06', calls: 9, counterAvailable: true, neuronsReported: false },
  github: { configured: false },
};

beforeEach(() => {
  for (const k of Object.keys(h.local)) delete h.local[k];
  for (const k of Object.keys(h.session)) delete h.session[k];
  h.entries = [{ videoId: 'a' }, { videoId: 'b' }, { videoId: 'c', trashedAt: 5 }];
  h.worker = { status: 200, body: WORKER_REPLY };
  h.github = { status: 200, body: { resources: { core: { limit: 5000, remaining: 4900, used: 100, reset: 1_900_000_000 } } } };
  h.fetched = [];
  h.aiHeaders = null;
  h.local.chaptermind_settings = {
    apiProvider: 'openai',
    apiKey: SECRETS.ai,
    aiMode: 'api',
    githubRepo: 'owner/kb',
    githubToken: SECRETS.gh,
    ragEndpointUrl: 'https://rag.example.workers.dev',
    ragApiKey: SECRETS.rag,
  };
});

const byId = (rows: any[]) => Object.fromEntries(rows.map((r) => [r.id, r]));

describe('LIMITS_GET', () => {
  it('is refused for a YouTube content script (sender policy)', async () => {
    const res = await send({ type: 'LIMITS_GET' }, youtubeTab);
    expect(res.ok).toBe(false);
    expect(String(res.error)).toMatch(/not allowed/);
    expect(h.fetched).toEqual([]);
  });

  it('returns rows for every group from the side panel, and no secret', async () => {
    const res = await send({ type: 'LIMITS_GET' });
    expect(res.ok).toBe(true);
    expect(typeof res.checkedAt).toBe('number');
    const rows = byId(res.rows);
    expect(res.rows.map((r: any) => r.group)).toEqual([...res.rows.map((r: any) => r.group)].sort((a: string, b: string) => ['ai', 'github', 'cloudflare', 'browser'].indexOf(a) - ['ai', 'github', 'cloudflare', 'browser'].indexOf(b)));
    expect(rows['gh-ext']).toMatchObject({ used: 100, limit: 5000, state: 'ok', resetsAt: 1_900_000_000_000 });
    expect(rows['cf-d1-size']).toMatchObject({ used: 400_000_000, state: 'close' });
    expect(rows['cf-ai-calls']).toMatchObject({ used: 9, state: 'info' });
    expect(rows['cf-requests']).toMatchObject({ state: 'not-measured' });
    expect(rows['browser-local']).toMatchObject({ limit: 10_485_760, unit: 'bytes' });
    expect(rows['browser-local'].used).toBeGreaterThan(0);
    expect(rows['browser-session']).toMatchObject({ limit: 10_485_760 });
    expect(rows['browser-unsaved']).toMatchObject({ limit: 6 * 1024 * 1024 });
    expect(rows['browser-library'].note).toContain('2 videos in the Library, 1 in Trash');
    expect(rows['browser-outbox']).toMatchObject({ used: 0, limit: 2000, state: 'ok' });
    // No OpenAI reply recorded yet: say so; no AI request was made to find out.
    expect(rows['ai-openai']).toMatchObject({ state: 'not-measured' });
    expect(h.fetched.some((f) => f.url.includes('openai.com'))).toBe(false);
    // Secrets went only to their own hosts, and never back to the panel.
    expect(h.fetched.find((f) => f.url.endsWith('/limits'))?.auth).toBe(`Bearer ${SECRETS.rag}`);
    expect(h.fetched.find((f) => f.url.endsWith('/rate_limit'))?.auth).toBe(`Bearer ${SECRETS.gh}`);
    const text = JSON.stringify(res);
    for (const s of Object.values(SECRETS)) expect(text).not.toContain(s);
  });

  it('an old Worker without /limits gives one "needs redeploy" row', async () => {
    h.worker = { status: 404, body: { ok: false, error: 'Not found' } };
    const res = await send({ type: 'LIMITS_GET' });
    expect(res.ok).toBe(true);
    const cf = res.rows.filter((r: any) => r.group === 'cloudflare');
    expect(cf).toHaveLength(1);
    expect(cf[0]).toMatchObject({ id: 'cf-worker', state: 'error' });
    expect(cf[0].note).toMatch(/Worker needs redeploy/);
  });

  it('a failing Worker or GitHub check is an error row with the secret scrubbed', async () => {
    h.worker = { status: 401, body: { ok: false, error: `bad key ${SECRETS.rag}` } };
    h.github = { status: 401, body: { message: 'Bad credentials' } };
    const res = await send({ type: 'LIMITS_GET' });
    const rows = byId(res.rows);
    expect(rows['cf-worker']).toMatchObject({ state: 'error' });
    expect(rows['cf-worker'].note).toContain('HTTP 401');
    expect(rows['gh-ext']).toMatchObject({ state: 'error', note: 'GitHub answered HTTP 401.' });
    expect(JSON.stringify(res)).not.toContain(SECRETS.rag);
  });

  it('services that are not set up are "off" rows and nothing is fetched', async () => {
    h.local.chaptermind_settings = { apiProvider: 'openai', apiKey: '', aiMode: 'subscription' };
    const res = await send({ type: 'LIMITS_GET' });
    const rows = byId(res.rows);
    expect(rows['gh-ext'].state).toBe('off');
    expect(rows['cf-worker'].state).toBe('off');
    expect(rows['ai-openai'].state).toBe('off');
    expect(rows['ai-openai'].note).toBe('No OpenAI API key is set.');
    expect(h.fetched).toEqual([]);
  });

  it('shows provider rate-limit headers recorded from a normal AI call, with their age', async () => {
    h.aiHeaders = new Headers({ 'x-ratelimit-limit-requests': '100', 'x-ratelimit-remaining-requests': '5', 'x-ratelimit-reset-requests': '30s' });
    const ask = await send({ type: 'TEST_API_CONNECTION' });
    expect(ask.ok, JSON.stringify(ask)).not.toBe(false);
    // recordProviderRateLimit runs after the reply; let it finish.
    await new Promise((r) => setTimeout(r, 0));
    const res = await send({ type: 'LIMITS_GET' });
    const row = byId(res.rows)['ai-openai-requests'];
    expect(row).toMatchObject({ used: 95, limit: 100, state: 'nearly-out' });
    expect(typeof row.measuredAt).toBe('number');
    expect(h.fetched.filter((f) => f.url.includes('openai.com'))).toHaveLength(1);
  });
});
