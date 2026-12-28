/** Invented sample data for the mock tool. Typed, so it fails typecheck when the real shapes change. */
import {
  DEFAULT_SETTINGS,
  type ActiveVideoState,
  type Chapter,
  type ExtensionSettings,
  type KnowledgeEntry,
  type VideoMetadata,
} from '../src/shared/types';

export type Scenario = 'analyzed' | 'new' | 'empty';

const VIDEO_ID = 'cmMockVid01';
export const VIDEO_URL = `https://www.youtube.com/watch?v=${VIDEO_ID}`;

const meta: VideoMetadata = {
  videoId: VIDEO_ID,
  url: VIDEO_URL,
  title: 'Coding agents in practice: what worked after six months',
  channelName: 'Sample Channel',
  channelUrl: 'https://www.youtube.com/@sample',
  durationSec: 1840,
  description: 'Sample video for the ChapterMind mock tool.',
};

const topics: Array<[number, string, Chapter['relevance'], string]> = [
  [0, 'Why the team tried coding agents', 'normal', 'The backlog and the first small experiment.'],
  [210, 'Writing tasks an agent can finish', 'must_watch', 'Small scope, clear checks and one owner.'],
  [640, 'Reviewing agent pull requests', 'must_watch', 'What reviewers look at first and what they skip.'],
  [1120, 'Channel news and merch', 'skip', 'Not related to the topic.'],
  [1260, 'Costs, limits and what is next', 'normal', 'Monthly spend and the plan for next quarter.'],
];

const chapters: Chapter[] = topics.map(([startTime, title, relevance, summary], i) => ({
  id: `mock-${i}`,
  title,
  startTime,
  endTime: topics[i + 1]?.[0] ?? meta.durationSec,
  source: 'ai',
  relevance,
  summary,
  topicTags: ['coding agents'],
}));

const transcript = Array.from({ length: meta.durationSec / 10 }, (_, i) => ({
  startSec: i * 10,
  durationSec: 10,
  text: `Sample line ${i + 1} about coding agents, reviews and the way the team plans its work.`,
}));

export const sampleEntry: KnowledgeEntry = {
  videoId: VIDEO_ID,
  url: VIDEO_URL,
  title: meta.title,
  channelName: meta.channelName,
  channelUrl: meta.channelUrl,
  durationSec: meta.durationSec,
  savedAt: Date.UTC(2026, 0, 5),
  updatedAt: Date.UTC(2026, 0, 5),
  aiProviderUsed: 'openai:gpt-6.1-terra',
  tldr: 'A team shares six months of using coding agents. Small, testable tasks worked best, and careful review mattered more than the choice of model.',
  chapters,
  aiSponsors: [],
  sponsorBlockCount: 0,
  sponsorTimeStrippedSec: 0,
  keyTakeaways: [{ text: 'Small tasks with clear checks finish most often.', timestampSec: 240, source: 'analysis' }],
  entities: [],
  tags: ['coding-agents'],
  cleanedTranscript: transcript,
};

export function sampleSettings(): ExtensionSettings {
  return { ...DEFAULT_SETTINGS, apiProvider: 'openai', apiModel: 'gpt-6.1-terra', apiKey: 'mock-key', providerKeys: { openai: 'mock-key', anthropic: 'mock-key' } };
}

export function sampleState(scenario: Scenario): ActiveVideoState {
  return {
    meta,
    currentTimeSec: 312,
    paused: true,
    playbackRate: 1,
    youtubeChapters: [],
    sponsorSegments: [],
    aiSponsors: [],
    transcript,
    transcriptStatus: 'ready',
    transcriptVerification: { ok: true, confidence: 'verified', overlapRatio: 1, basis: 'video-id' },
    kbEntry: scenario === 'analyzed' ? sampleEntry : null,
  };
}
