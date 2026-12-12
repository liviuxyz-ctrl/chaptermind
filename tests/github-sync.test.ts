import { describe, expect, it } from 'vitest';
import {
  base64ToUtf8,
  computeBackupHash,
  fetchKnowledgeBaseFromGithub,
  normalizeGithubToken,
  parseGithubRepo,
  pushKnowledgeBaseToGithub,
  utf8ToBase64,
} from '../src/shared/github-sync';
import { DEFAULT_SETTINGS, type KnowledgeEntry } from '../src/shared/types';

function makeEntry(overrides: Partial<KnowledgeEntry> = {}): KnowledgeEntry {
  return {
    videoId: 'vid123',
    url: 'https://www.youtube.com/watch?v=vid123',
    title: 'Gemini 5 & Coding Agents 🚀',
    channelName: 'AI News',
    channelUrl: '',
    durationSec: 600,
    savedAt: 1000,
    updatedAt: 2000,
    aiProviderUsed: 'openai:gpt-5-mini',
    tldr: 'Covers Gemini 5 and coding agents.',
    chapters: [{ id: 'c1', title: 'Intro', startTime: 0, endTime: 120, source: 'ai' }],
    aiSponsors: [],
    sponsorBlockCount: 1,
    sponsorTimeStrippedSec: 40,
    keyTakeaways: [{ text: 'Fast coding', timestampSec: 50 }],
    entities: [{ name: 'Gemini 5', type: 'model', note: 'Frontier LLM', timestampSec: 30 }],
    tags: ['ai-news'],
    cleanedTranscript: [],
    ...overrides,
  };
}

