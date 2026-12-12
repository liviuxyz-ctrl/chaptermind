import { writeChannelData } from './channel-policy';
import { revisionOf, type FeedEvent } from './discovery/protocol';

export type ChannelSnapshot = {
  channelId: string;
  observedAt: string;
  events: Array<FeedEvent & {publishedAt: string}>;
} & (
  | {schema: 'chaptermind.channel.v1'}
  | {schema: 'chaptermind.channel.v2'; missedSlots: number; lastMissedAfterSeq: number}
);
type Decision = {id?: string; itemId: string; revision: string; action: 'known' | 'useful'};
const sourceKey = 'cm.discovery.source.v1';
const recoveredKey = 'cm.discovery.source.v2';
const lock = 'cm.discovery.commit.v1';
const limit = 64 * 1024;
const ensure: (test: unknown) => asserts test = test => {
  if (!test) throw new Error('Invalid or stale discovery record');
};
const date = (v: unknown) => typeof v === 'string' && Number.isFinite(Date.parse(v)) &&
  new Date(v).toISOString() === v;
const normalized = (v: unknown, max: number) => typeof v === 'string' &&
  v.trim().normalize('NFC') === v && !/[\r\uD800-\uDFFF]/u.test(v) && [...v].length <= max;
const keys = (value: object, names: string[]) =>
  Object.keys(value).length === names.length && names.every(k => Object.hasOwn(value, k));

// A digest detects modified content. The user must still trust the source of a file.
export async function verifySnapshot(input: unknown): Promise<ChannelSnapshot> {
  const snapshot = input as ChannelSnapshot;
  const fields = ['schema','channelId','observedAt','events'];
  ensure(snapshot && (snapshot.schema === 'chaptermind.channel.v1'
    ? keys(snapshot, fields)
    : snapshot.schema === 'chaptermind.channel.v2' &&
      keys(snapshot, [...fields, 'missedSlots', 'lastMissedAfterSeq'])) &&
    typeof snapshot.channelId === 'string' && /^UC[\w-]{22}$/.test(snapshot.channelId) &&
    date(snapshot.observedAt) && Array.isArray(snapshot.events) &&
    snapshot.events.length >= 1 && snapshot.events.length <= 3);
  if (snapshot.schema === 'chaptermind.channel.v2') {
    ensure(Number.isSafeInteger(snapshot.missedSlots) && snapshot.missedSlots > 0 &&
      Number.isSafeInteger(snapshot.lastMissedAfterSeq) && snapshot.lastMissedAfterSeq >= 0 &&
      snapshot.lastMissedAfterSeq <= snapshot.events.length);
  }
  const versions = new Map<string,string>();
  let time = '';
  for (const [i, event] of snapshot.events.entries()) {
    ensure(event && keys(event, ['feedId','itemId','kind','title','canonicalUrl','publishedAt',
      'description','publisherId','revision','generation','seq','observedAt']));
    ensure(event.publisherId === snapshot.channelId && event.feedId === 'youtube:' + snapshot.channelId &&
      event.kind === 'video' && typeof event.itemId === 'string' && /^[\w-]{11}$/.test(event.itemId) &&
      event.canonicalUrl === 'https://www.youtube.com/watch?v=' + event.itemId &&
      event.generation === 1 && event.seq === i+1 && date(event.observedAt) && date(event.publishedAt) &&
      event.observedAt >= time && event.observedAt <= snapshot.observedAt &&
      normalized(event.title,512) && event.title && (event.description === null || normalized(event.description,2048)) &&
      event.revision === await revisionOf(event) && versions.get(event.itemId) !== event.revision);
    versions.set(event.itemId,event.revision);
    time = event.observedAt;
  }
  ensure(versions.size <= 2);
  return snapshot;
}

const latest = (snapshot: ChannelSnapshot) => new Map(snapshot.events.map(event => [event.itemId, event]));
const journalKey = (spaceId:string, channelId:string) => {
  ensure(spaceId && spaceId.length <= 128);
  return 'cm.discovery.decisions.v1.' + JSON.stringify([spaceId,channelId]);
};

async function readFile(file:Blob) {
  ensure(file.size > 0 && file.size <= limit);
  return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(await file.arrayBuffer())) as unknown;
}
function requirePrefix(saved: ChannelSnapshot, next: ChannelSnapshot) {
  ensure(saved.channelId === next.channelId && next.observedAt >= saved.observedAt);
  ensure(saved.events.every((row,i) => {
    const updated = next.events[i];
    return updated?.revision === row.revision && updated.observedAt === row.observedAt;
  }));
  if (saved.schema === 'chaptermind.channel.v2') {
    ensure(next.schema === saved.schema && next.missedSlots >= saved.missedSlots);
    ensure(next.missedSlots === saved.missedSlots
      ? next.lastMissedAfterSeq === saved.lastMissedAfterSeq
      : next.lastMissedAfterSeq >= saved.events.length);
  }
}

const missed = (s: ChannelSnapshot) => s.schema === 'chaptermind.channel.v2' ? s.missedSlots : 0;
export function coverageNotice(count: number) {
  return count ? 'Incomplete coverage · ' + count + ' scheduled check' + (count === 1 ? '' : 's') + ' missed' : '';
}

