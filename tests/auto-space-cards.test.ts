import { describe, expect, it } from 'vitest';
import { buildVideoAnalysisPrompt, parseAiAnalysisResponse } from '../src/shared/prompts';
import { DEFAULT_SPACES } from '../src/shared/spaces';
import type { VideoMetadata } from '../src/shared/types';

const META: VideoMetadata = {
  videoId: 'autoSp001',
  url: 'https://www.youtube.com/watch?v=autoSp001',
  title: 'Executive Speaking & Calm Cadence',
  channelName: 'Speaking Lab',
  channelUrl: 'https://www.youtube.com/@speakinglab',
  durationSec: 420,
  description: '',
};

describe('Auto-Space classification & Auto-Extracted Knowledge Cards', () => {
  it('injects the user Spaces list and FULL vs SIMPLE card rules into the analysis prompt', () => {
    const prompt = buildVideoAnalysisPrompt(
      META,
      '[00:00] Pause two seconds before answering hard questions.',
      [],
      0,
      {
        topicsCare: ['coding agents'],
        topicsIgnore: ['crypto'],
        categories: ['Learning'],
        spaces: DEFAULT_SPACES,
        activeSpaceId: 'dev',
      }
    );
    expect(prompt).toContain('SPACES & STRUCTURED CARDS');
    expect(prompt).toContain('id="dev"');
    expect(prompt).toContain('id="finance"');
    expect(prompt).toContain('id="mindset"');
    expect(prompt).toContain('For SIMPLE spaces, OMIT `code` completely');
  });

  it('keeps Mermaid/code snippets in FULL spaces and strips code clutter in SIMPLE spaces', () => {
    const devReply = JSON.stringify({
      tldr: 'Agent verification workflow.',
      chapters: [{ title: 'Loop', startSec: 0, endSec: 120 }],
      detectedSponsors: [],
      keyTakeaways: [],
      entities: [],
      tags: ['agents'],
      spaceId: 'dev',
      knowledgeCards: [
        {
          kind: 't3',
          title: 'Delivery Loop',
          body: 'Separate spec and verify.',
          code: 'graph LR\n  Triage --> Spec --> Ship',
          ts: '01:00',
        },
      ],
    });
    const parsedDev = parseAiAnalysisResponse(devReply, 420, ['AI & Tech'], DEFAULT_SPACES);
    expect(parsedDev.spaceId).toBe('dev');
    expect(parsedDev.knowledgeCards).toHaveLength(1);
    expect(parsedDev.knowledgeCards?.[0]?.code).toContain('graph LR');

    const mindsetReply = JSON.stringify({
      tldr: 'Pause before speaking.',
      chapters: [{ title: 'Pause', startSec: 0, endSec: 120 }],
      detectedSponsors: [],
      keyTakeaways: [],
      entities: [],
      tags: ['speaking'],
      spaceId: 'Mindset & Speaking',
      knowledgeCards: [
        {
          kind: 't1',
          title: 'Two-Second Pause',
          body: 'Pause silently before answering tough questions.',
          code: 'const unnecessary = true;',
          ts: '00:45',
        },
      ],
    });
    const parsedMindset = parseAiAnalysisResponse(mindsetReply, 420, ['Learning'], DEFAULT_SPACES);
    expect(parsedMindset.spaceId).toBe('mindset');
    expect(parsedMindset.knowledgeCards).toHaveLength(1);
    expect(parsedMindset.knowledgeCards?.[0]?.code).toBeUndefined();
  });

  it('degrades gracefully on unknown spaceId or malformed knowledgeCards', () => {
    const badReply = JSON.stringify({
      tldr: 'General video.',
      chapters: [{ title: 'Intro', startSec: 0, endSec: 60 }],
      detectedSponsors: [],
      keyTakeaways: [],
      entities: [],
      tags: [],
      spaceId: 'nonexistent-space-999',
      knowledgeCards: [{ kind: 'bogus', title: '', body: 'missing title' }, null, 'not-an-object'],
    });
    const parsed = parseAiAnalysisResponse(badReply, 420, [], DEFAULT_SPACES);
    expect(parsed.spaceId).toBeUndefined();
    expect(parsed.knowledgeCards).toBeUndefined();
  });
});
