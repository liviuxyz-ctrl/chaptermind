import {
  type Channel,
  type ChannelList,
  type Subscription,
  type SubscriptionData,
  channelUrl,
  emptySubscriptions,
  phrases,
  sameSubscription,
} from './subscription-model';

export const subscriptionsKey = (spaceId: string) => 'chaptermind_subscriptions_v1:' + spaceId;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9_-]{1,80}$/i.test(value);
}

function safeChannel(value: unknown): Channel | undefined {
  if (!record(value) || typeof value.url !== 'string') return;
  const url = channelUrl(value.url);
  if (!url) return;
  const name = typeof value.name === 'string' ? value.name.trim().slice(0, 200) : '';
  return { url, name: name || url.split('/').pop()! };
}

export function readSubscriptions(value: unknown): SubscriptionData {
  if (!record(value)) return emptySubscriptions();
  const lists: ChannelList[] = [];
  for (const list of Array.isArray(value.lists) ? value.lists : []) {
    if (!record(list) || !validId(list.id) || lists.some((l) => l.id === list.id)) continue;
    if (typeof list.name !== 'string' || !list.name.trim() || !Array.isArray(list.channels)) continue;
    const channels = new Map<string, Channel>();
    for (const item of list.channels) {
      const c = safeChannel(item);
      if (c) channels.set(c.url, c);
    }
    lists.push({ id: list.id, name: list.name.trim().slice(0, 40), channels: [...channels.values()] });
  }
  if (!lists.length) lists.push(...emptySubscriptions().lists);
  const rules: Subscription[] = [];
  for (const r of Array.isArray(value.rules) ? value.rules : []) {
    if (!record(r) || !validId(r.id) || rules.some((rule) => rule.id === r.id)) continue;
    if (typeof r.terms !== 'string' || typeof r.until !== 'string' || typeof r.url !== 'string') continue;
    if (r.until && !/^\d{4}-\d{2}-\d{2}$/.test(r.until)) continue;
    const channel = safeChannel(r);
    const list = lists.find((l) => l.id === r.listId);
    // A corrupt channel or missing list must never widen a follow to the entire Space.
    if ((r.url && !channel) || (r.listId != null && !list) || (channel && list)) continue;
    const terms = phrases(r.terms).join(', ');
    const name = channel?.name || list?.name || terms;
    if (!name) continue;
    const rule: Subscription = {
      id: r.id,
      name,
      url: channel?.url ?? '',
      terms,
      until: r.until,
      listId: list?.id,
    };
    if (!rules.some((o) => sameSubscription(o, rule))) rules.push(rule);
  }
  const history = Array.isArray(value.history)
    ? value.history.filter((id): id is string => typeof id === 'string' && /^[\w-]{11}$/.test(id))
    : [];
  const revision =
    typeof value.revision === 'number' && Number.isSafeInteger(value.revision) ? value.revision : 0;
  return { lists, rules, history: [...new Set(history)], revision };
}

export async function loadSubscriptions(spaceId: string): Promise<SubscriptionData> {
  const key = subscriptionsKey(spaceId);
  return readSubscriptions((await chrome.storage.local.get(key))[key]);
}

// A second Studio tab may have changed a rule while this tab's editor was open.
export async function saveSubscriptions(spaceId: string, next: SubscriptionData): Promise<SubscriptionData> {
  const key = subscriptionsKey(spaceId);
  return navigator.locks.request(key, async () => {
    const current = await loadSubscriptions(spaceId);
    if (current.revision !== next.revision)
      throw new Error('Subscriptions changed in another tab. Refresh the Library and try again.');
    const saved = { ...next, revision: current.revision + 1 };
    await chrome.storage.local.set({ [key]: saved });
    return saved;
  });
}
