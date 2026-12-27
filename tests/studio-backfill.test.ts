import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SPACES } from '../src/shared/spaces';
import { DEFAULT_SETTINGS, type KnowledgeEntry } from '../src/shared/types';

const entryStore = new Map<string, KnowledgeEntry>();
let nextAiReply = '';
let lastAiSlot: string | undefined;

vi.mock('../src/background/services/settings-store', () => ({
  loadSettings: async () => ({ ...DEFAULT_SETTINGS, frameArtifactsEnabled: true }),
}));
vi.mock('../src/shared/kb-storage', () => ({
  getEntry: async (id: string) => entryStore.get(id) ?? null,
  getAllEntries: async () => Array.from(entryStore.values()),
  getActiveEntries: (list: KnowledgeEntry[]) => list.filter((e) => !e.trashedAt),
  getTrashedEntries: (list: KnowledgeEntry[]) => list.filter((e) => Boolean(e.trashedAt)),
  putEntry: async (e: KnowledgeEntry) => entryStore.set(e.videoId, e),
  normalizeCategoryPath: (s: string) => s.trim(),
  normalizeTag: (s: string) => s.trim().toLowerCase(),
}));
vi.mock('../src/background/services/kb-sync', () => ({
  ragAuthFrom: () => ({}),
  kbSync: { saveEntries: async () => {} },
  saveEntry: async (e: KnowledgeEntry) => {
    entryStore.set(e.videoId, e);
  },
  updateEntry: async (e: KnowledgeEntry) => {
    entryStore.set(e.videoId, e);
  },
  removeEntry: async () => {},
  purgeExpiredTrash: async () => 0,
}));
vi.mock('../src/background/services/logs', () => ({
  addActivityLog: () => {},
}));
vi.mock('../src/background/services/ai', () => ({
  runAi: async (_s: unknown, _p: unknown, _j?: boolean, _m?: string, _sig?: AbortSignal, slot?: string) => {
    lastAiSlot = slot;
    return { text: nextAiReply, label: 'test-model' };
  },
}));
vi.mock('../src/shared/spaces', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/spaces')>();
  return {
    ...actual,
    loadSpaces: async () => [...DEFAULT_SPACES],
    getActiveSpaceId: async () => 'dev',
  };
});

import { frameArtifactHandlers } from '../src/background/handlers/frame-artifact';
import { libraryHandlers } from '../src/background/handlers/library';

function seedEntry(overrides: Partial<KnowledgeEntry> = {}): KnowledgeEntry {
  const e: KnowledgeEntry = {
    videoId: 'oldVid001',
    url: 'https://www.youtube.com/watch?v=oldVid001',
    title: 'Software Factories & Spec Loops',
    channelName: 'AI Engineer',
    channelUrl: '',
    durationSec: 600,
    savedAt: 1000,
    updatedAt: 1000,
    aiProviderUsed: 'openai:gpt-4.1-mini',
    tldr: 'Keep agents reliable by separating spec, build, and deterministic verification.',
    chapters: [{ id: 'c1', title: 'Spec First', startTime: 60, endTime: 180, source: 'ai', summary: 'Write invariants before code.' }],
    aiSponsors: [],
    sponsorBlockCount: 0,
    sponsorTimeStrippedSec: 0,
    keyTakeaways: [{ text: 'Always verify with deterministic tests before shipping', timestampSec: 120 }],
    entities: [],
    tags: ['agents'],
    cleanedTranscript: [],
    frameArtifacts: [
      {
        id: 'art_old_1',
        timeSec: 145,
        kind: 'slide',
        summary: 'Agent Loop Slide',
        text: 'Step 1: Triage -> Step 2: Spec -> Step 3: Verify -> Step 4: Ship',
        createdAt: 1000,
      },
    ],
    ...overrides,
  };
  entryStore.set(e.videoId, e);
  return e;
}

describe('Studio 1-click backfill actions for old frames and videos', () => {
  beforeEach(() => {
    entryStore.clear();
    lastAiSlot = undefined;
  });

  it('FRAME_ARTIFACT_TO_MERMAID converts an old saved slide into a Mermaid diagram via diagramSvg route', async () => {
    seedEntry();
    nextAiReply = '```mermaid\ngraph LR\n  Triage --> Spec --> Verify --> Ship\n```';

    const res = await frameArtifactHandlers.FRAME_ARTIFACT_TO_MERMAID({
      type: 'FRAME_ARTIFACT_TO_MERMAID',
      videoId: 'oldVid001',
      artifactId: 'art_old_1',
    });
    expect(res.ok).toBe(true);
    expect(lastAiSlot).toBe('diagramSvg');
    if (res.ok && 'artifact' in res && res.artifact) {
      expect(res.artifact.kind).toBe('diagram');
      expect(res.artifact.text).toBe('graph LR\n  Triage --> Spec --> Verify --> Ship');
    }
  });

  it('KB_EXTRACT_CARDS extracts Mermaid-enabled cards for FULL spaces and strips code in SIMPLE spaces', async () => {
    seedEntry({ videoId: 'devOld01', spaceId: 'dev' });
    nextAiReply = JSON.stringify({
      cards: [
        {
          kind: 't3',
          title: 'Spec-First Loop',
          body: 'Separate spec and deterministic tests.',
          code: 'graph LR\n  Spec --> Build --> Verify',
          ts: '02:00',
        },
      ],
    });
    const devRes = await libraryHandlers.KB_EXTRACT_CARDS({ type: 'KB_EXTRACT_CARDS', videoId: 'devOld01' });
    expect(devRes.ok).toBe(true);
    if (devRes.ok && 'entry' in devRes && devRes.entry) {
      expect(devRes.entry.knowledgeCards).toHaveLength(1);
      expect(devRes.entry.knowledgeCards?.[0]?.code).toContain('graph LR');
    }

    seedEntry({ videoId: 'mindOld01', spaceId: 'mindset', title: 'Calm Speaking' });
    nextAiReply = JSON.stringify({
      cards: [
        {
          kind: 't1',
          title: 'Pause Two Seconds',
          body: 'Pause silently before answering hard questions.',
          code: 'const stripMe = true;',
          ts: '01:10',
        },
      ],
    });
    const mindRes = await libraryHandlers.KB_EXTRACT_CARDS({ type: 'KB_EXTRACT_CARDS', videoId: 'mindOld01' });
    expect(mindRes.ok).toBe(true);
    if (mindRes.ok && 'entry' in mindRes && mindRes.entry) {
      expect(mindRes.entry.knowledgeCards).toHaveLength(1);
      expect(mindRes.entry.knowledgeCards?.[0]?.code).toBeUndefined();
    }
  });
});
