import frozen from './morning.json';
import type { FeedPage, PageRequest } from './protocol';

// The browser can only replay the checked-in sample, even when it has network access.
const source = frozen as FeedPage;
export const pilotTime = Date.parse('2026-12-12T07:15:00.000Z');
export const pilotFeed = source.feedId;

export async function readPilotPage(request: PageRequest): Promise<FeedPage> {
  const after = request.bootstrap ? source.floor - 1 : request.after;
  const through = request.through ?? source.highWater;
  if (request.feedId !== source.feedId || (!request.bootstrap && request.generation !== source.generation) ||
      after === undefined || !Number.isSafeInteger(after) || after < source.floor - 1 ||
      !Number.isSafeInteger(through) || through > source.highWater || through < after ||
      !Number.isSafeInteger(request.limit) || request.limit < 1 || request.limit > 50) {
    throw new Error('Outside the offline sample');
  }
  const next = Math.min(through, after + request.limit);
  return structuredClone({
    ...source, after, highWater: through, next, hasMore: next < through,
    items: source.items.filter(event => event.seq > after && event.seq <= next),
  });
}
