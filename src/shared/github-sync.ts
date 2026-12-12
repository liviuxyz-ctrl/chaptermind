import { checkPullProfile, checkPullRows, checkPullTrash, importSnapshot, validPullEntry } from './kb-import';
import type { CategoryStyle, ExtensionSettings, KnowledgeEntry } from './types';
import { exportEntryToMarkdown } from './kb-storage';
import { computeEntryContentHash } from './chunker';
import { FETCH_TIMEOUTS, fetchWithTimeout } from './fetch-timeout';
import { parseGithubRateLimit, type GithubCoreRateLimit } from './limits';

const GITHUB_API_BASE = 'https://api.github.com';

export function utf8ToBase64(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export function base64ToUtf8(b64: string): string {
  const clean = b64.replace(/\s+/g, '');
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

export function parseGithubRepo(input: string): { owner: string; repo: string } {
  const trimmed = input
    .trim()
    .replace(/^https?:\/\/github\.com\//i, '')
    .replace(/\.git$/i, '')
    .replace(/^\/+|\/+$/g, '');

  const parts = trimmed.split('/').filter(Boolean);
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error('Enter GitHub repository as "owner/repo" (e.g. username/chaptermind-kb).');
  }
  return { owner: parts[0], repo: parts[1] };
}

function normalizeFolder(folder: string): string {
  return folder.trim().replace(/^\/+|\/+$/g, '') || 'knowledge-base';
}

function slugifyTitle(title: string): string {
  return (
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'video'
  );
}

function encodeGithubPath(repoPath: string): string {
  return repoPath
    .split('/')
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

export function normalizeGithubToken(raw?: string): string {
  if (!raw) return '';
  let token = raw.trim().replace(/^["']+|["']+$/g, '');
  token = token.replace(/^(?:Bearer|token)\s+/i, '').trim();
  if (!token) return '';

  if (/\s/.test(token) || token.length > 140) {
    throw new Error(
      'Token looks pasted twice or contains spaces — clear the box (Ctrl+A, Backspace) and paste once.'
    );
  }
  if (!/^(?:github_pat_|ghp_|gho_|ghu_|ghs_)/.test(token)) {
    const preview = token.slice(0, 6);
    throw new Error(
      `GitHub token should start with "github_pat_" or "ghp_" (yours starts with "${preview}..."). Clear the box and paste your GitHub Fine-grained PAT.`
    );
  }
  return token;
}

function buildHeaders(token?: string): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  const cleanToken = normalizeGithubToken(token);
  if (cleanToken) {
    headers.Authorization = `Bearer ${cleanToken}`;
  }
  return headers;
}

export interface GithubConnectionInfo {
  fullName: string;
  isPrivate: boolean;
  canPush: boolean;
  defaultBranch: string;
}

export async function testGithubConnection(
  settings: Pick<ExtensionSettings, 'githubRepo' | 'githubToken'>,
  fetchFn: typeof fetch = fetch
): Promise<GithubConnectionInfo> {
  const { owner, repo } = parseGithubRepo(settings.githubRepo);
  const res = await fetchWithTimeout(
    `${GITHUB_API_BASE}/repos/${owner}/${repo}`,
    {
      headers: buildHeaders(settings.githubToken),
      cache: 'no-store',
    },
    FETCH_TIMEOUTS.short,
    fetchFn,
    'GitHub request'
  );
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`GitHub HTTP ${res.status}: ${errText.slice(0, 220)}`);
  }
  const data = (await res.json()) as {
    full_name?: string;
    private?: boolean;
    default_branch?: string;
    permissions?: { push?: boolean };
  };
  return {
    fullName: data.full_name || `${owner}/${repo}`,
    isPrivate: Boolean(data.private),
    canPush: Boolean(data.permissions?.push),
    defaultBranch: data.default_branch || 'main',
  };
}

/**
 * GET /rate_limit with the user's token (the call itself is not counted against the limit).
 * Returns the `core` bucket used by every Contents API call of the backup.
 */
export async function fetchGithubRateLimit(
  token: string,
  fetchFn: typeof fetch = fetch
): Promise<GithubCoreRateLimit> {
  const res = await fetchWithTimeout(
    `${GITHUB_API_BASE}/rate_limit`,
    { headers: buildHeaders(token), cache: 'no-store', credentials: 'omit' },
    FETCH_TIMEOUTS.short,
    fetchFn,
    'GitHub request'
  );
  if (!res.ok) throw new Error(`GitHub answered HTTP ${res.status}`);
  const core = parseGithubRateLimit(await res.json());
  if (!core) throw new Error('GitHub reply had no core rate limit');
  return core;
}

interface GithubContentItem {
  type?: string;
  name?: string;
  path?: string;
  sha?: string;
  content?: string;
  encoding?: string;
}

async function getRemoteFile(
  owner: string,
  repo: string,
  branch: string,
  filePath: string,
  token: string,
  fetchFn: typeof fetch
): Promise<{ sha: string; text: string } | null> {
  const encodedPath = encodeGithubPath(filePath);
  const url = `${GITHUB_API_BASE}/repos/${owner}/${repo}/contents/${encodedPath}?ref=${encodeURIComponent(
    branch
  )}`;
  const res = await fetchWithTimeout(
    url,
    { headers: buildHeaders(token), cache: 'no-store' },
    FETCH_TIMEOUTS.medium,
    fetchFn,
    'GitHub request'
  );
  if (res.status === 404) return null;
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`GitHub read failed (${filePath}) HTTP ${res.status}: ${errText.slice(0, 200)}`);
  }
  const data = (await res.json()) as GithubContentItem;
  const text =
    data.content && data.encoding === 'base64' ? base64ToUtf8(data.content) : '';
  return { sha: data.sha || '', text };
}

