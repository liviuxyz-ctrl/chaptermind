import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildSnapModeMenu } from '../src/content/strip-ui';
import { DEFAULT_SETTINGS, type ExtensionSettings, type KnowledgeEntry } from '../src/shared/types';

let mockSettings: ExtensionSettings = { ...DEFAULT_SETTINGS };
const storedEntries = new Map<string, KnowledgeEntry>();
const savedThumbs = new Map<string, string>();
let extractCalled = 0;
let duringModel: (() => void) | undefined;
let runAiSlots: Array<string | undefined> = [];

vi.mock('../src/background/services/settings-store', () => ({
  loadSettings: async () => mockSettings,
}));
vi.mock('../src/shared/kb-storage', async original => ({
  ...await original<typeof import('../src/shared/kb-storage')>(),
  getEntry: async (id: string) => storedEntries.get(id) ?? null,
}));
vi.mock('../src/shared/frame-thumbs', () => ({
  saveFrameThumb: async (id: string, dataUrl: string) => {
    savedThumbs.set(id, dataUrl);
  },
  deleteFrameThumb: async (id: string) => {
    savedThumbs.delete(id);
  },
}));
vi.mock('../src/background/services/kb-sync', () => ({
  ragAuthFrom: () => ({}),
  saveEntry: async (entry: KnowledgeEntry) => {
    storedEntries.set(entry.videoId, entry);
  },
}));
vi.mock('../src/background/services/logs', () => ({
  addActivityLog: () => {},
}));
vi.mock('../src/shared/rag-client', () => ({
  RagPermissionError: class extends Error {},
  extractFrameArtifact: async () => {
    extractCalled += 1;
    return {
      kind: 'diagram',
      summary: 'Pipeline slide',
      text: 'Triage -> Spec -> Implement -> Ship',
    };
  },
}));
vi.mock('../src/background/services/ai', () => ({
  runAi: async (_s: unknown, _p: unknown, _j?: boolean, _m?: string, _sig?: AbortSignal, slot?: string) => {
    runAiSlots.push(slot);
    duringModel?.();
    return { text: 'graph LR\n  Triage --> Spec --> Implement --> Ship', model: 'claude-sonnet-4' };
  },
}));

import { createFrameArtifact, frameArtifactHandlers } from '../src/background/handlers/frame-artifact';

const TINY_WEBP = 'data:image/webp;base64,UklGRhAAAABXRUJQAAAAAA==';