describe('GitHub Knowledge Base Sync', () => {
  it('encodes and decodes UTF-8 strings with emojis safely', () => {
    const raw = 'Hello 世界 🚀 — ChapterMind!';
    expect(base64ToUtf8(utf8ToBase64(raw))).toBe(raw);
  });

  it('parses owner/repo and full GitHub URLs', () => {
    expect(parseGithubRepo('liviuxyz-ctrl/chaptermind-kb')).toEqual({
      owner: 'liviuxyz-ctrl',
      repo: 'chaptermind-kb',
    });
    expect(parseGithubRepo('https://github.com/liviuxyz-ctrl/chaptermind-kb.git')).toEqual({
      owner: 'liviuxyz-ctrl',
      repo: 'chaptermind-kb',
    });
  });

  it('pushes JSON, Markdown, and index.json to GitHub and skips unchanged files', async () => {
    const remoteFiles = new Map<string, { sha: string; content: string }>();

    const mockFetch = async (url: RequestInfo | URL, init?: RequestInit) => {
      const u = String(url);
      const match = u.match(/\/contents\/([^?]+)/);
      const filePath = decodeURIComponent(match?.[1] || '');
      const method = (init?.method || 'GET').toUpperCase();

      if (method === 'GET') {
        const hit = remoteFiles.get(filePath);
        if (!hit) return new Response('Not Found', { status: 404 });
        return new Response(
          JSON.stringify({ sha: hit.sha, encoding: 'base64', content: utf8ToBase64(hit.content) }),
          { status: 200 }
        );
      }

      if (method === 'PUT') {
        const body = JSON.parse(String(init?.body)) as { content: string; sha?: string };
        remoteFiles.set(filePath, {
          sha: `sha-${remoteFiles.size + 1}`,
          content: base64ToUtf8(body.content),
        });
        return new Response(JSON.stringify({ content: { path: filePath } }), { status: 201 });
      }

      return new Response('Method Not Allowed', { status: 405 });
    };

    const settings = {
      ...DEFAULT_SETTINGS,
      githubRepo: 'user/kb',
      githubBranch: 'main',
      githubFolder: 'knowledge-base',
      githubToken: 'ghp_test',
    };
    const entry = makeEntry();

    const first = await pushKnowledgeBaseToGithub(settings, [entry], mockFetch as typeof fetch);
    expect(first.pushedFiles).toBe(3); // json + md + index.json
    expect(first.skippedFiles).toBe(0);
    expect(remoteFiles.has('knowledge-base/videos/vid123.json')).toBe(true);
    expect(remoteFiles.has('knowledge-base/index.json')).toBe(true);

    // Wait briefly so updatedAt differs from first push on fast CPUs, skipping json & md
    await new Promise((r) => setTimeout(r, 5));
    const second = await pushKnowledgeBaseToGithub(settings, [entry], mockFetch as typeof fetch);
    expect(second.skippedFiles).toBe(2);
    expect(second.pushedFiles).toBe(1);
  });

  it('fetches new or newer entries and remote interests from GitHub', async () => {
    const remoteNew = makeEntry({ videoId: 'newVid', updatedAt: 5000 });
    const remoteOlder = makeEntry({ videoId: 'oldVid', updatedAt: 1000 });
    const localOlder = makeEntry({ videoId: 'oldVid', updatedAt: 3000 });

    const files = new Map<string, string>([
      [
        'knowledge-base/index.json',
        JSON.stringify({
          version: 1,
          updatedAt: 5000,
          topicsIgnore: ['crypto'],
          topicsCare: ['coding agents'],
          videos: [
            { videoId: 'newVid', title: remoteNew.title, channelName: 'AI', updatedAt: 5000 },
            { videoId: 'oldVid', title: remoteOlder.title, channelName: 'AI', updatedAt: 1000 },
          ],
        }),
      ],
      ['knowledge-base/videos/newVid.json', JSON.stringify(remoteNew)],
      ['knowledge-base/videos/oldVid.json', JSON.stringify(remoteOlder)],
    ]);

    const mockFetch = async (url: RequestInfo | URL) => {
      const match = String(url).match(/\/contents\/([^?]+)/);
      const filePath = decodeURIComponent(match?.[1] || '');
      const content = files.get(filePath);
      if (!content) return new Response('Not Found', { status: 404 });
      return new Response(
        JSON.stringify({ sha: 's1', encoding: 'base64', content: utf8ToBase64(content) }),
        { status: 200 }
      );
    };

    const res = await fetchKnowledgeBaseFromGithub(
      {
        ...DEFAULT_SETTINGS,
        githubRepo: 'user/kb',
        githubBranch: 'main',
        githubFolder: 'knowledge-base',
        githubToken: '',
      },
      [localOlder],
      mockFetch as typeof fetch
    );

    expect(res.totalRemote).toBe(2);
    expect(res.fetchedCount).toBe(1);
    expect(res.entriesToSave[0]?.videoId).toBe('newVid');
    expect(res.remoteInterests?.topicsIgnore).toEqual(['crypto']);
  });

  it('normalizes Bearer prefix and catches invalid or double-pasted GitHub tokens', () => {
    expect(normalizeGithubToken('  Bearer github_pat_abc123  ')).toBe('github_pat_abc123');
    expect(() => normalizeGithubToken('sk-proj-wrong-key')).toThrow(/github_pat_/i);
    expect(() => normalizeGithubToken('github_pat_' + 'a'.repeat(150))).toThrow(/pasted twice/i);
  });

  it('bypasses HTTP cache and retries HTTP 409 SHA conflicts automatically', async () => {
    const cacheModes: Array<RequestCache | undefined> = [];
    let indexPutCalls = 0;
    const remoteFiles = new Map<string, { sha: string; content: string }>([
      ['knowledge-base/index.json', { sha: 'stale-sha', content: '{"version":1,"videos":[]}' }],
    ]);

    const mockFetch = async (url: RequestInfo | URL, init?: RequestInit) => {
      cacheModes.push(init?.cache);
      const match = String(url).match(/\/contents\/([^?]+)/);
      const filePath = decodeURIComponent(match?.[1] || '');
      const method = (init?.method || 'GET').toUpperCase();

      if (method === 'GET') {
        const hit = remoteFiles.get(filePath);
        if (!hit) return new Response('Not Found', { status: 404 });
        return new Response(
          JSON.stringify({ sha: hit.sha, encoding: 'base64', content: utf8ToBase64(hit.content) }),
          { status: 200 }
        );
      }

      if (method === 'PUT') {
        const body = JSON.parse(String(init?.body)) as { content: string; sha?: string };
        if (filePath === 'knowledge-base/index.json') {
          indexPutCalls += 1;
          if (indexPutCalls === 1) {
            // Simulate another commit updating index.json SHA before our PUT arrived
            remoteFiles.set(filePath, { sha: 'fresh-sha', content: '{"version":1,"videos":[]}' });
            return new Response(
              JSON.stringify({ message: `${filePath} does not match ${body.sha}` }),
              { status: 409 }
            );
          }
          expect(body.sha).toBe('fresh-sha');
        }
        remoteFiles.set(filePath, {
          sha: `sha-${indexPutCalls + remoteFiles.size}`,
          content: base64ToUtf8(body.content),
        });
        return new Response(JSON.stringify({ content: { path: filePath } }), { status: 200 });
      }

      return new Response('Method Not Allowed', { status: 405 });
    };

    const settings = {
      ...DEFAULT_SETTINGS,
      githubRepo: 'user/kb',
      githubBranch: 'main',
      githubFolder: 'knowledge-base',
      githubToken: 'ghp_test',
    };
    const res = await pushKnowledgeBaseToGithub(
      settings,
      [makeEntry()],
      mockFetch as typeof fetch
    );
    expect(res.pushedFiles).toBe(3);
    expect(indexPutCalls).toBe(2);
    expect(cacheModes.every((m) => m === 'no-store')).toBe(true);
  });
});

