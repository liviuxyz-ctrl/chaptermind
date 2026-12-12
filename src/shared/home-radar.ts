import { matchTopics } from './interests';
import { rankRadar, type RadarInput } from './radar';
import type { loadChannel } from './channel';

export const HOME_RADAR_KEY = 'cm.home.radar.v1';

function highlight(description: string, care: readonly string[], ignore: readonly string[]) {
  for (const line of description.split('\n')) {
    const cue = /^(?:(\d{1,2}):)?([0-5]?\d):([0-5]\d)\s+(?:[-–—]\s+)?(.{1,100})$/u.exec(line.trim());
    if (!cue) continue;
    const label = cue[4]!.trim();
    if (!matchTopics(label.toLowerCase(), care).length || matchTopics(label.toLowerCase(), ignore).length) continue;
    const seconds = Number(cue[1] ?? 0) * 3600 + Number(cue[2]) * 60 + Number(cue[3]);
    if (seconds > 0) return { seconds, label };
  }
  const intro = description.split(/\n|(?<=[.!?])\s/)[0]?.trim() ?? '';
  return { seconds: 0, label: intro.length > 130 ? intro.slice(0, 127) + '…' : intro };
}

// Only render listings from Discovery. Never mix in open tabs, saved titles or topic strings.
export function homePicks(source: Awaited<ReturnType<typeof loadChannel>>,
  profile: Omit<RadarInput, 'candidates' | 'entries'>) {
  if (!source) return [];
  const candidates = source.items.filter(i => !i.known).map(i => ({
    videoId: i.itemId, title: i.title, description: i.description ?? undefined, publishedAt: i.publishedAt.slice(0, 10),
  }));
  const { shortlist } = rankRadar({ ...profile, candidates, entries: [] });
  return shortlist.map(({ videoId, title, reason, publishedAt }) => {
    const description = candidates.find(row => row.videoId === videoId)?.description ?? '';
    // The host page only needs a warning. Keep counts, timing, Space and decisions inside Chrome.
    return { videoId, title, reason, publishedAt, ...highlight(description, profile.topicsCare, profile.topicsIgnore),
      ...(source.missedSlots > 0 ? { incomplete: true } : {}) };
  });
}
export type HomePick = ReturnType<typeof homePicks>[number];