describe('3-Mode Interactive Snap Picker', () => {
  beforeEach(() => {
    mockSettings = {
      ...DEFAULT_SETTINGS,
      frameArtifactsEnabled: true,
      ragEnabled: false,
      ragEndpointUrl: '',
    };
    storedEntries.clear();
    savedThumbs.clear();
    extractCalled = 0;
    duringModel = undefined;
    runAiSlots = [];
  });

  it('exposes all 3 capture modes cleanly in the YouTube strip menu', () => {
    const withoutRag = buildSnapModeMenu(false);
    expect(withoutRag.map((m) => m.mode)).toEqual(['note', 'ocr', 'diagram']);
    expect(withoutRag[0]?.label).toMatch(/0 AI/i);
    expect(withoutRag[1]?.label).toMatch(/needs Search index/i);

    const withRag = buildSnapModeMenu(true);
    expect(withRag[1]?.label).toMatch(/Vision/i);
  });

  it('saves 0-AI Photo Note locally even when Cloudflare Worker / RAG is disabled', async () => {
    const reply = await createFrameArtifact({
      videoId: 'snapNote001',
      timeSec: 42.3,
      dataUrl: TINY_WEBP,
      mode: 'note',
      caption: 'Great architecture slide to revisit',
      title: 'Agent Architecture',
      meta: {
        videoId: 'snapNote001',
        url: 'https://www.youtube.com/watch?v=snapNote001',
        title: 'Agent Architecture',
        channelName: 'Dev Talks',
        channelUrl: 'https://www.youtube.com/@devtalks',
        durationSec: 600,
        description: '',
      },
    });
    expect(reply.ok).toBe(true);
    if (!reply.ok) return;
    expect(extractCalled).toBe(0);
    expect(runAiSlots).toEqual([]);
    expect(reply.artifact.kind).toBe('slide');
    expect(reply.artifact.summary).toBe('Great architecture slide to revisit');
    expect(savedThumbs.get(reply.artifact.id)).toBe(TINY_WEBP);
  });

  it('routes diagram mode through Vision OCR and then the separate diagramSvg AI slot', async () => {
    mockSettings = {
      ...DEFAULT_SETTINGS,
      frameArtifactsEnabled: true,
      ragEnabled: true,
      ragEndpointUrl: 'https://rag.example.workers.dev',
    };
    const reply = await createFrameArtifact({
      videoId: 'snapDiag001',
      timeSec: 95,
      dataUrl: TINY_WEBP,
      mode: 'diagram',
      title: 'Agent Architecture',
      meta: {
        videoId: 'snapDiag001',
        url: 'https://www.youtube.com/watch?v=snapDiag001',
        title: 'Agent Architecture',
        channelName: 'Dev Talks',
        channelUrl: 'https://www.youtube.com/@devtalks',
        durationSec: 600,
        description: '',
      },
    });
    expect(reply.ok).toBe(true);
    if (!reply.ok) return;
    expect(extractCalled).toBe(1);
    expect(runAiSlots).toEqual(['diagramSvg']);
    expect(reply.artifact.kind).toBe('diagram');
    expect(reply.artifact.text).toContain('graph LR');
  });

  const videoId = 'snapNote001';
  const capture = {
    videoId, timeSec: 10, dataUrl: TINY_WEBP, mode: 'note' as const, caption: 'Viewer note',
    meta: { videoId, url: '', title: 'Slide', channelName: 'Talk', channelUrl: '', durationSec: 100, description: '' },
  };
  async function seed() {
    const saved = await createFrameArtifact(capture);
    if (!saved.ok) throw new Error(saved.error);
    return saved;
  }
  const convert = (artifactId: string) => frameArtifactHandlers.FRAME_ARTIFACT_TO_MERMAID({
    type: 'FRAME_ARTIFACT_TO_MERMAID', videoId, artifactId,
  });

  it.each(['removed', 'trashed', 'replaced'])('does not save a late capture on a %s entry', async change => {
    const { entry } = await seed();
    mockSettings = { ...mockSettings, ragEnabled: true, ragEndpointUrl: 'https://rag.example.workers.dev' };
    duringModel = () => {
      if (change === 'removed') storedEntries.delete(videoId);
      else storedEntries.set(videoId, change === 'trashed' ? { ...entry, trashedAt: 123 } :
        { ...entry, savedAt: entry.savedAt + 1, frameArtifacts: [] });
    };
    expect((await createFrameArtifact({ ...capture, mode: 'diagram' })).ok).toBe(false);
    expect(savedThumbs.size).toBe(1);
    expect(storedEntries.get(videoId)?.frameArtifacts?.length ?? 0).toBe(change === 'trashed' ? 1 : 0);
  });

  it.each(['deleted', 'changed', 'trashed', 'removed'])('rejects Mermaid when the target is %s', async change => {
    const { artifact, entry } = await seed();
    duringModel = () => {
      if (change === 'removed') storedEntries.delete(videoId);
      else storedEntries.set(videoId, change === 'trashed' ? { ...entry, trashedAt: 123 } :
        { ...entry, frameArtifacts: change === 'deleted' ? [] : [{ ...artifact, text: 'Changed' }] });
    };
    expect((await convert(artifact.id)).ok).toBe(false);
    expect(storedEntries.get(videoId)?.frameArtifacts?.[0]?.kind).not.toBe('diagram');
    if (change === 'removed') expect(storedEntries.has(videoId)).toBe(false);
  });

  it('updates the correct frame after another frame and a manual note arrive', async () => {
    const { artifact, entry } = await seed();
    const other = { ...artifact, id: 'later' };
    duringModel = () => storedEntries.set(videoId, { ...entry, myTake: 'Keep', frameArtifacts: [other, artifact] });
    expect((await convert(artifact.id)).ok).toBe(true);
    expect(storedEntries.get(videoId)).toMatchObject({
      myTake: 'Keep', frameArtifacts: [other, { id: artifact.id, kind: 'diagram' }],
    });
  });

  it('serializes simultaneous first saves on the same entry', async () => {
    await Promise.all([seed(), seed()]);
    expect(storedEntries.get(videoId)?.frameArtifacts).toHaveLength(2);
  });

  it('keeps both deletions when two frames are removed together', async () => {
    const a = await seed();
    const b = await seed();
    const results = await Promise.all([a, b].map(({ artifact }) => frameArtifactHandlers.FRAME_ARTIFACT_DELETE({
      type: 'FRAME_ARTIFACT_DELETE', videoId, artifactId: artifact.id,
    })));
    expect(results.map(r => r.ok)).toEqual([true, true]);
    expect(storedEntries.get(videoId)?.frameArtifacts).toEqual([]);
    expect(savedThumbs.size).toBe(0);
  });
});