async function upsertRemoteFile(
  owner: string,
  repo: string,
  branch: string,
  filePath: string,
  textContent: string,
  commitMessage: string,
  token: string,
  fetchFn: typeof fetch,
  checked?: { sha: string; text: string } | null
): Promise<'pushed' | 'skipped'> {
  const encodedPath = encodeGithubPath(filePath);
  const url = `${GITHUB_API_BASE}/repos/${owner}/${repo}/contents/${encodedPath}`;
  const maxAttempts = 3;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const existing = attempt === 0 && checked !== undefined ? checked :
      await getRemoteFile(owner, repo, branch, filePath, token, fetchFn);
    if (checked !== undefined && existing?.text !== checked?.text) {
      throw new Error('GitHub backup changed during upload. Fetch before retrying.');
    }
    if (existing && existing.text === textContent) {
      return 'skipped';
    }

    const body: Record<string, unknown> = {
      message: commitMessage,
      content: utf8ToBase64(textContent),
      branch,
    };
    if (existing?.sha) {
      body.sha = existing.sha;
    }

    const res = await fetchWithTimeout(
      url,
      {
        method: 'PUT',
        headers: {
          ...buildHeaders(token),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        cache: 'no-store',
      },
      FETCH_TIMEOUTS.long,
      fetchFn,
      'GitHub upload'
    );

    if (res.ok) {
      return 'pushed';
    }

    const errText = await res.text();
    if (res.status === 409 && attempt < maxAttempts - 1) {
      continue;
    }
    throw new Error(`GitHub write failed (${filePath}) HTTP ${res.status}: ${errText.slice(0, 240)}`);
  }

  return 'pushed';
}

export interface GithubIndexDocument {
  version: number;
  updatedAt: number;
  topicsIgnore: string[];
  topicsCare: string[];
  topicsAllow?: string[];
  kbCategories?: string[];
  kbCategoryMeta?: Record<string, CategoryStyle>;
  trashedVideos?: Array<{ videoId: string; trashedAt: number }>;
  videos: Array<{
    videoId: string;
    title: string;
    channelName: string;
    category?: string;
    tags?: string[];
    contentHash?: string;
    backupHash?: string;
    updatedAt: number;
  }>;
}

