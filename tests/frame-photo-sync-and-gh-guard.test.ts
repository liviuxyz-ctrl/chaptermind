import { describe, expect, it } from 'vitest';
import {
  deleteFramePhotoFromGithub,
  fetchFramePhotoFromGithub,
  pushKnowledgeBaseToGithub,
  uploadFramePhotoToGithub,
  utf8ToBase64,
  base64ToUtf8,
} from '../src/shared/github-sync';
import { DEFAULT_SETTINGS, type KnowledgeEntry } from '../src/shared/types';

const TINY_WEBP_B64 = 'UklGRhAAAABXRUJQAAAAAA==';
const TINY_WEBP = `data:image/webp;base64,${TINY_WEBP_B64}`;

describe('GitHub frame photo sync & empty-push safety guard', () => {
  const ghSettings = {
    ...DEFAULT_SETTINGS,
    githubRepo: 'user/kb',
    githubBranch: 'main',
    githubFolder: 'knowledge-base',
    githubToken: 'ghp_test',
  };

  it('uploads, skips duplicate, fetches, and deletes frame photos under frames/', async () => {
    const files = new Map<string, { sha: string; content: string }>();
    const mockFetch = async (url: RequestInfo | URL, init?: RequestInit) => {
      const m = String(url).match(/\/contents\/([^?]+)/);
      const filePath = decodeURIComponent(m?.[1] || '');
      const method = (init?.method || 'GET').toUpperCase();
      if (method === 'GET') {
        const hit = files.get(filePath);
        if (!hit) return new Response('Not Found', { status: 404 });
        return new Response(JSON.stringify({ sha: hit.sha, encoding: 'base64', content: hit.content }), {
          status: 200,
        });
      }
      if (method === 'PUT') {
        const body = JSON.parse(String(init?.body)) as { content: string };
        files.set(filePath, { sha: 'sha-frame-1', content: body.content });
        return new Response(JSON.stringify({ content: { path: filePath } }), { status: 201 });
      }
      if (method === 'DELETE') {
        files.delete(filePath);
        return new Response(JSON.stringify({ commit: { sha: 'del-1' } }), { status: 200 });
      }
      return new Response('Method Not Allowed', { status: 405 });
    };

    const up1 = await uploadFramePhotoToGithub(ghSettings, 'vid123', 'art_1', TINY_WEBP, mockFetch as typeof fetch);
    expect(up1.ok).toBe(true);
    expect(files.has('knowledge-base/frames/vid123/art_1.webp')).toBe(true);

    const up2 = await uploadFramePhotoToGithub(ghSettings, 'vid123', 'art_1', TINY_WEBP, mockFetch as typeof fetch);
    expect(up2).toEqual({ ok: true, skipped: true });

    const fetched = await fetchFramePhotoFromGithub(ghSettings, 'vid123', 'art_1', mockFetch as typeof fetch);
    expect(fetched).toBe(TINY_WEBP);

    await deleteFramePhotoFromGithub(ghSettings, 'vid123', 'art_1', mockFetch as typeof fetch);
    expect(files.size).toBe(0);
  });

  it('refuses to overwrite a non-empty GitHub index.json with an empty local Library and preserves remote-only videos', async () => {
    const remoteIndex = {
      version: 2,
      updatedAt: 5000,
      topicsIgnore: [],
      topicsCare: [],
      videos: [
        { videoId: 'remoteVid1', title: 'Remote Video 1', channelName: 'Ch1', updatedAt: 4000, contentHash: '1'.repeat(64) },
        { videoId: 'remoteVid2', title: 'Remote Video 2', channelName: 'Ch2', updatedAt: 4500, contentHash: '2'.repeat(64) },
      ],
    };
    const files = new Map<string, { sha: string; text: string }>([
      ['knowledge-base/index.json', { sha: 'sha-idx', text: JSON.stringify(remoteIndex) }],
    ]);

    const mockFetch = async (url: RequestInfo | URL, init?: RequestInit) => {
      const m = String(url).match(/\/contents\/([^?]+)/);
      const filePath = decodeURIComponent(m?.[1] || '');
      const method = (init?.method || 'GET').toUpperCase();
      if (method === 'GET') {
        const hit = files.get(filePath);
        if (!hit) return new Response('Not Found', { status: 404 });
        return new Response(
          JSON.stringify({ sha: hit.sha, encoding: 'base64', content: utf8ToBase64(hit.text) }),
          { status: 200 }
        );
      }
      if (method === 'PUT') {
        const body = JSON.parse(String(init?.body)) as { content: string };
        files.set(filePath, { sha: `sha-${files.size + 1}`, text: base64ToUtf8(body.content) });
        return new Response(JSON.stringify({ content: { path: filePath } }), { status: 200 });
      }
      return new Response('Method Not Allowed', { status: 405 });
    };

    // 1. Empty local Library must NEVER clobber remote index.json!
    await expect(
      pushKnowledgeBaseToGithub(ghSettings, [], mockFetch as typeof fetch)
    ).rejects.toThrow(/Refusing to overwrite GitHub index \(2 remote videos\)/i);

    // 2. Pushing 1 new local video preserves remote-only entries in index.json!
    const localEntry: KnowledgeEntry = {
      videoId: 'localVid3',
      url: 'https://www.youtube.com/watch?v=localVid3',
      title: 'Local Video 3',
      channelName: 'Ch3',
      channelUrl: '',
      durationSec: 300,
      savedAt: 6000,
      updatedAt: 6000,
      aiProviderUsed: 'openai:gpt-4.1-mini',
      tldr: 'New local video',
      chapters: [],
      aiSponsors: [],
      sponsorBlockCount: 0,
      sponsorTimeStrippedSec: 0,
      keyTakeaways: [],
      entities: [],
      tags: [],
      cleanedTranscript: [],
    };
    await pushKnowledgeBaseToGithub(ghSettings, [localEntry], mockFetch as typeof fetch);
    const updatedIdx = JSON.parse(files.get('knowledge-base/index.json')!.text) as {
      videos: Array<{ videoId: string }>;
    };
    expect(updatedIdx.videos.map((v) => v.videoId).sort()).toEqual(['localVid3', 'remoteVid1', 'remoteVid2']);
  });
});
