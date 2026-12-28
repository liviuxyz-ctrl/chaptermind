import type { ExtensionSettings } from '../shared/types';
import { confirmAction } from './components/confirm-dialog';
import {
  connectionVersion, fingerprint, keyVersions, localProviders, proposeRepair, reconcileProviders, remoteProviders, sameProviders,
  type ProviderApply, type ProviderStamp,
} from '../shared/account-providers';
import { librarySession, type Account, type AccountCheck } from './account';
import { syncVideos, type Decision } from './library-sync';
import { accountLibraryMode, syncLock, syncOwnerKey, syncStateKey, type LibraryState } from '../shared/account-trash';
import { sendMessage } from './messaging';
import { localTopics, type Topics, type WatchDecision, type WatchState } from '../shared/account-watch';
import type { ProtectedSpan } from '../shared/protected-spans';
import { readPins, syncWatch, type WatchClient } from './watch-sync';
import { localCollections, type ClipState } from '../shared/account-clips';
import { CLIP_COLLECTIONS_STORAGE_KEY } from '../shared/clip-collections';
import { formatTimestampLabel } from '../shared/youtube-url';
import { syncClips, type ClipConflict, type ClipDecision } from './clip-sync';

type Call = Awaited<ReturnType<typeof librarySession>>;
type State = LibraryState & {
  enabled: boolean; shareAI?: boolean; enrollingAI?: boolean;
  ai?: ProviderStamp; watch?: WatchState; clips?: ClipState;
};
type ProviderDecision = { version: string; revision: number; keep?: 'local' | 'remote'; repair?: boolean };
type Options = { enabled?: boolean; library?: boolean; video?: Decision; providers?: ProviderDecision; watch?: WatchDecision;
  includeWatch?: boolean; includeClips?: boolean; includeLocalClips?: boolean; clip?: ClipDecision; shareAI?: boolean };
const readSettings = async () => (await sendMessage<{ settings: ExtensionSettings }>({ type: 'SETTINGS_GET' })).settings;
const watchClient: WatchClient = {
  readPins,
  topics: async () => localTopics(await readSettings()),
  saveTopics: async (owner, previous, topics) =>
    (await sendMessage<{ topics: Topics }>({ type: 'SETTINGS_APPLY_TOPICS', owner, previous, topics })).topics,
  savePins: async (owner, previous, videoId, spans) =>
    (await sendMessage<{ spans: ProtectedSpan[] }>({ type: 'PROTECTED_SPANS_REPLACE', owner, previous, videoId, spans })).spans,
};

export async function syncProviders(call: Call, state: State, check: () => void,
    apply: ProviderApply, decision?: ProviderDecision) {
  const settings = await readSettings();
  const version = await connectionVersion(settings);
  check();
  const remote = remoteProviders(await call('providers'));
  check();
  let revision = remote.revision;
  const confirmed = decision?.version === version && decision.revision === revision ? decision : undefined;
  const keep = confirmed?.keep;
  const local = localProviders(settings);
  const proposal = proposeRepair(settings, remote);
  if ((local.repair || remote.repair) && !(confirmed?.repair && proposal)) {
    // providerKeys also powers background jobs and per-task overrides. Keeping apiKey blank
    // alone does not quarantine credentials. Fetch them again when the user confirms.
    return { repair: true as const, selected: proposal, version, revision };
  }
  let plan: Awaited<ReturnType<typeof reconcileProviders>>;
  try {
    plan = await reconcileProviders(settings, remote, state.ai, keep, proposal, state.enrollingAI);
  } catch (issue) {
    if (issue instanceof Error && issue.message === 'conflict') {
      const current = localProviders(settings);
      const describe = ({ keys, selection }: typeof current) =>
        (selection ? selection.provider + ' · ' + selection.model : 'No model selected') +
        ' (' + (Object.keys(keys).join(', ') || 'no saved keys') + ')';
      return { version, revision, confirmedRepair: confirmed?.repair, details: 'Browser — ' + describe(current) +
        '. Account — ' + describe(remote) + '. Choose which changes to keep where they differ.' };
    }
    throw issue;
  }
  const { next, patch } = plan;
  if ((local.repair || remote.repair) && !next.selection) {
    // The chosen key may have been deleted in a competing edit. Clearing the preference would
    // cause Android to choose a default, so ask for a different selection instead.
    return { repair: true as const, selected: null, version, revision };
  }
  if (!sameProviders(next, remote)) {
    if (await connectionVersion(await readSettings()) !== version) throw new Error('conflict');
    check();
    const saved = await call('setProviders', { ...next, revision });
    if (saved.revision !== revision + 1) throw new Error('invalid revision');
    revision = saved.revision;
  }
  if (Object.keys(patch).length) {
    await call.check();
    check();
    await apply(patch, version);
  }
  // Record exactly what was transferred. A user edit arriving after a write is still dirty.
  const snapshot = patch.apiProvider
    ? localProviders({ ...settings, ...patch, providerKeys: { ...settings.providerKeys, ...patch.providerKeys },
        apiKey: next.keys[patch.apiProvider as keyof typeof next.keys] ?? '' })
    : localProviders(settings);
  state.ai = { revision, selected: JSON.stringify(snapshot.selection),
    hash: await fingerprint(next.keys), versions: await keyVersions(next.keys) };
  delete state.enrollingAI;
  return { count: Object.keys(next.keys).length };
}