// Backup equality includes progress, provenance, all cues and future JSON fields.
// Keep the independent retrieval hash for older clients and embedding reuse.
export async function computeBackupHash(entry: KnowledgeEntry): Promise<string> {
  const bytes = new TextEncoder().encode(importSnapshot(entry));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

function parseBackupIndex(text: string): GithubIndexDocument {
  const index = JSON.parse(text) as GithubIndexDocument;
  if (!Array.isArray(index?.videos) || (index.version !== undefined && ![1, 2].includes(index.version)) ||
      (index.updatedAt !== undefined && (!Number.isSafeInteger(index.updatedAt) || index.updatedAt < 0))) {
    throw new Error('Invalid GitHub video index.');
  }
  checkPullProfile(index);
  checkPullTrash(index.trashedVideos);
  const seen = new Set<string>();
  for (const row of index.videos) {
    if (!row || typeof row.videoId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(row.videoId) ||
        [row.title, row.channelName, row.category].some(v => v !== undefined && typeof v !== 'string') ||
        (row.tags !== undefined && (!Array.isArray(row.tags) || row.tags.some(tag => typeof tag !== 'string'))) ||
        seen.has(row.videoId) || !Number.isSafeInteger(row.updatedAt) || row.updatedAt < 0 ||
        [row.contentHash, row.backupHash].some(hash => hash !== undefined &&
          (typeof hash !== 'string' || !/^[0-9a-f]{64}$/i.test(hash)))) {
      throw new Error('Invalid or duplicate GitHub video index record.');
    }
    seen.add(row.videoId);
  }
  return index;
}

async function listBackupIds(
  owner: string, repo: string, branch: string, folder: string, token: string, fetchFn: typeof fetch
): Promise<string[]> {
  // Fallback: list {folder}/videos directory directly
  const dirUrl = `${GITHUB_API_BASE}/repos/${owner}/${repo}/contents/${encodeGithubPath(
    `${folder}/videos`
  )}?ref=${encodeURIComponent(branch)}`;
  const res = await fetchWithTimeout(
    dirUrl,
    { headers: buildHeaders(token), cache: 'no-store' },
    FETCH_TIMEOUTS.medium,
    fetchFn,
    'GitHub request'
  );
  if (res.status === 404) return [];
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`GitHub list failed HTTP ${res.status}: ${errText.slice(0, 200)}`);
  }
  const items = (await res.json()) as GithubContentItem[];
  if (!Array.isArray(items)) throw new Error('Invalid GitHub video directory.');
  return items
    .filter((item) => item.type === 'file' && item.name?.endsWith('.json'))
    .map((item) => item.name!.replace(/\.json$/i, ''));
}

function readBackupVideo(text: string, id: string): KnowledgeEntry {
  const row: unknown = JSON.parse(text);
  if (!validPullEntry(row) || row.videoId !== id) {
    throw new Error('Invalid GitHub video file or mismatched video ID.');
  }
  return row;
}

// The video and index are separate commits. A valid file alone is insufficient
// evidence of the indexed snapshot. Older retrieval hashes do not cover all fields.
async function verifiedBackupHash(entry: KnowledgeEntry, indexed?: GithubIndexDocument['videos'][number]) {
  const hash = await computeBackupHash(entry);
  // Legacy progress-only edits could advance the index without updating the JSON.
  if ((indexed && indexed.updatedAt > entry.updatedAt) ||
      (indexed?.backupHash && (indexed.backupHash.toLowerCase() !== hash || indexed.updatedAt !== entry.updatedAt))) {
    throw new Error('GitHub video and index disagree. Check the backup before continuing.');
  }
  return hash;
}

export interface GithubPushResult {
  pushedFiles: number;
  skippedFiles: number;
  deltaSkippedVideos: number;
  videoCount: number;
  syncedHashes: Record<string, string>;
  repoUrl: string;
}

