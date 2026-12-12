import { constantTimeEqual, HttpError, isValidVideoId } from './lib';

export interface MembershipConfig {
  RAG_ACCESS_MODE?: string;
  RAG_MEMBERS_JSON?: string;
}

export function restricted(env: MembershipConfig): boolean {
  // A partial configuration must never silently select personal access.
  return 'RAG_ACCESS_MODE' in env || 'RAG_MEMBERS_JSON' in env;
}

function invalid(): never {
  throw new HttpError(503, 'Membership configuration unavailable.');
}

function deny(): never {
  throw new HttpError(403, 'Access denied.');
}

const identifier = (v: unknown): v is string =>
  typeof v === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(v);

interface Grant {
  principal: string;
  keySha256: string;
  spaceId: string;
  videoIds: string[];
}

function parseGrants(raw: string): Grant[] {
  if (typeof raw !== 'string' || raw.length > 65536) invalid();
  let rows: unknown;
  try { rows = JSON.parse(raw); } catch { invalid(); }
  if (!Array.isArray(rows) || !rows.length || rows.length > 128) invalid();
  const names = new Set<string>();
  const keys = new Set<string>();
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Object.keys(row).length !== 4 ||
        !identifier(row.principal) || names.has(row.principal) ||
        !identifier(row.spaceId) || row.spaceId === 'all' ||
        typeof row.keySha256 !== 'string' || !/^[0-9a-f]{64}$/.test(row.keySha256) || keys.has(row.keySha256) ||
        !Array.isArray(row.videoIds) || !row.videoIds.length || row.videoIds.length > 1024 ||
        !row.videoIds.every(isValidVideoId) || new Set(row.videoIds).size !== row.videoIds.length) invalid();
    names.add(row.principal);
    keys.add(row.keySha256);
  }
  return rows;
}

export interface Membership {
  authorize(body: Record<string, unknown>, ids: string[]): void;
  recheck(): void;
}

export async function authenticateMember(env: MembershipConfig, header: string | null): Promise<Membership> {
  const snapshot = env.RAG_MEMBERS_JSON;
  if (env.RAG_ACCESS_MODE !== 'members-v1' || snapshot === undefined) invalid();
  const grants = parseGrants(snapshot);
  const token = header?.match(/^Bearer ([A-Za-z0-9_-]{32,128})$/i)?.[1];
  if (!token) throw new HttpError(401, 'Unauthorized');
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  let member: Grant | undefined;
  for (const row of grants) {
    const expected = Uint8Array.from(row.keySha256.match(/../g)!, pair => parseInt(pair, 16));
    if (constantTimeEqual(digest, expected.buffer)) member = row;
  }
  if (!member) throw new HttpError(401, 'Unauthorized');
  const { spaceId, videoIds } = member;
  const allowed = new Set(videoIds);
  const recheck = () => {
    if (env.RAG_ACCESS_MODE !== 'members-v1' || env.RAG_MEMBERS_JSON !== snapshot) deny();
  };
  return {
    recheck,
    authorize(body, ids) {
      recheck();
      if ((body.spaceId !== undefined && body.spaceId !== spaceId) ||
          Object.keys(body).some(k => !['contract', 'videoIds', 'spaceId', 'query', 'filters', 'topK', 'queryVector'].includes(k)) ||
          Object.keys(body.filters ?? {}).some(k => !['category', 'tag', 'entityType'].includes(k)) ||
          !ids.every(id => allowed.has(id))) deny();
    },
  };
}
