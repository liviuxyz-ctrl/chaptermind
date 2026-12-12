import type { BriefInput, BriefSource } from './brief';
import { DiscoveryInbox } from './inbox';
import frozen from './morning.json';
import { revisionOf, type FeedEvent, type FeedPage, type FeedPayload } from './protocol';

export type MorningDay = 1 | 2;
type Listing = [id: string, date: number, title: string, description: string, path: string];
const release: Listing[] = [
  ['r1', 5, 'Engine 1 memory cap', 'Advertised limit of 12 GB.', 'engine?v=1'],
  ['r2', 4, 'Engine 2 memory cap', 'Different allocator. No long-run results.', 'engine?v=2'],
  ['r3', 10, 'Configuration guide', 'How to set a memory cap without measurements.', 'config'],
  ['rg', 7, 'Memory cap giveaway', 'Promotional listing.', 'promo'],
  ['rm', 5, 'Engine 1 memory cap', 'Advertised limit of 12 GB.', 'engine?v=1'],
];
const correction: Listing = [
  'r1', 12, 'Engine 1 memory cap correction', 'The advertised limit excludes startup.', 'engine?v=1',
];
const benchmark: Listing[] = [
  ['b1', 9, 'Engine 1 startup test', 'Measured 13 GB at startup against the memory cap.', 'test/start'],
  ['b2', 6, 'Batch size comparison', 'Peak memory at batch sizes one and four for equal audio duration.', 'test/batches'],
  ['b3', 8, 'Thermal log', 'A short clip ran hot for one minute. No memory trace.', 'test/heat'],
  ['bn', 3, 'Calendar templates', 'Printable monthly planner.', 'calendar'],
];

const instant = (date: number, time: string) => `2026-12-${String(date).padStart(2, '0')}T${time}:00.000Z`;

function listings(feedId: 'bench' | 'rel', rows: Listing[]): Promise<FeedEvent[]> {
  return Promise.all(rows.map(async (row, index) => {
    const [itemId, date, title, description, path] = row;
    const payload: FeedPayload = {
      feedId, itemId, kind: feedId === 'rel' ? 'release' : 'benchmark', title,
      canonicalUrl: 'https://example.org/' + path, publishedAt: instant(date, '05:30'), description, publisherId: feedId,
    };
    return { ...payload, seq: index + 1, generation: 7, observedAt: instant(row === correction ? 12 : 11, '06:00'),
      revision: await revisionOf(payload) };
  }));
}

function page(feedId: string, items: FeedEvent[], day: MorningDay): FeedPage {
  const poll = instant(10 + day, '06:00');
  return {
    schema: 'feed-page.v1', feedId, generation: 7, floor: 1, latestSeq: items.length, after: 0,
    highWater: items.length, items, next: items.length, hasMore: false, coverageVersion: day === 1 ? 1 : 5,
    lastAttemptAt: poll, lastSuccessAt: poll, lastOutcome: 'ok', nextDueAt: instant(10 + day, '12:00'),
    retryAt: null, missedSlots: 0, historyGap: null,
  };
}

// A frozen installation admits one bootstrap and never advances. A second tab can
// win either before pull reads the cursor or while the first tab verifies hashes.
async function replay(day: MorningDay, expected: FeedPage): Promise<FeedPage> {
  const inbox = new DiscoveryInbox('comparison-v1-day-' + day, expected.feedId);
  try {
    let saved = await inbox.snapshot();
    if (!saved.page) {
      const alreadyLoaded = new Error('Comparison already initialized');
      try {
        saved = await inbox.pull(async request => {
          if (!request.bootstrap) throw alreadyLoaded;
          if (request.feedId !== expected.feedId || request.after !== undefined || request.through !== undefined ||
              request.generation !== undefined || request.limit !== 50 || expected.items.length > request.limit) {
            throw new Error('Outside the comparison sample');
          }
          return expected;
        }, { limit: 50, maxPages: 1 });
      } catch (error) {
        if (error !== alreadyLoaded && !(error instanceof Error && error.message === 'Stale discovery response')) throw error;
        saved = await inbox.snapshot();
      }
    }
    // Both the original envelope and the history reconstructed from payloads must agree.
    if (!saved.enabled || saved.stagingCursor !== null || !saved.page ||
        JSON.stringify(saved.page) !== JSON.stringify(expected) || saved.events.length !== expected.items.length ||
        saved.events.some((event, i) => {
          const original = expected.items[i]!;
          return Object.keys(event).length !== Object.keys(original).length ||
            (Object.keys(original) as (keyof FeedEvent)[]).some(key => event[key] !== original[key]);
        })) throw new Error('Inconsistent comparison history');
    return { ...saved.page, items: saved.events };
  } finally {
    await inbox.close();
  }
}

async function sample(day: MorningDay, spaceId: string, persist: boolean): Promise<BriefInput> {
  if ((day !== 1 && day !== 2) || !spaceId.trim() || spaceId !== spaceId.trim() || spaceId === 'all') {
    throw new RangeError('Choose a comparison morning and one Space');
  }
  const lab = structuredClone((frozen as FeedPage).items.slice(0, day === 1 ? 1 : 4));
  for (const event of lab) {
    if (event.revision !== await revisionOf(event)) throw new Error('Invalid comparison revision');
  }
  const bench = await listings('bench', benchmark);
  const rel = await listings('rel', day === 1 ? release : [...release, correction]);
  async function source(feedId: string, events: FeedEvent[]): Promise<BriefSource> {
    const original = page(feedId, events, day);
    const envelope = persist ? await replay(day, original) : original;
    return { feedId, generation: 7, requestedStart: 1, events: envelope.items, cursor: envelope.next, floor: 1, page: envelope };
  }
  const upstream = [...bench, ...rel].filter(e => ['b1', 'r1', 'r2'].includes(e.itemId))
    .map(({ feedId, itemId, revision }) => ({ feedId, itemId, revision, reference: 'engine', version: itemId === 'r2' ? '2' : '1' }));
  return {
    ...await source('bench', bench), additionalSources: [await source('lab', lab), await source('rel', rel)], upstream,
    spaceId, watchId: 'lecture-memory', watchVersion: 1, timeZone: 'UTC', morning: '07:00',
    now: Date.parse(instant(10 + day, '07:15')), topicsCare: ['short clip', 'ran out of memory', 'memory cap', 'batch size'],
    topicsIgnore: ['giveaway'], feedback: [], entries: [],
  };
}

export async function comparisonSample(day: MorningDay, spaceId: string): Promise<BriefInput> {
  return sample(day, spaceId, false);
}

export async function loadComparison(day: MorningDay, spaceId: string): Promise<BriefInput> {
  return sample(day, spaceId, true);
}