export async function pushKnowledgeBaseToGithub(
  settings: Pick<
    ExtensionSettings,
    'githubRepo' | 'githubBranch' | 'githubFolder' | 'githubToken' | 'topicsIgnore' | 'topicsCare'
  > &
    Partial<Pick<ExtensionSettings, 'topicsAllow' | 'kbCategories' | 'kbCategoryMeta'>>,
  entries: KnowledgeEntry[],
  fetchFn: typeof fetch = fetch,
  options: { forceFull?: boolean; allowEmptyOverwrite?: boolean } = {}
): Promise<GithubPushResult> {
  const token = normalizeGithubToken(settings.githubToken);
  if (!token) {
    throw new Error('GitHub token is required to push. Add a PAT in Settings → GitHub Sync.');
  }

  const { owner, repo } = parseGithubRepo(settings.githubRepo);
  const branch = settings.githubBranch.trim() || 'main';
  const folder = normalizeFolder(settings.githubFolder);
  checkPullRows(entries);
  const activeEntries = entries.filter((e) => !e.trashedAt);
  const trashedEntries = entries.filter((e) => Boolean(e.trashedAt));
  const trashedIds = new Set(trashedEntries.map((e) => e.videoId));

  const existingIndex = await getRemoteFile(owner, repo, branch, `${folder}/index.json`, token, fetchFn);
  const remote = existingIndex ? parseBackupIndex(existingIndex.text) : undefined;
  if (!remote) {
    // A missing index can mean an older directory-only backup, not an empty repository.
    const ids = await listBackupIds(owner, repo, branch, folder, token, fetchFn);
    const localIds = new Set(activeEntries.map(row => row.videoId));
    if (ids.some(id => !localIds.has(id))) {
      throw new Error('Fetch the existing GitHub video directory before creating an index.');
    }
  }
  const remoteVideos = remote?.videos ?? [];
  const indexed = new Map(remoteVideos.map(row => [row.videoId, row]));
  const trash = new Map((remote?.trashedVideos ?? []).map(row => [row.videoId, row.trashedAt]));
  const conflict = () => new Error('GitHub has a newer or conflicting backup. Fetch and review before pushing.');
  for (const row of entries) {
    const prior = indexed.get(row.videoId);
    const removed = trash.get(row.videoId);
    if (row.trashedAt) {
      if (prior && prior.updatedAt >= row.trashedAt) throw conflict();
      // A prior upload may have changed the video before its index update failed.
      // Check new or advanced tombstones before writing any file in this batch.
      if (prior || !removed || row.trashedAt > removed) {
        const file = await getRemoteFile(owner, repo, branch, `${folder}/videos/${row.videoId}.json`, token, fetchFn);
        if (prior && !file) throw new Error('Invalid GitHub backup: missing indexed video.');
        if (file) {
          const saved = readBackupVideo(file.text, row.videoId);
          if (saved.updatedAt >= row.trashedAt) throw conflict();
          if (prior?.backupHash) await verifiedBackupHash(saved, prior);
        }
      }
      trash.set(row.videoId, Math.max(removed ?? 0, row.trashedAt));
    } else {
      if ((prior && prior.updatedAt > row.updatedAt) || (removed && removed >= row.updatedAt)) throw conflict();
      trash.delete(row.videoId);
    }
  }

  // Safety guard: never overwrite a non-empty GitHub index.json with an empty local Library
  const remoteNonTrashed = remoteVideos.filter((v) => !trashedIds.has(v.videoId));
  if (activeEntries.length === 0 && remoteNonTrashed.length > 0 && !options.allowEmptyOverwrite) {
    throw new Error(
      `Refusing to overwrite GitHub index (${remoteNonTrashed.length} remote video${
        remoteNonTrashed.length === 1 ? '' : 's'
      }) with an empty local Library. Click Fetch from GitHub first.`
    );
  }

  let pushedFiles = 0;
  let skippedFiles = 0;
  let deltaSkippedVideos = 0;
  const syncedHashes: Record<string, string> = Object.create(null);
  const contentHashes = new Map<string, string>();
  const uploads: Array<{ entry: KnowledgeEntry; jsonPath: string; file: Awaited<ReturnType<typeof getRemoteFile>> }> = [];
  // Preflight every changed JSON file before any writes. A legacy retrieval hash
  // alone cannot establish equality, so read that file once during migration.
  for (const entry of activeEntries) {
    const id = entry.videoId;
    const hash = await computeBackupHash(entry);
    syncedHashes[id] = hash;
    contentHashes.set(id, await computeEntryContentHash(entry));
    const prior = indexed.get(id);
    const jsonPath = `${folder}/videos/${id}.json`;
    const indexedHash = prior?.backupHash?.toLowerCase();
    // An older JSON file cannot break a tie between divergent edits of the same age.
    if (prior && indexedHash && prior.updatedAt === entry.updatedAt && indexedHash !== hash) throw conflict();
    if (options.forceFull || indexedHash !== hash || prior?.updatedAt !== entry.updatedAt) {
      const file = await getRemoteFile(owner, repo, branch, jsonPath, token, fetchFn);
      if (prior && !file) throw new Error('Invalid GitHub backup: missing indexed video.');
      const saved = file && readBackupVideo(file.text, id);
      const equal = saved && await computeBackupHash(saved) === hash;
      if (saved && !equal && saved.updatedAt >= entry.updatedAt) throw conflict();
      if (!equal || options.forceFull || !prior) {
        uploads.push({ entry, jsonPath, file });
        continue;
      }
    }
    deltaSkippedVideos += 1;
    skippedFiles += 2;
  }
  for (const { entry, jsonPath, file } of uploads) {
    const jsonRes = await upsertRemoteFile(
      owner,
      repo,
      branch,
      jsonPath,
      JSON.stringify(entry, null, 2),
      `ChapterMind sync JSON: ${entry.title.slice(0, 60)}`,
      token,
      fetchFn,
      file
    );
    if (jsonRes === 'pushed') pushedFiles += 1;
    else skippedFiles += 1;

    const mdPath = `${folder}/notes/${entry.videoId}-${slugifyTitle(entry.title)}.md`;
    const mdRes = await upsertRemoteFile(
      owner,
      repo,
      branch,
      mdPath,
      exportEntryToMarkdown(entry),
      `ChapterMind sync Markdown: ${entry.title.slice(0, 60)}`,
      token,
      fetchFn
    );
    if (mdRes === 'pushed') pushedFiles += 1;
    else skippedFiles += 1;
  }

  const localActiveIds = new Set(activeEntries.map((e) => e.videoId));
  const preservedRemoteVideos = remoteNonTrashed.filter((v) => !localActiveIds.has(v.videoId));
  const mergedVideos: GithubIndexDocument['videos'] = [
    ...activeEntries.map((e) => ({
      videoId: e.videoId,
      title: e.title,
      channelName: e.channelName,
      category: e.category,
      tags: e.tags,
      contentHash: contentHashes.get(e.videoId),
      backupHash: syncedHashes[e.videoId],
      updatedAt: e.updatedAt,
    })),
    ...preservedRemoteVideos,
  ];

  const indexDoc: GithubIndexDocument = {
    version: 2,
    updatedAt: Date.now(),
    topicsIgnore: settings.topicsIgnore,
    topicsCare: settings.topicsCare,
    topicsAllow: settings.topicsAllow ?? [],
    kbCategories: settings.kbCategories ?? [],
    kbCategoryMeta: settings.kbCategoryMeta ?? {},
    trashedVideos: Array.from(trash, ([videoId, trashedAt]) => ({ videoId, trashedAt })),
    videos: mergedVideos,
  };

  const indexRes = await upsertRemoteFile(
    owner,
    repo,
    branch,
    `${folder}/index.json`,
    JSON.stringify(indexDoc, null, 2),
    `ChapterMind sync index (${mergedVideos.length} videos)`,
    token,
    fetchFn,
    existingIndex
  );
  if (indexRes === 'pushed') pushedFiles += 1;
  else skippedFiles += 1;

  return {
    pushedFiles,
    skippedFiles,
    deltaSkippedVideos,
    videoCount: activeEntries.length,
    syncedHashes,
    repoUrl: `https://github.com/${owner}/${repo}`,
  };
}

