import type { ExtensionSettings, KnowledgeEntry } from '../shared/types';
import { currentOwner, syncOwnerKey, syncStateKey, type LibraryState } from '../shared/account-trash';
import {
  connectionVersion, fingerprint, localProviders, remoteProviders, sameProviders, type ProviderStamp,
} from '../shared/account-providers';
import { getEntry } from '../shared/kb-storage';
import { externalEntry } from '../shared/saved-sponsor-ranges';
import {
  ACTIVE_SPACE_STORAGE_KEY, SPACES_STORAGE_KEY, DEFAULT_SPACES, resolveEntrySpaceId, sanitizeSpace, type Space,
} from '../shared/spaces';
import {
  prepareSemanticSearch, semanticWindows, type SemanticCache, type SemanticSelection,
} from '../shared/semantic-search';
import { active, revision, semanticScope, videoId } from '../shared/semantic-vectors';
import { embedApproved, MAX_REVIEWED_PASSAGES, MeaningError } from '../shared/semantic-transport';
import { currentAccount, librarySession } from './account';
import { sendMessage } from './messaging';

// Scope the in-memory caption cache to the same build configuration as the account client.
// No page input, stored override, or fallback origin can enable provider calls.
declare const __CHAPTERMIND_ACCOUNT__: { origin: string };

type Call = Awaited<ReturnType<typeof librarySession>>;
type State = LibraryState & { enabled: boolean; shareAI?: boolean; enrollingAI?: boolean; ai?: ProviderStamp };
type Scope = Awaited<ReturnType<typeof localScope>>;
type Check = () => void;

export const CHANGED = 'Your account, Library or AI settings changed. Reopen search to review current captions.';
const PROVIDER = 'Choose OpenAI in AI providers & keys and sync that connection in Account before searching.';
export class SearchApiChoice extends MeaningError {
  constructor() { super('Search with your synced OpenAI key?'); }
}
export type SearchConsent = 'openai-for-this-panel';
const SYNC = 'Refresh your signed-in account Library first. Paused and local-only videos stay private.';
const SPACE = 'The active Space is unavailable. Choose a current Space before searching.';
const INPUT = 'Choose up to 31 saved passages from up to 12 videos and enter a short question.';
const RELOAD = 'Could not verify the saved captions. Refresh the account Library and try again.';

function requireCurrent(ok: unknown, message = CHANGED): asserts ok {
  if (!ok) throw new MeaningError(message);
}

async function settings() {
  return (await sendMessage<{ settings: ExtensionSettings }>({ type: 'SETTINGS_GET' })).settings;
}

/** Never choose a different Space when the selected one is missing. Do not write defaults back. */
function spaceScope(stored: Record<string, unknown>) {
  const raw = stored[SPACES_STORAGE_KEY] === undefined ? DEFAULT_SPACES : stored[SPACES_STORAGE_KEY];
  requireCurrent(Array.isArray(raw) && raw.length, SPACE);
  const spaces: Space[] = [];
  for (const value of raw) {
    const space = sanitizeSpace(value);
    requireCurrent(space && space.id === value.id && !spaces.some(s => s.id === space.id), SPACE);
    spaces.push(space);
  }
  const id = stored[ACTIVE_SPACE_STORAGE_KEY] === undefined ? spaces[0]!.id : stored[ACTIVE_SPACE_STORAGE_KEY];
  const space = spaces.find(s => s.id === id);
  requireCurrent(space, SPACE);
  return { spaces, space };
}

