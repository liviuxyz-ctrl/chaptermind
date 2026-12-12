/** CM-111. The local rehearsal uses UTC instants and generation-scoped sequence numbers. */
export interface FeedPayload {
  feedId: string;
  itemId: string;
  kind: 'video' | 'release' | 'benchmark' | 'paper';
  title: string;
  canonicalUrl: string;
  publishedAt: string | null;
  description: string | null;
  publisherId: string;
}

export interface FeedEvent extends FeedPayload {
  revision: string;
  generation: number;
  seq: number;
  observedAt: string;
}

export interface FeedPage {
  schema: 'feed-page.v1';
  feedId: string;
  generation: number;
  floor: number;
  after: number;
  highWater: number;
  latestSeq: number;
  items: FeedEvent[];
  next: number;
  hasMore: boolean;
  coverageVersion: number;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastOutcome: 'ok' | 'unchanged' | 'failed' | null;
  nextDueAt: string | null;
  retryAt: string | null;
  missedSlots: number;
  /** A missed poll follows this sequence. Absent on legacy envelopes. */
  lastMissedAfterSeq?: number;
  historyGap: [number, number] | null;
}

export interface PageRequest {
  feedId: string;
  limit: number;
  bootstrap?: true;
  generation?: number;
  after?: number;
  through?: number;
}

export async function revisionOf(p: FeedPayload): Promise<string> {
  const serialized = JSON.stringify(['feed-payload.v1', p.feedId, p.itemId, p.kind, p.title,
    p.canonicalUrl, p.publishedAt, p.description, p.publisherId]);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(serialized));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}