describe('GitHub pull identity and integrity', () => {
  const settings = { ...DEFAULT_SETTINGS, githubRepo: 'fixture/kb', githubFolder: 'knowledge-base', githubToken: '' };
  const id = 'vid123';
  const encoded = (row: unknown) => Response.json({ encoding: 'base64', content: utf8ToBase64(JSON.stringify(row)) });
  it.each(['mismatch', 'malformed', 'duplicate', 'bad id', 'missing', 'trash', 'bad hash'])('rejects %s before returning a batch', async fault => {
    const video = { updatedAt: 2000, videoId: fault === 'bad id' ? '../video' : id, contentHash: fault === 'bad hash' ? true : 'a'.repeat(64) };
    const videos = fault === 'duplicate' ? [video, video] : [video];
    const index = { version: 2, videos, trashedVideos: fault === 'trash' ? [{ videoId: id, trashedAt: -1 }] : [] };
    const fetchFn = async (url: RequestInfo | URL) => {
      if (String(url).includes('index.json')) return encoded(index);
      if (fault === 'missing') return new Response('', { status: 404 });
      if (fault === 'malformed') return encoded({ ...makeEntry(), knowledgeCards: [null] });
      return encoded(makeEntry({ videoId: fault === 'mismatch' ? 'other' : video.videoId }));
    };
    await expect(fetchKnowledgeBaseFromGithub(settings, [], fetchFn)).rejects.toThrow(/invalid/i);
  });

  it('still supports the legacy directory listing without an index or card provenance', async () => {
    const entry = makeEntry({ knowledgeCards: [{ id: 'legacy', title: 'Clip', kind: 't1', body: 'Keep' }] });
    const fetchFn = async (url: RequestInfo | URL) => {
      if (String(url).includes('index.json')) return new Response('', { status: 404 });
      if (String(url).includes('vid123.json')) return encoded(entry);
      return Response.json([{ type: 'file', name: 'vid123.json' }]);
    };
    expect((await fetchKnowledgeBaseFromGithub(settings, [], fetchFn)).entriesToSave).toEqual([entry]);
  });
});