/** A sync stamp and the live session are both required. Neither a profile key nor an email is authority. */
async function localScope(owner: string, consent?: SearchConsent) {
  const key = syncStateKey(owner);
  const stored = await chrome.storage.local.get([key, syncOwnerKey, ACTIVE_SPACE_STORAGE_KEY, SPACES_STORAGE_KEY]);
  const state = stored[key] as State | undefined;
  requireCurrent(state && stored[syncOwnerKey] === owner && await currentOwner() === owner
    && state.accountLibrary !== 'paused' && (state.accountLibrary === 'active' || state.enabled === true)
    && state.items && typeof state.items === 'object' && !Array.isArray(state.items), SYNC);
  const { space, spaces } = spaceScope(stored);
  const ai = state.ai;
  requireCurrent((state.shareAI ?? state.enabled) === true && !state.enrollingAI && ai
    && Number.isSafeInteger(ai.revision) && ai.revision > 0, PROVIDER);
  const config = await settings();
  const local = localProviders(config);
  requireCurrent(local.selection?.provider === 'openai' && local.keys.openai
    && (!config.apiKey || config.apiKey === local.keys.openai)
    && ai.selected === JSON.stringify(local.selection) && ai.hash === await fingerprint(local.keys), PROVIDER);
  // Some older installations kept the subscription preference after the mode
  // selector was retired. Ask here without modifying settings or opening a tab.
  if (config.aiMode === 'subscription' && consent !== 'openai-for-this-panel') throw new SearchApiChoice();
  requireCurrent(config.aiMode === 'api' || config.aiMode === 'subscription', PROVIDER);
  const version = await connectionVersion(config);
  const signature = await fingerprint([space.id, spaces, state.items, state.enabled, state.shareAI, state.accountLibrary,
    ai.revision, ai.hash, version]);
  return { space, spaces, items: state.items, providerRevision: ai.revision, version, signature };
}

/** Read the complete small account index. Never probe an unsynced video ID on the server. */
async function index(call: Call, check: Check) {
  const ids = new Map<string, number>();
  let after = '';
  for (;;) {
    check();
    const { items } = await call('index', { after });
    check();
    requireCurrent(Array.isArray(items) && items.length <= 200, RELOAD);
    for (const row of items) {
      const id = videoId(row?.video);
      requireCurrent(!Object.hasOwn(row, 'owner') && id > after && ids.size < 20_000, RELOAD);
      ids.set(id, active(row) ? revision(row.revision) : -revision(row.revision));
      after = id;
    }
    if (items.length < 200) return ids;
  }
}

async function eligible(entry: KnowledgeEntry | null, id: string, rev: number, scope: Scope, local: boolean) {
  const stamp = scope.items[id];
  if (!entry || entry.videoId !== id || Object.hasOwn(entry, 'owner') || !stamp || stamp.unlinked || stamp.trash
      || stamp.purgedTrash || stamp.revision !== rev || rev < 1 || typeof entry.title !== 'string'
      || !active(entry as unknown as Record<string, unknown>)
      || entry.spaceId != null && entry.spaceId !== scope.space.id
      || entry.category != null && typeof entry.category !== 'string'
      || resolveEntrySpaceId(entry, scope.spaces) !== scope.space.id
      || !(entry.cleanedTranscript?.length || entry.phoneAnalysis?.lines?.length)) return false;
  // Older account services omit a browser-only SponsorBlock snapshot from the wire hash.
  return await fingerprint(entry) === stamp.hash ||
    !!(local && entry.sponsorBlockRanges && await fingerprint(externalEntry(entry)) === stamp.hash);
}

export type PassagePick = { video: string; segments: readonly number[] };
export type MeaningLibrary = Awaited<ReturnType<typeof openMeaningLibrary>>;
export type MeaningReview = Awaited<ReturnType<MeaningLibrary['review']>>;