let manual: (() => Promise<void>) | undefined;
export async function refreshAccountLibrary() { await manual?.(); }
let editedClips: (() => Promise<void>) | undefined;
export async function refreshAccountClips() { await editedClips?.(); }

function action(parent: HTMLElement, label: string, handler: () => void) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'btn btn-secondary btn-sm';
  button.textContent = label;
  button.onclick = handler;
  parent.append(button);
}

function review(
  parent: HTMLElement,
  label: string,
  pick: (keep: 'local' | 'remote') => void,
  details?: string,
  kind: 'conflict' | 'purged' | 'unconfirmed' | 'missing' = 'conflict'
) {
  const section = document.createElement('details');
  const summary = document.createElement('summary');
  summary.textContent = label;
  const warning = document.createElement('p');
  warning.textContent = details ?? 'Both copies changed. Choose which copy to keep on both devices. This replaces the other copy.';
  section.append(summary, warning);
  if (kind === 'missing') {
    section.open = true;
    action(section, 'Restore to account', () => pick('local'));
    parent.append(section);
    return;
  }
  action(
    section,
    kind === 'purged' ? 'Move account copy to Trash' : kind === 'unconfirmed' ? 'Sync to account' : 'Keep browser copy',
    () => pick('local')
  );
  action(section, kind === 'unconfirmed' ? 'Keep on this device only' : 'Keep account copy', () => pick('remote'));
  parent.append(section);
}

function reviewCollection(parent: HTMLElement, conflict: ClipConflict, decide: (choice: ClipDecision) => void) {
  const { local, remote, id, revision, localHash, remoteHash } = conflict;
  const section = document.createElement('details');
  const summary = document.createElement('summary');
  summary.textContent = 'Clip collection · ' + (local ?? remote)!.name;
  const warning = document.createElement('p');
  warning.textContent = 'Compare both copies. Your choice replaces the other copy, including clip order and notes.';
  section.append(summary, warning);
  const videos = new Map<string, number>();
  for (const [source, collection] of [['Browser', local], ['Account', remote]] as const) {
    const text = document.createElement('p');
    text.textContent = source + ' · ' + (collection
      ? collection.name + ' · ' + collection.items.length + (collection.items.length === 1 ? ' clip' : ' clips')
      : 'No collection');
    section.append(text);
    if (!collection?.items.length) continue;
    const ordered = document.createElement('ol');
    section.append(ordered);
    for (const item of collection.items) if (!videos.has(item.videoId)) videos.set(item.videoId, videos.size + 1);
    section.addEventListener('toggle', () => {
      if (!section.open || ordered.childElementCount) return;
      for (const item of collection.items) {
        const row = document.createElement('li');
        row.textContent = 'Video ' + videos.get(item.videoId) + ' · ' + formatTimestampLabel(item.startSec)
          + (item.endSec === undefined ? '' : '–' + formatTimestampLabel(item.endSec))
          + (item.note ? ' · ' + item.note : '');
        ordered.append(row);
      }
    });
  }
  const pick = (keep: ClipDecision['keep']) => decide({ id, revision, localHash, remoteHash, keep });
  action(section, !local ? 'Delete account collection' : remote ? 'Keep browser copy' : 'Restore account collection',
    () => pick('local'));
  action(section, !remote ? 'Delete browser collection' : local ? 'Keep account copy' : 'Restore browser collection',
    () => pick('remote'));
  parent.append(section);
}

