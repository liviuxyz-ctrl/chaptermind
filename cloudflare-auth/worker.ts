import { isEnvelope, validIv, type Envelope } from '../src/shared/backup-envelope';

interface Env {
  SAVES_DB?: {
    prepare(sql: string): {
      bind(...values: (string | number | null)[]): {
        all(): Promise<{ results: unknown[] }>;
      };
    };
  };
  WORKOS_CLIENT_ID: string;
  WORKOS_API_KEY: string;
  EXTENSION_ID: string;
  SESSION_KEY: string; // independent 32 random bytes, base64
}

interface Session {
  id: string;
  email: string;
  sid: string;
  expires: number;
}

const api = 'https://api.workos.com/user_management';
const bytes = (s: string) => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const encode = (s: string) => new TextEncoder().encode(s);
const reply = (status: number, body: unknown = {}) =>
  Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

function provider(env: Env, path: string, body?: object) {
  return fetch(api + path, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: 'Bearer ' + env.WORKOS_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(6000),
  });
}

interface ProviderSession {
  id: string; user_id: string; status: string; expires_at: string;
  ended_at?: string; impersonator?: unknown;
}

async function active(env: Env, session: Session) {
  const query = new URLSearchParams({ limit: '100' });
  for (let page = 0; page < 3; page++) {
    const response = await provider(env, '/users/' + session.id + '/sessions?' + query);
    if (!response.ok) throw new Error('Session lookup failed');
    const result = await response.json() as { data: ProviderSession[]; list_metadata?: { after?: string } };
    const match = result.data.find(s => s.id === session.sid);
    if (match) return match.user_id === session.id && match.status === 'active' &&
      match.ended_at == null && match.impersonator == null && Date.parse(match.expires_at) > Date.now();
    if (!result.list_metadata?.after) break;
    query.set('after', result.list_metadata.after);
  }
  return false;
}

async function exchange(env: Env, request: Request): Promise<Session | null> {
  const { code, verifier } = await request.json() as { code: string; verifier: string };
  if (typeof code !== 'string' || !code || code.length > 2048 ||
      typeof verifier !== 'string' || !/^[a-f0-9]{64}$/.test(verifier)) return null;
  const response = await provider(env, '/authenticate', {
    grant_type: 'authorization_code', client_id: env.WORKOS_CLIENT_ID,
    client_secret: env.WORKOS_API_KEY, code, code_verifier: verifier,
  });
  if (!response.ok) return null;
  const result = await response.json() as {
    user: { id: string; email: string; email_verified: boolean };
    access_token: string; impersonator?: unknown;
  };
  const { user } = result;
  // Only decode the direct TLS response from the fixed WorkOS endpoint.
  // Never take a provider JWT or identity from the caller. Confirm sid separately.
  const part = result.access_token.split('.')[1]!;
  const claims = JSON.parse(atob(part.replace(/-/g, '+').replace(/_/g, '/')));
  if (result.impersonator != null || user.email_verified !== true ||
      typeof user.email !== 'string' || !user.email || !/^user_[\w-]+$/.test(user.id) ||
      claims.client_id !== env.WORKOS_CLIENT_ID || claims.sub !== user.id ||
      typeof claims.sid !== 'string' || !claims.sid || !Number.isFinite(claims.exp) ||
      claims.exp * 1000 <= Date.now()) return null;
  return { id: user.id, email: user.email, sid: claims.sid, expires: Date.now() + 3600000 };
}

const saveFields = 'id, video_id AS videoId, timestamp_seconds AS timestampSeconds, note, space_id AS spaceId, created_at AS createdAt';
const validId = (id: unknown): id is string => typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id);