async function current() {
  // Retain the last v1 prefix for older extensions. If one later writes a fork,
  // fail closed until the two files can be reconciled. Never hide a bad v2.
  const local = (await chrome.storage.local.get(sourceKey))[sourceKey];
  const recovered = (await chrome.storage.local.get(recoveredKey))[recoveredKey];
  const baseline = local === undefined ? null : await verifySnapshot(local);
  if (baseline) ensure(baseline.schema === 'chaptermind.channel.v1');
  if (recovered !== undefined) {
    const snapshot = await verifySnapshot(recovered);
    ensure(snapshot.schema === 'chaptermind.channel.v2');
    if (baseline) requirePrefix(baseline, snapshot);
    return snapshot;
  }
  if (baseline) return baseline;
  // An ordinary build ships null. A private review build may contain a verified
  // local export. Never fall back to a network origin, a demo or the Library.
  const response = await fetch(chrome.runtime.getURL('discovery-snapshot.json'), {
    credentials:'omit', cache:'no-store', redirect:'error',
  });
  ensure(response.ok);
  const packaged = await readFile(await response.blob());
  return packaged === null ? null : verifySnapshot(packaged);
}
async function decisions(key:string) {
  const values = (await chrome.storage.local.get(key))[key] ?? [];
  ensure(Array.isArray(values) && values.every(d => d &&
    (d.id === undefined || (typeof d.id === 'string' && /^[a-f0-9-]{36}$/.test(d.id))) &&
    (d.action === 'known' || d.action === 'useful') &&
    typeof d.itemId === 'string' && /^[\w-]{11}$/.test(d.itemId) &&
    typeof d.revision === 'string' && /^[a-f0-9]{64}$/.test(d.revision)));
  return values as Decision[];
}
// Older journals have no IDs. Every new vote gets a fresh ID so even an
// undo followed by an identical vote invalidates an outstanding undo.
function undoToken(key: string, journal: Decision[], source: ChannelSnapshot) {
  const last = journal.at(-1);
  return last ? JSON.stringify([key, journal.length, last, latest(source).get(last.itemId)?.seq]) : null;
}

// Resolve the journal entry against the same verified history as its token.
// Hidden or corrected listings may no longer be in the visible results.
export function channelUndo(snapshot: ChannelSnapshot, feedback: readonly Decision[]) {
  const last = feedback.at(-1);
  if (!last) return { label: '', description: '' };
  const action = last.action === 'known' ? 'Already known' : 'Useful';
  const event = snapshot.events.find(e => e.itemId === last.itemId && e.revision === last.revision);
  if (!event) return { label: '', description: 'Undo will remove “' + action + '” from a listing whose original title is unavailable.' };
  const earlier = latest(snapshot).get(last.itemId)?.revision !== last.revision;
  return {
    label: 'Undo ' + action + ' for ' + event.title,
    description: 'Undo will remove “' + action + '” from ' + (earlier ? 'an earlier version of ' : '') + '“' + event.title + '”.',
  };
}

export async function importChannel(file:File): Promise<boolean> {
  const next = await verifySnapshot(await readFile(file));
  return navigator.locks.request(lock, async () => {
    const saved = await current();
    if (saved) {
      requirePrefix(saved, next);
      // A file can be reread by multiple tabs and an alarm. Avoid writing a
      // second copy of an already verified prefix or waking listeners for it.
      if (next.observedAt === saved.observedAt && next.events.length === saved.events.length &&
          missed(next) === missed(saved)) return false;
    }
    const key = next.schema === 'chaptermind.channel.v2' ? recoveredKey : sourceKey;
    await writeChannelData(key, next);
    return true;
  });
}
// Capture verified history and the current Space journal under one lock.
// Both views consume the same snapshot. Neither creates a second decision log.
export async function readChannelReview(spaceId: string) {
  return navigator.locks.request(lock, async () => {
    const snapshot = await current();
    if (!snapshot) return null;
    const key = journalKey(spaceId, snapshot.channelId);
    const feedback = await decisions(key);
    return {snapshot, spaceId, feedback, undoToken: undoToken(key, feedback, snapshot)};
  });
}
export async function loadChannel(spaceId:string) {
  const review = await readChannelReview(spaceId);
  if (!review) return null;
  const {snapshot, feedback, undoToken} = review;
  const {channelId, observedAt} = snapshot;
  const items = [...latest(snapshot).values()].map(({itemId,title,canonicalUrl,publishedAt,seq,revision,description}) => {
    const flags = feedback.filter(f => f.itemId === itemId && f.revision === revision);
    return {itemId,title,canonicalUrl,publishedAt,seq,revision,description,
      known:flags.some(d=>d.action==='known'), useful:flags.some(d=>d.action==='useful')};
  });
  return {channelId,observedAt,items,missedSlots:missed(snapshot),canUndo:feedback.length>0,undoToken,
    undoDescription: channelUndo(snapshot, feedback).description};
}
export async function saveDecision(spaceId:string,itemId:string,revision:string,action:Decision['action']|'undo',
  expected: number | string) {
  await navigator.locks.request(lock,async () => {
    const source=await current();
    ensure(source);
    const key=journalKey(spaceId,source.channelId);
    const journal=await decisions(key);
    if (action==='undo') {
      ensure(journal.length>0 && expected===undoToken(key,journal,source));
      journal.pop();
    } else {
      const item=latest(source).get(itemId);
      ensure(item && item.seq===expected && item.revision===revision && (action==='known' || action==='useful'));
      ensure(!journal.some(d=>d.itemId===itemId && d.revision===revision && (d.action===action || d.action==='known')));
      journal.push({id:crypto.randomUUID(),itemId,revision,action});
    }
    await writeChannelData(key, journal);
  });
}
