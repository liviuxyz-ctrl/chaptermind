import frozen from './morning.json';
import { lectureSelection } from './investigation-pilot';
import type { ResearchAccess } from './research';

/** Owner-side rehearsal only. No draft is retained or approved by this fixture. */
export function lectureResearch(spaceId: string, now: number): ResearchAccess {
  return {
    caller: 'native-reviewer', jobId: crypto.randomUUID(), attempt: 1, dataClass: 'synthetic',
    snapshotVersion: 2, expires: now + 90_000, selection: lectureSelection(spaceId),
    revisedAt: frozen.items.slice(-2).map(e => e.observedAt),
    operations: ['list_sources', 'search_space', 'get_video_brief', 'compare_claims'],
    permissions: ['sources.read', 'evidence.search', 'brief.read', 'compare.preview'],
    allowance: { calls: 4, excerpts: 6, excerptBytes: 4096, payloadBytes: 16384 },
  };
}