// Construct only after session verification. Route handlers never receive a raw
// binding or an owner selector, including on conflict and retry paths.
function accountStore(db: NonNullable<Env['SAVES_DB']>, owner: string) {
  return {
    recent() {
      return db.prepare(`SELECT ${saveFields} FROM saves
        WHERE owner_id = ? ORDER BY created_at DESC, id DESC LIMIT 100`).bind(owner).all();
    },
    save(id: string, videoId: string, timestampSeconds: number, note: string | null, spaceId: string | null) {
      // An identical retry returns the original row. A conflicting payload returns no row.
      return db.prepare(`INSERT INTO saves
        (owner_id, id, video_id, timestamp_seconds, note, space_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(owner_id, id) DO UPDATE SET id = excluded.id
        WHERE video_id = excluded.video_id AND timestamp_seconds = excluded.timestamp_seconds
          AND note IS excluded.note AND space_id IS excluded.space_id
        RETURNING ${saveFields}`)
        .bind(owner, id, videoId, timestampSeconds, note, spaceId, Date.now()).all();
    },
    backup(includeData: boolean) {
      const fields = includeData ? 'iv, ciphertext, created_at AS createdAt' : 'iv, created_at AS createdAt';
      return db.prepare(`SELECT ${fields} FROM connection_backups WHERE owner_id = ?`).bind(owner).all();
    },
    createBackup({ iv, ciphertext }: Envelope) {
      return db.prepare(`INSERT INTO connection_backups(owner_id, iv, ciphertext, created_at)
        VALUES (?, ?, ?, ?) ON CONFLICT(owner_id) DO NOTHING RETURNING iv, created_at AS createdAt`)
        .bind(owner, iv, ciphertext, Date.now()).all();
    },
    deleteBackup(iv: string) {
      return db.prepare('DELETE FROM connection_backups WHERE owner_id = ? AND iv = ? RETURNING iv')
        .bind(owner, iv).all();
    },
    preferences() {
      return db.prepare(`SELECT theme, target_wpm AS targetWpm FROM preferences
        WHERE owner_id = ?`).bind(owner).all();
    },
    setPreferences(theme: string, targetWpm: number) {
      return db.prepare(`INSERT INTO preferences(owner_id, theme, target_wpm) VALUES (?, ?, ?)
        ON CONFLICT(owner_id) DO UPDATE SET theme = excluded.theme, target_wpm = excluded.target_wpm
        RETURNING theme, target_wpm AS targetWpm`).bind(owner, theme, targetWpm).all();
    },
  };
}

type AccountStore = ReturnType<typeof accountStore>;

async function connectionBackup(request: Request, store: AccountStore) {
  // Requests from the panel use fixed-length JSON. Reject unbounded bodies before parsing.
  const length = Number(request.headers.get('Content-Length'));
  if (!Number.isSafeInteger(length) || length < 1 || length > 50000) return reply(413);
  const input = await request.json().catch(() => null);
  if (!input || typeof input !== 'object' || Array.isArray(input)) return reply(400);
  const keys = Object.keys(input).length;
  if (keys === 1 && (input.action === 'status' || input.action === 'read')) {
    const { results } = await store.backup(input.action === 'read');
    return reply(200, { version: 1, backup: results[0] ?? null });
  }
  if (keys === 2 && input.action === 'create' && isEnvelope(input.envelope)) {
    const { results } = await store.createBackup(input.envelope);
    return results.length ? reply(201, { version: 1, backup: results[0] }) : reply(409);
  }
  if (keys === 2 && input.action === 'delete' && validIv(input.iv)) {
    const { results } = await store.deleteBackup(input.iv);
    return results.length ? reply(200, { version: 1, backup: null }) : reply(409);
  }
  return reply(400);
}

async function preferences(request: Request, store: AccountStore) {
  if (request.method === 'GET') {
    const { results } = await store.preferences();
    return reply(200, { preferences: results[0] ?? null });
  }
  // Accept a complete, typed replacement only. Never serialize extension settings or API keys.
  const body: unknown = await request.json().catch(() => null);
  if (!body || typeof body !== 'object' || Object.keys(body).some(k => k !== 'theme' && k !== 'targetWpm')) {
    return reply(400);
  }
  const { theme, targetWpm } = body as Record<string, unknown>;
  if (typeof theme !== 'string' || !['light', 'dark', 'system'].includes(theme) ||
      typeof targetWpm !== 'number' || !Number.isInteger(targetWpm) || targetWpm < 120 || targetWpm > 280) {
    return reply(400);
  }
  const { results } = await store.setPreferences(theme, targetWpm);
  return reply(200, { preferences: results[0] });
}