export interface GithubFetchResult {
  entriesToSave: KnowledgeEntry[];
  remoteInterests?: {
    topicsIgnore?: string[];
    topicsCare?: string[];
    topicsAllow?: string[];
    kbCategories?: string[];
    kbCategoryMeta?: Record<string, CategoryStyle>;
  };
  remoteTrashed?: Array<{ videoId: string; trashedAt: number }>;
  syncedHashes: Record<string, string>;
  fetchedCount: number;
  totalRemote: number;
}

export async function fetchKnowledgeBaseFromGithub(
  settings: Pick<
    ExtensionSettings,
    'githubRepo' | 'githubBranch' | 'githubFolder' | 'githubToken'
  >,
  localEntries: KnowledgeEntry[],
  fetchFn: typeof fetch = fetch
): Promise<GithubFetchResult> {
  const { owner, repo } = parseGithubRepo(settings.githubRepo);
  const branch = settings.githubBranch.trim() || 'main';
  const folder = normalizeFolder(settings.githubFolder);
  const token = settings.githubToken.trim();

  const localById = new Map<string, KnowledgeEntry>(
    localEntries.map((e) => [e.videoId, e])
  );

  let videoIds: string[] = [];
  const indexed = new Map<string, GithubIndexDocument['videos'][number]>();
  let remoteInterests: GithubFetchResult['remoteInterests'];
  let remoteTrashed: Array<{ videoId: string; trashedAt: number }> | undefined;
  const syncedHashes: Record<string, string> = Object.create(null);

  const indexFile = await getRemoteFile(
    owner,
    repo,
    branch,
    `${folder}/index.json`,
    token,
    fetchFn
  );

  if (indexFile) {
    const parsed = parseBackupIndex(indexFile.text);
    for (const row of parsed.videos) indexed.set(row.videoId, row);
    videoIds = [...indexed.keys()];
    const { topicsIgnore, topicsCare, topicsAllow, kbCategories, kbCategoryMeta } = parsed;
    if ([topicsIgnore, topicsCare, topicsAllow, kbCategories, kbCategoryMeta].some(value => value !== undefined)) {
      remoteInterests = { topicsIgnore, topicsCare, topicsAllow, kbCategories, kbCategoryMeta };
    }
    remoteTrashed = parsed.trashedVideos;
  } else {
    videoIds = await listBackupIds(owner, repo, branch, folder, token, fetchFn);
  }

  if (new Set(videoIds).size !== videoIds.length || videoIds.some(id => !/^[A-Za-z0-9_-]{1,64}$/.test(id))) {
    throw new Error('Invalid or duplicate GitHub video ID.');
  }
  const entriesToSave: KnowledgeEntry[] = [];
  for (const vid of videoIds) {
    const remoteFile = await getRemoteFile(
      owner,
      repo,
      branch,
      `${folder}/videos/${vid}.json`,
      token,
      fetchFn
    );
    if (!remoteFile?.text) throw new Error('Invalid GitHub backup: missing video file.');
    const remoteEntry = readBackupVideo(remoteFile.text, vid);
    syncedHashes[vid] = await verifiedBackupHash(remoteEntry, indexed.get(vid));

    const local = localById.get(remoteEntry.videoId);
    if (!local || (remoteEntry.updatedAt ?? 0) > (local.updatedAt ?? 0)) {
      entriesToSave.push(remoteEntry);
    }
  }

  return {
    entriesToSave,
    remoteInterests,
    remoteTrashed,
    syncedHashes,
    fetchedCount: entriesToSave.length,
    totalRemote: videoIds.length,
  };
}

