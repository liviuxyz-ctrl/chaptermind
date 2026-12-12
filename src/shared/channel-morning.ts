import type { readChannelReview } from './channel';
import { buildBrief, type Feedback } from './discovery/brief';
import type { RadarInput } from './radar';

export type MorningSource = NonNullable<Awaited<ReturnType<typeof readChannelReview>>>;
type Profile = Omit<RadarInput, 'spaceId' | 'candidates'> & { timeZone: string };

// Count local calendar boundaries, including dates on either side of DST.
function localDay(instant: string, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date(instant));
  const values = Object.fromEntries(parts.map(({type, value}) => [type, value]));
  return Date.parse(values.year + '-' + values.month + '-' + values.day);
}

/** An on-open view of the last verified file. It cannot certify publisher health. */
export function channelMorning(source: MorningSource, profile: Profile) {
  const { spaceId, snapshot, undoToken } = source;
  const { channelId, events, observedAt } = snapshot;
  const feedId = 'youtube:' + channelId;
  const missedSlots = snapshot.schema === 'chaptermind.channel.v2' ? snapshot.missedSlots : 0;
  if (!spaceId || spaceId === 'all' || !profile.spaces.some(s => s.id === spaceId)) {
    throw new Error('Missing brief Space');
  }
  const feedback: Feedback[] = source.feedback.map((decision, index) => ({
    ...decision, id: decision.id ?? 'legacy-' + index, feedId, spaceId, watchId: feedId,
  }));
  const brief = buildBrief({
    ...profile, spaceId, watchId: feedId, feedId, generation: 1, floor: 1, cursor: events.length,
    latestSeq: events.length, events, page: null, incomplete: missedSlots > 0, feedback,
  });
  const ageDays = (Date.parse(brief.localDate) - localDay(observedAt, profile.timeZone)) / 86400000;
  // The shared comparison groups by publication day. A channel can supply
  // a more precise order within that day. Preserve stable ties by ID.
  const newest = brief.newest.slice().sort((a, b) => {
    const left = a.lead.publishedAt ?? '';
    const right = b.lead.publishedAt ?? '';
    return left === right ? 0 : left < right ? 1 : -1;
  });
  const last = feedback.at(-1);
  const target = last && events.find(e => e.itemId === last.itemId && e.revision === last.revision);
  return {
    ...brief, newest, channelId, observedAt, ageDays, missedSlots, undoToken,
    undoLabel: last && target ? 'Undo ' + (last.action === 'known' ? 'Already known' : 'Useful') + ' for ' + target.title : '',
  };
}