describe('full JSON backup deltas', () => {
  const settings = { ...DEFAULT_SETTINGS, githubRepo: 'fixture/kb', githubFolder: 'knowledge-base', githubToken: 'ghp_test' };
  const path = 'videos/vid123.json';
  function fixture() {
    const files = new Map<string, string>();
    const puts: string[] = [];
    const reads: string[] = [];
    const fetchFn = async (url: RequestInfo | URL, init?: RequestInit) => {
      const file = String(url).split('/knowledge-base/')[1]!.split('?')[0]!;
      if (init?.method === 'PUT') {
        puts.push(file);
        files.set(file, base64ToUtf8(JSON.parse(String(init.body)).content));
        return Response.json({});
      }
      reads.push(file);
      if (file === 'videos') return Response.json([...files.keys()].filter(k => k.startsWith('videos/'))
        .map(k => ({ name: k.slice(7), type: 'file' })));
      const text = files.get(file);
      return text === undefined ? new Response('', { status: 404 }) :
        Response.json({ sha: 'fixture', encoding: 'base64', content: utf8ToBase64(text) });
    };
    const push = (entries: KnowledgeEntry[], forceFull = false) =>
      pushKnowledgeBaseToGithub(settings, entries, fetchFn, { forceFull });
    const index = () => JSON.parse(files.get('index.json')!);
    return { files, puts, reads, push, fetchFn, index };
  }

  it('backs up progress alone, skips equal reordered JSON, and returns matching pull hashes', async () => {
    const { files, puts, reads, push, fetchFn, index } = fixture();
    const first = makeEntry();
    const initial = await push([first]);
    const contentHash = index().videos[0].contentHash;
    const watched = { ...first, watchStatus: 'watched' as const, watchedSec: 600, updatedAt: 3000 };
    const changed = await push([watched]);
    expect(JSON.parse(files.get(path)!)).toEqual(watched);
    expect(index().videos[0].contentHash).toBe(contentHash);
    expect(index().videos[0].backupHash).toBe(changed.syncedHashes.vid123);
    expect(changed.syncedHashes.vid123).not.toBe(initial.syncedHashes.vid123);
    puts.length = reads.length = 0;
    const reordered = Object.fromEntries(Object.entries(watched).reverse()) as unknown as KnowledgeEntry;
    expect((await push([reordered])).deltaSkippedVideos).toBe(1);
    expect(reads).not.toContain(path);
    expect(puts).not.toContain(path);
    expect((await fetchKnowledgeBaseFromGithub(settings, [], fetchFn)).syncedHashes).toEqual(changed.syncedHashes);
  });

  it('migrates an equal legacy row by reading the JSON once without rewriting it', async () => {
    const { files, puts, reads, push, index } = fixture();
    const row = makeEntry();
    await push([row]);
    const legacy = index();
    delete legacy.videos[0].backupHash;
    files.set('index.json', JSON.stringify(legacy));
    reads.length = puts.length = 0;
    await push([row]);
    expect(reads.filter(r => r === path)).toHaveLength(1);
    expect(puts).toEqual(['index.json']);
    expect(index().videos[0].backupHash).toMatch(/^[a-f0-9]{64}$/);
  });

  it.each(['broken', 'duplicate', 'newer', 'same time', 'newer file', 'bad hash', 'newer trash'])(
    'stops before uploading on %s remote evidence even with force enabled', async fault => {
      const { files, puts, push, index } = fixture();
      await push([makeEntry()]);
      const remote = index();
      if (fault === 'duplicate') remote.videos.push(remote.videos[0]);
      if (fault === 'newer') remote.videos[0].updatedAt = 9000;
      if (fault === 'bad hash') remote.videos[0].backupHash = 'short';
      if (fault === 'newer file') files.set(path, JSON.stringify(makeEntry({ updatedAt: 9000 })));
      if (fault === 'newer trash') remote.trashedVideos = [{ videoId: 'vid123', trashedAt: 9000 }];
      files.set('index.json', fault === 'broken' ? '{' : JSON.stringify(remote));
      puts.length = 0;
      await expect(push([makeEntry({ myTake: 'Local', updatedAt: fault === 'same time' ? 2000 : 3000 })], true))
        .rejects.toThrow();
      expect(puts).toEqual([]);
    });

  it('hashes fields that do not alter retrieved text, even without a timestamp change', async () => {
    const row = makeEntry({ knowledgeCards: [{ id: 'one', title: 'Clip', body: 'Keep', kind: 't1' }] });
    const hash = await computeBackupHash(row);
    expect(await computeBackupHash({ ...row, watchedPercent: 50 })).not.toBe(hash);
    expect(await computeBackupHash({ ...row, knowledgeCards: [{ ...row.knowledgeCards![0]!, origin: 'viewer' }] }))
      .not.toBe(hash);
    expect(await computeBackupHash({ ...row, tagsOrigin: 'viewer' })).not.toBe(hash);
  });

  it('does not hide existing files behind a new partial index', async () => {
    const { files, puts, push } = fixture();
    files.set('videos/other.json', JSON.stringify(makeEntry({ videoId: 'other' })));
    await expect(push([makeEntry()])).rejects.toThrow(/directory/);
    expect(puts).toEqual([]);
  });

  it('stops a conflict retry when the index content changed', async () => {
    const { files, fetchFn, push } = fixture();
    await push([makeEntry()]);
    let attempts = 0;
    const racingFetch = async (url: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'PUT' && String(url).endsWith('/index.json')) {
        attempts++;
        files.set('index.json', '{');
        return new Response('changed', { status: 409 });
      }
      return fetchFn(url, init);
    };
    await expect(pushKnowledgeBaseToGithub({ ...settings, topicsCare: ['new'] }, [makeEntry()], racingFetch)).rejects.toThrow(/changed/);
    expect(attempts).toBe(1);
  });

  it.each(['modern', 'legacy'])('checks the actual %s file before publishing a trash marker', async version => {
    const { files, puts, push, index } = fixture();
    await push([makeEntry()]);
    const before = index();
    if (version === 'legacy') delete before.videos[0].backupHash;
    files.set('index.json', JSON.stringify(before));
    files.set(path, JSON.stringify(makeEntry({ updatedAt: 5000, myTake: 'Interrupted push' })));
    puts.length = 0;
    await expect(push([makeEntry({ videoId: 'other' }), makeEntry({ updatedAt: 3000, trashedAt: 3000 })]))
      .rejects.toThrow();
    expect(puts).toEqual([]);
    expect(index()).toEqual(before);
  });

  it.each(['missing', 'invalid', 'equal-time'])('fails closed on %s video JSON before trashing', async fault => {
    const { files, puts, push } = fixture();
    await push([makeEntry()]);
    if (fault === 'missing') files.delete(path);
    else files.set(path, fault === 'invalid' ? '{}' : JSON.stringify(makeEntry({ updatedAt: 3000 })));
    puts.length = 0;
    await expect(push([makeEntry({ updatedAt: 3000, trashedAt: 3000 })])).rejects.toThrow();
    expect(puts).toEqual([]);
  });

  it.each([2000, 5000, 7000])('rejects a mismatched backup digest on pull with file timestamp %i', async updatedAt => {
    const { files, push, fetchFn } = fixture();
    await push([makeEntry({ updatedAt: 5000, myTake: 'Recorded' })]);
    files.set(path, JSON.stringify(makeEntry({ updatedAt, myTake: 'Different' })));
    await expect(fetchKnowledgeBaseFromGithub(settings, [], fetchFn)).rejects.toThrow(/index/i);
  });

  it.each(['modern', 'legacy'])('round-trips an intentional %s trash and newer restore', async version => {
    const { files, push, fetchFn, index } = fixture();
    const row = makeEntry();
    await push([row]);
    if (version === 'legacy') {
      const legacy = index();
      delete legacy.videos[0].backupHash;
      files.set('index.json', JSON.stringify(legacy));
    }
    expect((await fetchKnowledgeBaseFromGithub(settings, [], fetchFn)).entriesToSave).toEqual([row]);
    await push([makeEntry({ updatedAt: 3000, trashedAt: 3000 })]);
    const hidden = await fetchKnowledgeBaseFromGithub(settings, [], fetchFn);
    expect(hidden.entriesToSave).toEqual([]);
    expect(hidden.remoteTrashed).toEqual([{ videoId: 'vid123', trashedAt: 3000 }]);
    await expect(push([row])).rejects.toThrow();
    const restored = makeEntry({ updatedAt: 4000 });
    await push([restored]);
    const active = await fetchKnowledgeBaseFromGithub(settings, [], fetchFn);
    expect(active.remoteTrashed).toEqual([]);
    expect(active.entriesToSave).toEqual([restored]);
  });

  it.each([false, true])('requires same-time index agreement even when the file is stale (full %s)', async force => {
    const { files, puts, push } = fixture();
    await push([makeEntry({ updatedAt: 5000, myTake: 'Indexed' })]);
    files.set(path, JSON.stringify(makeEntry({ updatedAt: 2000 })));
    puts.length = 0;
    await expect(push([makeEntry({ updatedAt: 5000, myTake: 'Different' })], force)).rejects.toThrow(/conflict/i);
    expect(puts).toEqual([]);
  });

  it('refuses stale legacy JSON on restore and allows repair using the current local record', async () => {
    const { files, puts, push, fetchFn, index } = fixture();
    const current = makeEntry({ updatedAt: 5000, watchedSec: 501 });
    await push([current]);
    const old = index();
    delete old.videos[0].backupHash;
    files.set('index.json', JSON.stringify(old));
    files.set(path, JSON.stringify(makeEntry({ updatedAt: 2000 })));
    puts.length = 0;
    await expect(fetchKnowledgeBaseFromGithub(settings, [], fetchFn)).rejects.toThrow(/index/i);
    expect(puts).toEqual([]);
    await push([current]);
    expect((await fetchKnowledgeBaseFromGithub(settings, [], fetchFn)).entriesToSave).toEqual([current]);
  });

  it.each(['missing', 'invalid'])('detects %s JSON on full verification even with an unchanged delta index', async fault => {
    const { files, puts, push } = fixture();
    const row = makeEntry();
    await push([row]);
    if (fault === 'missing') files.delete(path);
    else files.set(path, 'invalid');
    puts.length = 0;
    await expect(push([row], true)).rejects.toThrow();
    expect(puts).toEqual([]);
  });

  it('keeps an unrelated remote trash marker on partial pushes', async () => {
    const { index, push } = fixture();
    await push([makeEntry(), makeEntry({ videoId: 'removed', trashedAt: 4000 })]);
    await push([makeEntry()]);
    expect(index().trashedVideos).toEqual([{ videoId: 'removed', trashedAt: 4000 }]);
  });
});