// ---------------------------------------------------------------------------
// Snapped Frame Photo Sync via GitHub Contents API (frames/<videoId>/<artifactId>.webp)
// ---------------------------------------------------------------------------

const FRAME_DATA_URL_RE = /^data:(image\/(?:webp|png|jpeg));base64,([A-Za-z0-9+/=]+)$/;

type GithubRepoSettings = Pick<
  ExtensionSettings,
  'githubRepo' | 'githubBranch' | 'githubFolder' | 'githubToken'
>;

function frameGithubPath(folder: string, videoId: string, artifactId: string): string {
  const safeVid = videoId.replace(/[^A-Za-z0-9_-]/g, '');
  const safeAid = artifactId.replace(/[^A-Za-z0-9_-]/g, '');
  return `${normalizeFolder(folder)}/frames/${safeVid}/${safeAid}.webp`;
}

/** Uploads one snapped frame photo (raw base64) to GitHub under <folder>/frames/<videoId>/<artifactId>.webp. */
export async function uploadFramePhotoToGithub(
  settings: GithubRepoSettings,
  videoId: string,
  artifactId: string,
  dataUrl: string,
  fetchFn: typeof fetch = fetch
): Promise<{ ok: boolean; skipped?: boolean }> {
  const token = normalizeGithubToken(settings.githubToken);
  if (!token || !settings.githubRepo.trim()) return { ok: false };
  const m = FRAME_DATA_URL_RE.exec(dataUrl.trim());
  if (!m) return { ok: false };
  const b64 = m[2]!;
  const { owner, repo } = parseGithubRepo(settings.githubRepo);
  const branch = settings.githubBranch.trim() || 'main';
  const filePath = frameGithubPath(settings.githubFolder, videoId, artifactId);
  const encodedPath = encodeGithubPath(filePath);
  const url = `${GITHUB_API_BASE}/repos/${owner}/${repo}/contents/${encodedPath}`;

  // Check if file already exists (avoid duplicate commits)
  const checkRes = await fetchWithTimeout(
    `${url}?ref=${encodeURIComponent(branch)}`,
    { headers: buildHeaders(token), cache: 'no-store' },
    FETCH_TIMEOUTS.medium,
    fetchFn,
    'GitHub frame check'
  ).catch(() => null);
  let sha: string | undefined;
  if (checkRes?.ok) {
    const existing = (await checkRes.json().catch(() => null)) as GithubContentItem | null;
    if (existing?.content && existing.content.replace(/\s+/g, '') === b64) {
      return { ok: true, skipped: true };
    }
    sha = existing?.sha;
  }

  const putRes = await fetchWithTimeout(
    url,
    {
      method: 'PUT',
      headers: { ...buildHeaders(token), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: `ChapterMind frame photo: ${videoId}/${artifactId}`,
        content: b64,
        branch,
        ...(sha ? { sha } : {}),
      }),
      cache: 'no-store',
    },
    FETCH_TIMEOUTS.long,
    fetchFn,
    'GitHub frame upload'
  );
  return { ok: putRes.ok };
}