export type LibrarySyncState = 'guest' | 'checking' | 'switched' | 'paused' | 'syncing' |
  'synced' | 'account' | 'partial' | 'offline';

export function bindSync(apply: ProviderApply, refresh: () => Promise<void>,
  onState?: (state: LibrarySyncState) => void) {
  const panel = document.getElementById('account-sync');
  const toggle = document.querySelector<HTMLButtonElement>('#account-enable');
  const retry = document.querySelector<HTMLButtonElement>('#account-retry');
  const collections = document.querySelector<HTMLButtonElement>('#account-collections');
  const collectionInfo = document.getElementById('account-collections-info');
  const status = document.getElementById('account-progress');
  const libraryToggle = document.querySelector<HTMLButtonElement>('#account-library-toggle');
  const aiToggle = document.querySelector<HTMLButtonElement>('#account-ai-toggle');
  const libraryAction = document.querySelector<HTMLButtonElement>('#library-account-action');
  const library = document.getElementById('library-progress');
  const unavailable = document.getElementById('library-unavailable');
  const reconnect = document.getElementById('library-reconnect') as HTMLButtonElement | null;
  const reviewList = document.getElementById('account-conflicts');
  let generation = 0;
  let timer: ReturnType<typeof setInterval>;
  return (account: Account | null, condition?: AccountCheck) => {
    const version = ++generation;
    clearInterval(timer);
    manual = undefined;
    editedClips = undefined;
    if (collections) { collections.hidden = true; collections.onclick = null; }
    if (collectionInfo) collectionInfo.hidden = true;
    for (const ctl of [libraryToggle, libraryAction, aiToggle]) if (ctl) { ctl.hidden = true; ctl.onclick = null; }
    if (!panel || !toggle || !retry || !status || !reviewList) return;
    panel.hidden = !account;
    reviewList.replaceChildren();
    const report = (message: string, state: LibrarySyncState) => {
      if (version !== generation) return;
      onState?.(state);
      const error = state === 'partial' || state === 'offline';
      for (const element of [status, library]) if (element) {
        element.textContent = message;
        element.classList.toggle('is-error', error);
      }
    };
    const retryConnection = !account && condition?.state === 'offline' ? condition.retry : null;
    if (unavailable) unavailable.hidden = !retryConnection;
    if (reconnect) reconnect.onclick = retryConnection;
    report('', account ? 'checking' : condition?.state === 'access' ? 'offline' : condition?.state ?? 'guest');
    if (!account) return;
    const key = syncStateKey(account.id);
    const ownerKey = syncOwnerKey;
    const check = () => { if (version !== generation) throw new Error('changed'); };
    let pending: Promise<void> | null = null;
    let queued: Options | undefined;
    let lastSkipLog = '';
    const logSkip = (level: 'warn', message: string, videoId?: string) => {
      const signature = videoId ? `${message} (${videoId})` : message;
      if (signature === lastSkipLog) return;
      lastSkipLog = signature;
      void sendMessage({
        type: 'LOGS_APPEND',
        scope: 'system',
        level,
        message,
        ...(videoId ? { videoId } : {}),
      }).catch(() => {});
    };
    const run = async (options: Options = {}): Promise<void> => {
      if (version !== generation) return;
      if (pending) {
        // A save or refresh made during an upload needs one fresh pass over the new local data.
        queued = { ...queued, ...options };
        return pending;
      }
      toggle.disabled = retry.disabled = true;
      if (collections) collections.disabled = true;
      if (libraryToggle) libraryToggle.disabled = true;
      if (aiToggle) aiToggle.disabled = true;
      if (libraryAction) libraryAction.disabled = true;
      pending = navigator.locks.request(syncLock, async () => {
        const saved = await chrome.storage.local.get([key, ownerKey]);
        const state: State = saved[key] ?? { enabled: false, items: {} };
        const persist = async (extra: Record<string, unknown> = {}) => {
          check();
          await chrome.storage.local.set({ ...extra, [key]: state });
        };
        check();
        const switchedAccount = Boolean(saved[ownerKey] && saved[ownerKey] !== account.id);
        const mode = accountLibraryMode(state, account.id, saved[ownerKey]);
        check();
        toggle.hidden = false;
        const wasSharingAI = mode !== 'paused' && (state.shareAI ?? state.enabled) === true;
        if (options.enabled !== undefined) {
          state.enrollingAI = options.enabled && (!wasSharingAI || !!state.enrollingAI);
          state.shareAI = options.enabled;
          state.enabled = options.enabled;
          state.accountLibrary = state.enabled ? 'active' : 'paused';
          if (state.enabled) {
            state.watch ??= { pins: {} };
            // This action explicitly includes the profile's topics and pins. Collections have separate consent.
            delete state.watch.accountOnly;
            if (!state.clips) {
              // A new opt-in covers future collections. Existing browser lists always need their own choice.
              const prior = await chrome.storage.local.get(CLIP_COLLECTIONS_STORAGE_KEY);
              check();
              try {
                if (!localCollections(prior[CLIP_COLLECTIONS_STORAGE_KEY]).length)
                  state.clips = { enabled: true, stamps: [] };
              } catch { /* Leave unrecognized local data private. */ }
            }
          }
          await persist({ [ownerKey]: account.id });
        } else if (options.library !== undefined) {
          state.enabled = state.shareAI = state.enrollingAI = false;
          state.accountLibrary = options.library ? 'active' : 'paused';
          await persist({ [ownerKey]: account.id });
        } else if (options.shareAI !== undefined && mode !== 'paused' && saved[ownerKey] === account.id) {
          state.shareAI = state.enrollingAI = options.shareAI;
          await persist();
        } else if (switchedAccount) {
          // Switching accounts in the same browser profile starts in safe Account-only mode
          // so local videos and AI keys from the previous account are never uploaded automatically.
          state.enabled = false;
          state.shareAI = false;
          state.enrollingAI = false;
          state.accountLibrary = 'active';
          await persist({ [ownerKey]: account.id });
        } else if (mode === 'account' && (state.accountLibrary !== 'active' || !saved[ownerKey])) {
          // No confirmed account stamp exists for an orphaned legacy profile. Retain the
          // user's local records but never publish stale edits, tags or Trash by inference.
          if (!saved[ownerKey] && state.accountLibrary !== 'active') {
            for (const stamp of Object.values(state.items)) stamp.unlinked = true;
          }
          state.accountLibrary = 'active';
          await persist({ [ownerKey]: account.id });
        } else if (mode === 'profile' && !saved[ownerKey]) {
          await persist({ [ownerKey]: account.id });
        }
        check();
        const active = state.accountLibrary !== 'paused' && (state.enabled || state.accountLibrary === 'active');
        const profile = active && state.enabled === true;
        const sharingAI = active && (state.shareAI ?? profile) === true;
        // An account Library receives the account's own pins, topics and clips on first open.
        // Never reinterpret a pre-existing full-profile pause, enrollment or owner switch.
        // Outgoing records require a matching edit from this signed-in account, or explicit review.
        if (active && !profile && mode === 'account' && !state.watch && !state.clips) {
          state.watch = { pins: {}, accountOnly: true };
          state.clips = { enabled: true, stamps: [], accountOnly: true };
          await persist();
        }
        const clipAccess = active && (profile || state.clips?.accountOnly === true);
        toggle.textContent = profile ? 'Pause sync' : sharingAI ? 'Also include local Library' : 'Include local data and AI keys';
        if (aiToggle) {
          aiToggle.hidden = !active;
          aiToggle.textContent = sharingAI ? 'Pause AI sync' : 'Sync AI connections';
          aiToggle.onclick = async () => {
            if (!sharingAI && !await confirmAction({
              title: 'Sync AI connections?',
              message: 'Share built-in provider keys and models with ' + account.email +
                '. Your account service can unlock these keys for signed-in devices.',
              confirmLabel: 'Sync AI connections',
            })) return;
            if (version === generation) void run({ shareAI: !sharingAI });
          };
        }
        toggle.onclick = async () => {
          if (!profile && !await confirmAction({
            title: 'Share this profile with ' + account.email + '?',
            message: 'Include local videos, notes, new collections, topics, pins, built-in AI keys and models. ' +
              'The account service can unlock these keys. Existing collections need a separate choice.',
            confirmLabel: 'Share with this account',
          })) return;
          if (version === generation) void run({ enabled: !profile });
        };
        retry.hidden = !active;
        if (libraryToggle) {
          libraryToggle.hidden = profile;
          libraryToggle.textContent = active ? 'Pause Library' : 'Resume Library';
          libraryToggle.onclick = () => void run({ library: !active });
        }
        if (libraryAction) {
          libraryAction.hidden = false;
          libraryAction.textContent = active ? 'Refresh' : 'Resume Library';
          libraryAction.onclick = () => void run(active ? {} : { library: true });
        }
        reviewList.replaceChildren();
        editedClips = undefined;
        if (collections) collections.hidden = !clipAccess;
        if (collectionInfo) collectionInfo.hidden = !clipAccess;
        if (!active) {
          report('Library sync is paused. Resume it to see updates from your other devices.', 'paused');
          return;
        }
        if (clipAccess && options.includeClips !== undefined) {
          state.clips ??= { enabled: false, stamps: [] };
          state.clips.enabled = options.includeClips;
          await persist();
          check();
        }
        if (profile && state.clips?.accountOnly && options.includeLocalClips) {
          delete state.clips.accountOnly;
          await persist();
        }
        const share = clipAccess && state.clips?.enabled === true;
        if (share) editedClips = () => run();
        if (collectionInfo) collectionInfo.textContent = state.clips?.accountOnly
          ? share ? 'Account collections sync, including order and notes. Browser-only lists stay here.'
            : 'Collection sync is paused. Both copies are kept.'
          : share ? 'Collection names, clip order, timestamps and notes sync with this account. Pausing keeps both copies.'
            : 'Clip collections stay here. Include them to share existing and future lists, timestamps and clip notes with this account.';
        if (collections) {
          collections.textContent = share ? 'Pause collection sync'
            : state.clips?.accountOnly ? 'Resume collection sync' : 'Include clip collections';
          collections.onclick = () => void run({ includeClips: !share });
        }
        // A profile that opted in before topic and pin sync needs a fresh choice.
        if (profile && options.includeWatch) {
          state.watch ??= { pins: {} };
          await persist();
        }
        if (profile && !state.watch) action(reviewList, 'Include my topics and chapter pins', () => void run({ includeWatch: true }));
        report(sharingAI ? 'Syncing Library and AI connections…' : 'Loading your account Library…', 'syncing');
        const call = await librarySession(account.id, {
          check, waiting: seconds => report('Large Library · continuing in ' + seconds + 's…', 'syncing'),
        });
        const messages: string[] = [];
        let problem = false;
        if (sharingAI) try {
          const ai = await syncProviders(call, state, check, apply, options.providers);
          check();
          if (ai.repair) {
            problem = true;
            messages.push('Confirm a valid model in Account to resume AI key sync');
            const notice = document.createElement('p');
            notice.textContent = 'An older OpenRouter model is invalid. New keys stay in your account until you confirm a model. Confirmation sends no AI prompt.' +
              (ai.selected ? '' : ' Use Choose provider below, save a valid model and sync again.');
            reviewList.append(notice);
            if (ai.selected) {
              const { version, revision, selected } = ai;
              action(reviewList, 'Use ' + selected.provider + ' · ' + selected.model,
                () => void run({ providers: { version, revision, repair: true } }));
            }
          } else if ('version' in ai && ai.version !== undefined) {
            problem = true;
            messages.push('Review AI changes');
            const { version, revision } = ai;
            review(reviewList, 'AI keys and model', keep =>
              void run({ providers: { version, revision, keep, repair: ai.confirmedRepair } }), ai.details);
          } else {
            await persist();
            messages.push(ai.count + (ai.count === 1 ? ' AI connection' : ' AI connections'));
          }
        } catch (issue) {
          check();
          problem = true;
          messages.push(issue instanceof Error && issue.message === 'provider-format'
            ? 'Check the provider key and model ID in AI settings'
            : issue instanceof Error && issue.message === 'unsaved'
              ? 'Save pending AI edits to resume key sync'
              : 'AI sync pending');
        }
        // A provider conflict or unavailable vault must never block the Library.
        const videos = await syncVideos(
          call, state, check, persist, refresh, options.video, profile ? 'profile' : 'account', logSkip
        );
        check();
        if (!videos.skipped) lastSkipLog = '';
        messages.unshift(videos.count + (videos.count === 1 ? ' video' : ' videos'));
        const reviewableSkips = videos.conflicts.filter(c => c.unconfirmed || c.recovery).length;
        const otherSkipped = Math.max(0, videos.skipped - reviewableSkips);
        if (otherSkipped) messages.push(otherSkipped + ' pending');
        if (videos.conflicts.length) {
          messages.push(videos.conflicts.length + ' to review in Account');
          for (const conflict of videos.conflicts) {
            if (conflict.recovery) {
              const missing = conflict.recovery === 'missing';
              review(reviewList, conflict.title || conflict.video,
                keep => void run({ video: { ...conflict, keep } }),
                missing
                  ? 'This video is missing from your account. It may have been deleted on another device. Restore the browser copy to sync it again.'
                  : 'The account returned an older revision with different content. Choose which copy to keep on both devices. This replaces the other copy.',
                missing ? 'missing' : 'conflict');
              continue;
            }
            review(
              reviewList,
              conflict.title && conflict.title !== conflict.video ? conflict.title : 'Saved YouTube video',
              keep => void run({ video: { ...conflict, keep } }),
              conflict.purged
                ? 'The account video changed since you emptied local Trash. Keep the new version or move it to account Trash.'
                : conflict.unconfirmed
                  ? 'This video changed locally before its first account sync. Sync the current copy to your account, or keep it only on this device.'
                  : undefined,
              conflict.purged ? 'purged' : conflict.unconfirmed ? 'unconfirmed' : 'conflict'
            );
          }
        }
        problem ||= Boolean(videos.skipped || videos.conflicts.length);
        if (state.watch && (profile || state.watch.accountOnly)) {
          try {
            const watch = await syncWatch(call, account.id, state.watch, check, watchClient, options.watch);
            await persist();
            check();
            for (const conflict of watch.conflicts) {
              review(reviewList, conflict.label, keep => void run({ watch: { ...conflict, keep } }),
                (conflict.summary ?? '') + ' Select the copy you want to use on both devices. This replaces the other copy.');
            }
            if (watch.conflicts.length) messages.push('Review topics or pins in Account');
            if (watch.pending) messages.push(watch.pending + ' topic or pin updates pending');
            if (watch.localOnly) messages.push('Browser-only topics or pins stay here');
            if (!watch.conflicts.length && !watch.pending && !watch.localOnly) messages.push('Topics & pins');
            problem ||= Boolean(watch.pending || watch.conflicts.length);
          } catch {
            check();
            problem = true;
            messages.push('Topics and pins pending');
          }
        }
        if (share && state.clips) {
          try {
            const clips = await syncClips(call, account.id, state.clips, check, persist, options.clip);
            check();
            for (const conflict of clips.conflicts)
              reviewCollection(reviewList, conflict, choice => void run({ clip: choice }));
            if (clips.localOnly && profile) action(reviewList, 'Include browser-only collections and notes',
              () => void run({ includeLocalClips: true }));
            if (clips.localOnly) messages.push(clips.localOnly + (clips.localOnly === 1 ? ' browser-only list' : ' browser-only lists'));
            if (clips.conflicts.length) messages.push('Review collections in Account');
            if (clips.pending) messages.push(clips.pending + ' collection updates pending');
            if (clips.capacity) messages.push('50 collection limit reached. Make room and sync again');
            if (!clips.conflicts.length && !clips.pending && !clips.capacity)
              messages.push(clips.count + (clips.count === 1 ? ' collection' : ' collections'));
            problem ||= Boolean(clips.pending || clips.capacity || clips.conflicts.length);
          } catch {
            check();
            problem = true;
            messages.push('Clip collections pending');
          }
        }
        if (!profile) messages.push(sharingAI ? 'Local-only videos stay here' : 'Account Library only');
        else if (!sharingAI) messages.push('AI sync paused');
        report((problem ? 'Partial sync' : 'Synced') + ' · ' + messages.join(' · ') + ' · ' +
          new Date().toLocaleTimeString(), problem ? 'partial' : profile ? 'synced' : 'account');
      }).then(() => {}, () => report('Sync incomplete. Check your connection. Retrying automatically.', 'offline'))
        .finally(() => {
          pending = null;
          if (version !== generation) return;
          toggle.disabled = retry.disabled = false;
          if (collections) collections.disabled = false;
          if (libraryToggle) libraryToggle.disabled = false;
          if (aiToggle) aiToggle.disabled = false;
          if (libraryAction) libraryAction.disabled = false;
          if (queued) {
            const next = queued;
            queued = undefined;
            return run(next);
          }
        });
      await pending;
    };
    manual = () => run();
    retry.onclick = () => void run();
    timer = setInterval(() => { if (!pending) void run(); }, 45000);
    void run();
  };
}