async function saves(request: Request, store: AccountStore) {
  if (request.method === 'GET') {
    const { results } = await store.recent();
    return reply(200, { saves: results });
  }
  const body: unknown = await request.json().catch(() => null);
  if (!body || typeof body !== 'object' || Object.keys(body).some(k =>
    !['id', 'videoId', 'timestampSeconds', 'note', 'spaceId'].includes(k))) return reply(400);
  const { id, videoId, timestampSeconds, note = null, spaceId = null } = body as Record<string, unknown>;
  if (!validId(id) || typeof videoId !== 'string' || !/^[\w-]{11}$/.test(videoId) ||
      typeof timestampSeconds !== 'number' || !Number.isSafeInteger(timestampSeconds) || timestampSeconds < 0 ||
      (note !== null && (typeof note !== 'string' || note.length > 2000)) ||
      (spaceId !== null && !validId(spaceId))) return reply(400);

  const { results } = await store.save(id, videoId, timestampSeconds, note, spaceId);
  return results.length ? reply(200, { save: results[0] }) : reply(409);
}

async function handle(request: Request, env: Env) {
  const { pathname: path, search } = new URL(request.url);
  const privateRoute = path === '/saves' ? saves : path === '/preferences' ? preferences
    : path === '/connection-backup' ? connectionBackup : null;
  if (!privateRoute && !['/exchange', '/session', '/logout'].includes(path)) return reply(404);
  if (request.method !== 'POST' && !(privateRoute && privateRoute !== connectionBackup && request.method === 'GET')) return reply(405);
  if (!/^[a-p]{32}$/.test(env.EXTENSION_ID) ||
      request.headers.get('Origin') !== 'chrome-extension://' + env.EXTENSION_ID) return reply(403);
  if (!env.WORKOS_API_KEY || !env.WORKOS_CLIENT_ID || bytes(env.SESSION_KEY).length !== 32) return reply(503);
  const key = await crypto.subtle.importKey('raw', bytes(env.SESSION_KEY), 'AES-GCM', false, ['encrypt', 'decrypt']);
  const additionalData = encode('chaptermind/v1/' + env.WORKOS_CLIENT_ID + '/' + env.EXTENSION_ID);
  if (path === '/exchange') {
    const session = await exchange(env, request);
    if (!session || !await active(env, session)) return reply(401);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, key, encode(JSON.stringify(session)));
    return reply(200, { token: btoa(String.fromCharCode(...iv, ...new Uint8Array(sealed))) });
  }

  let session: Session;
  try {
    const bearer = request.headers.get('Authorization')?.match(/^Bearer (\S{1,4096})$/);
    if (!bearer) return reply(401);
    const data = bytes(bearer[1]!);
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: data.slice(0, 12), additionalData }, key, data.slice(12));
    session = JSON.parse(new TextDecoder().decode(plain));
  } catch { return reply(401); }
  if (session.expires <= Date.now()) return reply(401);
  if (path === '/logout') {
    const revoked = await provider(env, '/sessions/revoke', { session_id: session.sid });
    return reply(revoked.ok ? 200 : 503);
  }
  if (!await active(env, session)) return reply(401);
  if (privateRoute) {
    if (search) return reply(400);
    if (!env.SAVES_DB) return reply(503);
    return privateRoute(request, accountStore(env.SAVES_DB, session.id));
  }
  return reply(200, { id: session.id, email: session.email, expires: session.expires });
}

export default {
  async fetch(request: Request, env: Env) {
    try { return await handle(request, env); }
    catch { return reply(503); }
  },
};