/** Fetches one snapped frame photo from GitHub as a data:image/webp;base64,... URL, or null on 404. */
export async function fetchFramePhotoFromGithub(
  settings: GithubRepoSettings,
  videoId: string,
  artifactId: string,
  fetchFn: typeof fetch = fetch
): Promise<string | null> {
  if (!settings.githubRepo.trim()) return null;
  const token = settings.githubToken.trim() ? normalizeGithubToken(settings.githubToken) : '';
  const { owner, repo } = parseGithubRepo(settings.githubRepo);
  const branch = settings.githubBranch.trim() || 'main';
  const filePath = frameGithubPath(settings.githubFolder, videoId, artifactId);
  const encodedPath = encodeGithubPath(filePath);
  const url = `${GITHUB_API_BASE}/repos/${owner}/${repo}/contents/${encodedPath}?ref=${encodeURIComponent(branch)}`;

  const res = await fetchWithTimeout(
    url,
    { headers: buildHeaders(token), cache: 'no-store' },
    FETCH_TIMEOUTS.medium,
    fetchFn,
    'GitHub frame fetch'
  ).catch(() => null);
  if (!res || !res.ok) return null;
  const data = (await res.json().catch(() => null)) as GithubContentItem | null;
  if (!data?.content || data.encoding !== 'base64') return null;
  const cleanB64 = data.content.replace(/\s+/g, '');
  if (!cleanB64) return null;
  return `data:image/webp;base64,${cleanB64}`;
}

/** Best-effort delete of one snapped frame photo from GitHub. */
export async function deleteFramePhotoFromGithub(
  settings: GithubRepoSettings,
  videoId: string,
  artifactId: string,
  fetchFn: typeof fetch = fetch
): Promise<void> {
  if (!settings.githubRepo.trim() || !settings.githubToken.trim()) return;
  const token = normalizeGithubToken(settings.githubToken);
  const { owner, repo } = parseGithubRepo(settings.githubRepo);
  const branch = settings.githubBranch.trim() || 'main';
  const filePath = frameGithubPath(settings.githubFolder, videoId, artifactId);
  const encodedPath = encodeGithubPath(filePath);
  const url = `${GITHUB_API_BASE}/repos/${owner}/${repo}/contents/${encodedPath}`;
  const existing = await fetchWithTimeout(
    `${url}?ref=${encodeURIComponent(branch)}`,
    { headers: buildHeaders(token), cache: 'no-store' },
    FETCH_TIMEOUTS.medium,
    fetchFn,
    'GitHub frame delete check'
  ).catch(() => null);
  if (!existing?.ok) return;
  const data = (await existing.json().catch(() => null)) as GithubContentItem | null;
  if (!data?.sha) return;
  await fetchWithTimeout(
    url,
    {
      method: 'DELETE',
      headers: { ...buildHeaders(token), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: `ChapterMind delete frame photo: ${videoId}/${artifactId}`,
        sha: data.sha,
        branch,
      }),
      cache: 'no-store',
    },
    FETCH_TIMEOUTS.medium,
    fetchFn,
    'GitHub frame delete'
  ).catch(() => {});
}