/** A single visible panel owns this cache. It never enters profile storage, exports, prompts or sync. */
export async function openMeaningLibrary(entries: readonly KnowledgeEntry[], signal: AbortSignal,
    visible: () => boolean, consent?: SearchConsent) {
  const identity = await currentAccount();
  requireCurrent(identity && !signal.aborted && visible(), SYNC);
  const { id: owner, expires } = identity;
  const accountOrigin = typeof __CHAPTERMIND_ACCOUNT__ === 'undefined' ? '' : __CHAPTERMIND_ACCOUNT__.origin;
  await semanticScope(accountOrigin, owner);
  const current = () => !signal.aborted && visible() && Date.now() < expires;
  const check = () => requireCurrent(current());
  check();
  const call = await librarySession(owner);
  const scope = await localScope(owner, consent);
  const members = await index(call, check);
  const videos = [];
  for (const entry of entries) {
    check();
    const id = entry.videoId;
    const rev = members.get(id);
    if (!rev || rev < 0 || !await eligible(entry, id, rev, scope, true)) continue;
    videos.push(Object.freeze({ id, revision: rev, title: entry.title.trim() || 'Saved YouTube video',
      channel: typeof entry.channelName === 'string' ? entry.channelName.trim() : '' }));
  }
  await call.check();
  check();
  const allowed = new Map(videos.map(v => [v.id, v.revision]));
  let cache: SemanticCache | undefined;
  let generation = 0;
  signal.addEventListener('abort', () => { cache = undefined; generation++; }, { once: true });

  async function localEntry(id: string) {
    check();
    const rev = allowed.get(id);
    requireCurrent(rev);
    const entry = await getEntry(id);
    requireCurrent(entry && await eligible(entry, id, rev, scope, true));
    check();
    return entry;
  }

  async function passages(id: string) {
    await call.check();
    requireCurrent((await localScope(owner, consent)).signature === scope.signature);
    const entry = await localEntry(id);
    await call.check();
    check();
    try { return semanticWindows(entry); }
    catch { throw new MeaningError('This video has no usable original timed captions. Choose another video.'); }
  }

  async function verify(ids: readonly string[], guard: Check) {
    guard();
    await call.check();
    requireCurrent((await localScope(owner, consent)).signature === scope.signature);
    const latest = await index(call, guard);
    requireCurrent(latest.size === members.size && [...members].every(([id, rev]) => latest.get(id) === rev));
    for (const id of ids) {
      guard();
      await localEntry(id);
    }
    await call.check();
    guard();
  }

  async function withConnection<T>(guard: Check, action: (key: string) => Promise<T>) {
    guard();
    const remote = remoteProviders(await call('providers'));
    guard();
    const config = await settings();
    requireCurrent(remote.revision === scope.providerRevision && remote.selection?.provider === 'openai'
      && remote.keys.openai && sameProviders(localProviders(config), remote)
      && await connectionVersion(config) === scope.version, PROVIDER);
    requireCurrent((await localScope(owner, consent)).signature === scope.signature);
    await call.check();
    guard();
    return action(remote.keys.openai);
  }

  async function review(question: string, picks: readonly PassagePick[]) {
    const ticket = ++generation;
    const valid = () => current() && generation === ticket;
    const guard = () => requireCurrent(valid());
    const chosen = picks.map(p => ({ video: p.video, segments: [...p.segments] }));
    const ids = chosen.map(p => p.video);
    requireCurrent(ids.length > 0 && ids.length <= 12 && new Set(ids).size === ids.length
      && ids.every(id => allowed.has(id)) && chosen.every(p => p.segments.length > 0)
      && chosen.reduce((n, p) => n + p.segments.length, 0) <= MAX_REVIEWED_PASSAGES, INPUT);
    await verify(ids, guard);
    const selected: SemanticSelection[] = [];
    for (const pick of chosen) {
      guard();
      const { revision: rev, entry } = await call('read', { video: pick.video });
      guard();
      requireCurrent(rev === allowed.get(pick.video) && await eligible(entry, pick.video, rev, scope, false));
      selected.push({ ...pick, revision: rev, entry });
    }
    const plan = await prepareSemanticSearch({ origin: accountOrigin, owner, cache, selected, question, current: valid })
      .catch(() => { throw new MeaningError(INPUT); });
    requireCurrent(plan.preview.requests === 1 && plan.current(), INPUT);
    let used = false;
    const sources = new Set<string>();

    async function send(confirmed: boolean, maximumMicroUsd: number, onSend: () => void) {
      requireCurrent(!used && plan.current());
      used = true;
      if (confirmed !== true || maximumMicroUsd !== plan.preview.estimatedMicroUsd) {
        plan.cancel();
        throw new MeaningError('Review the exact OpenAI request and estimated cost again.');
      }
      const run = plan.approve(confirmed, maximumMicroUsd);
      try {
        await verify(ids, guard);
        const result = await withConnection(guard, key => embedApproved(run, key, signal, onSend));
        // A remote save, deletion or provider revocation can race the paid response.
        await verify(ids, guard);
        await withConnection(guard, async () => {});
        requireCurrent(result.current());
        cache = result.cache;
        for (const hit of result.hits) sources.add(hit.segment.video);
        return Object.freeze({ hits: result.hits, inputTokens: result.inputTokens, current: result.current });
      } catch (error) {
        run.cancel();
        throw error;
      }
    }

    async function verifyJump(id: string) {
      requireCurrent(plan.current() && sources.has(id));
      await verify([id], guard);
      requireCurrent(plan.current());
    }

    return Object.freeze({ preview: plan.preview, send, verifyJump, cancel: plan.cancel });
  }

  return Object.freeze({ videos: Object.freeze(videos), spaceName: scope.space.name, expires, passages, review });
}
