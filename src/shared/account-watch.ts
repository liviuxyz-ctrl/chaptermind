import { fingerprint } from './account-providers';
import { DEFAULT_SETTINGS, type ExtensionSettings } from './types';
import { MAX_PROTECTED_VIDEOS, MAX_SPANS_PER_VIDEO, type ProtectedSpan } from './protected-spans';

export type Topics = Pick<ExtensionSettings, 'topicsCare' | 'topicsIgnore' | 'topicsAllow' | 'hideIgnoredChapters'>;
export type Stamp = { hash: string; revision: number };
export type WatchState = { topics?: Stamp; pins: Record<string, Stamp>; cursor?: string; accountOnly?: boolean };
export type WatchConflict = { scope: string; version: string; remoteHash: string; revision: number; label: string; summary?: string };
export type WatchDecision = WatchConflict & { keep: 'local' | 'remote' };
export type PinIntent = { account: string; revision: number };
export const removalKey = 'chaptermind.account.removedPins.v1';
export const isVideo = (id: unknown): id is string => typeof id === 'string' && /^[\w-]{11}$/.test(id);

function fail(): never { throw new Error('Invalid watch preferences'); }
function record(raw: unknown) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail();
  return raw as Record<string, unknown>;
}
function only(row: Record<string, unknown>, keys: string[]) {
  if (Object.keys(row).some(key => !keys.includes(key))) fail();
}
function text(value: unknown, limit: number): string {
  if (typeof value !== 'string' || !value || value !== value.trim() || value.length > limit ||
      /[\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069]/u.test(value)) fail();
  return value;
}
function list(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length > 100) fail();
  const values = raw.map(item => text(item, 120));
  if (new Set(values.map(v => v.toLowerCase())).size !== values.length) fail();
  return values;
}

export function checkedRevision(value: unknown, min = 0): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value >= Number.MAX_SAFE_INTEGER) fail();
  return value;
}

/** Explicit projection, also used to fingerprint local settings before applying a remote edit. */
export function localTopics(settings: Topics): Topics {
  const { topicsCare, topicsIgnore, topicsAllow, hideIgnoredChapters } = settings;
  if (typeof hideIgnoredChapters !== 'boolean') fail();
  return { topicsCare: list(topicsCare), topicsIgnore: list(topicsIgnore), topicsAllow: list(topicsAllow), hideIgnoredChapters };
}

export function watchIndex(raw: unknown) {
  const index = record(raw);
  only(index, ['topics', 'pins']);
  const topics = record(index.topics);
  only(topics, ['settings', 'revision']);
  const revision = checkedRevision(topics.revision);
  let settings: Topics | null = null;
  if (revision) {
    const saved = record(topics.settings);
    only(saved, Object.keys(localTopics(DEFAULT_SETTINGS)));
    settings = localTopics(saved as Topics);
  } else if (topics.settings !== null) fail();
  if (!Array.isArray(index.pins) || index.pins.length > MAX_PROTECTED_VIDEOS) fail();
  const pins = new Map<string, number>();
  for (const rawPin of index.pins) {
    const pin = record(rawPin);
    only(pin, ['video', 'revision']);
    if (!isVideo(pin.video) || pins.has(pin.video)) fail();
    pins.set(pin.video, checkedRevision(pin.revision, 1));
  }
  return { topics: { revision, settings }, pins };
}

export function checkedPins(raw: unknown): ProtectedSpan[] {
  if (!Array.isArray(raw) || raw.length > MAX_SPANS_PER_VIDEO) fail();
  const pins: ProtectedSpan[] = [];
  for (const entry of raw) {
    const row = record(entry);
    only(row, ['id', 'startSec', 'endSec', 'title']);
    const { startSec, endSec } = row;
    const id = text(row.id, 120);
    if (typeof startSec !== 'number' || typeof endSec !== 'number' || !Number.isFinite(startSec) ||
        !Number.isFinite(endSec) || startSec < 0 || startSec >= endSec || endSec > 2147483647 ||
        pins.some(p => p.id === id || (Math.abs(p.startSec - startSec) < .5 && Math.abs(p.endSec - endSec) < .5))) fail();
    pins.push({ id, startSec, endSec, ...(row.title !== undefined ? { title: text(row.title, 160) } : {}) });
  }
  return pins;
}

export function watchPins(raw: unknown, id: string, known: number | undefined) {
  const row = record(raw);
  only(row, ['video', 'revision', 'spans']);
  if (!isVideo(id) || row.video !== id) fail();
  const revision = checkedRevision(row.revision, known ?? 0);
  const spans = checkedPins(row.spans);
  if (!revision && spans.length) fail();
  return { spans, revision };
}

export const topicsVersion = (settings: Topics) => fingerprint(localTopics(settings));
export const pinsVersion = (spans: ProtectedSpan[]) => fingerprint(checkedPins(spans));

/** A disappeared local pin can mean that the 200-video cache evicted it. Only a
 * deliberate unpin of a synced revision authorizes an automatic removal in the account. */
export function planWatch(input: WatchConflict, stamp: Stamp | undefined, pristine: boolean,
    removed: boolean, decision?: WatchDecision) {
  const { scope, version, remoteHash, revision } = input;
  if (stamp && (checkedRevision(stamp.revision, 1) > revision ||
      !/^[0-9a-f]{64}$/.test(stamp.hash) || (stamp.revision === revision && stamp.hash !== remoteHash))) fail();
  if (version === remoteHash) return 'equal';
  if (decision && scope === decision.scope && version === decision.version &&
      revision === decision.revision && remoteHash === decision.remoteHash) {
    if (decision.keep === 'local') return 'upload';
    if (decision.keep === 'remote') return 'download';
  }
  if (!stamp) {
    if (revision === 0) return 'upload';
    if (pristine) return 'download';
    return 'review';
  }
  if (stamp.hash === version) return 'download';
  if (stamp.hash !== remoteHash || (scope !== 'topics' && pristine && !removed)) return 'review';
  return 'upload';
}
