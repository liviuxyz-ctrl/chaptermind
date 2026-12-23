import { getAllEntries, getEntry, putEntry } from '../shared/kb-storage';
import type { ExtensionSettings, KnowledgeEntry } from '../shared/types';
import { librarySession, type Account } from './account';
import { connections } from './connection-backup';
import { sendMessage } from './messaging';

type Call = Awaited<ReturnType<typeof librarySession>>;
type Moment = { id: string; videoId: string; seconds: number; note?: string; createdAt: number; spaceId?: string };
type Stamp = { revision: number; hash: string; selected?: string };
type Selection = { provider: typeof supported[number]; model: string };
type State = { enabled: boolean; items: Record<string, Stamp>; ai?: Stamp };
type Keys = Record<string, string>;
const supported = ['openai', 'openrouter', 'anthropic', 'gemini', 'deepseek'] as const;

async function fingerprint(value: object) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value)));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

function providerKeys(s: ExtensionSettings): Keys {
  const keys: Keys = {};
  for (const c of connections(s)) {
    if (c.kind === 'provider' && c.provider !== 'custom' && !c.url) keys[c.provider] = c.key;
  }
  return keys;
}

async function providers(call: Call, state: State, check: () => void,
    apply: (patch: Partial<ExtensionSettings>) => Promise<void>) {
  const read = async () => (await sendMessage<{ settings: ExtensionSettings }>({ type: 'SETTINGS_GET' })).settings;
  const settings = await read();
  const local = providerKeys(settings);
  const hash = await fingerprint(local);
  const localSelection: Selection | null = settings.apiProvider !== 'custom' && local[settings.apiProvider] &&
      /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(settings.apiModel) && !/^(sk-|AIza|cm1-)/.test(settings.apiModel)
    ? { provider: settings.apiProvider, model: settings.apiModel } : null;
  let selection = localSelection;
  const remote: { keys: Keys; revision: number; selection?: Selection | null } = await call('providers');
  check();
  const previous = state.ai;
  let revision = remote.revision;
  let keys = local;
  if (previous?.revision !== revision) {
    if (previous && previous.hash !== hash) throw new Error('conflict');
    if (previous?.selected && previous.selected !== JSON.stringify(localSelection)) throw new Error('conflict');
    if (remote.selection && supported.includes(remote.selection.provider) && remote.keys[remote.selection.provider])
      selection = remote.selection;
    keys = remote.keys;
    if (!previous) {
      for (const [name, value] of Object.entries(local)) {
        if (keys[name] && keys[name] !== value) throw new Error('conflict');
      }
      keys = { ...keys, ...local };
    }
  }
  if (supported.some(p => keys[p] !== remote.keys[p]) ||
      (selection && JSON.stringify(selection) !== JSON.stringify(remote.selection))) {
    revision = (await call('setProviders', { keys, revision, selection })).revision;
  }
  if (supported.some(p => keys[p] !== local[p]) || JSON.stringify(selection) !== JSON.stringify(localSelection)) {
    const current = await read();
    if (hash !== await fingerprint(providerKeys(current))) throw new Error('conflict');
    check();
    const patch: Partial<ExtensionSettings> = { providerKeys: {} };
    for (const p of supported) {
      if (keys[p] === local[p]) continue;
      patch.providerKeys![p] = keys[p] || '';
      if (current.apiProvider === p) patch.apiKey = keys[p] || '';
    }
    if (selection && keys[selection.provider] && settings.apiProvider !== 'custom') {
      patch.apiProvider = selection.provider;
      patch.apiModel = selection.model;
      patch.apiKey = keys[selection.provider];
    }
    await apply(patch);
  }
  state.ai = { revision, selected: JSON.stringify(selection), hash: await fingerprint(providerKeys(await read())) };
  return Object.keys(keys).length;
}

export function mergeMoment(entry: KnowledgeEntry | undefined, row: Moment): KnowledgeEntry {
  const { videoId, createdAt, seconds } = row;
  const text = row.note || 'Bookmark';
  const base: KnowledgeEntry = entry ?? {
    videoId, title: 'Saved YouTube video', url: 'https://www.youtube.com/watch?v=' + videoId,
    durationSec: 0, channelName: '', channelUrl: '', savedAt: createdAt, updatedAt: createdAt,
    aiProviderUsed: '', tldr: '', tags: [], chapters: [], entities: [], cleanedTranscript: [],
    keyTakeaways: [], aiSponsors: [], sponsorBlockCount: 0, sponsorTimeStrippedSec: 0,
    ...(row.spaceId ? { spaceId: row.spaceId } : {}),
  };
  if (base.keyTakeaways.some(k => k.timestampSec === seconds && k.text === text)) return base;
  return { ...base, updatedAt: Math.max(base.updatedAt, createdAt),
    keyTakeaways: [...base.keyTakeaways, { text, timestampSec: seconds }] };
}

async function withTitle(entry: KnowledgeEntry): Promise<KnowledgeEntry> {
  if (entry.title && entry.title !== entry.videoId && entry.title !== 'Saved YouTube video') return entry;
  try {
    const url = new URL('https://www.youtube.com/oembed');
    url.searchParams.set('url', 'https://www.youtube.com/watch?v=' + entry.videoId);
    url.searchParams.set('format', 'json');
    const result = await fetch(url, { credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(4500) });
    if (result.ok) {
      const row = await result.json();
      if (typeof row.title === 'string' && row.title.trim() && typeof row.author_name === 'string')
        return { ...entry, title: row.title, channelName: row.author_name };
    }
  } catch { /* Retry public metadata next cycle. */ }
  return { ...entry, title: 'Saved YouTube video' };
}

async function syncVideos(call: Call, state: State, check: () => void, persist: () => Promise<void>) {
  const local = new Map((await getAllEntries()).map(e => [e.videoId, e]));
  const ids = new Set(local.keys());
  const remote = new Map<string, number>();
  const moments = new Map<string, Moment[]>();
  let after = '';
  for (;;) {
    const { items } = await call('index', { after });
    for (const row of items) {
      remote.set(row.video, row.revision);
      ids.add(row.video);
      after = row.video;
    }
    if (items.length < 200) break;
  }
  after = '';
  for (;;) {
    const { items } = await call('moments', { after });
    for (const row of items as Moment[]) {
      ids.add(row.videoId);
      moments.set(row.videoId, [...moments.get(row.videoId) ?? [], row]);
      after = row.id;
    }
    if (items.length < 100) break;
  }
  let changed = false;
  let active = 0;
  for (const video of ids) {
    check();
    const known = state.items[video];
    const original = local.get(video);
    let entry = original;
    let revision = remote.get(video) ?? 0;
    const before = original ? await fingerprint(original) : '';
    if (revision && (revision !== known?.revision || !entry)) {
      const incoming = await call('read', { video });
      if (original && known?.hash !== before && await fingerprint(incoming.entry) !== before) throw new Error('conflict');
      revision = incoming.revision;
      entry = incoming.entry;
    }
    if (entry?.trashedAt && !revision) continue;
    if (!entry && known && !revision) continue;
    const prior = entry && revision !== known?.revision && revision ? await fingerprint(entry) : known?.hash;
    for (const row of moments.get(video) ?? []) entry = mergeMoment(entry, row);
    if (!entry) continue;
    if (!entry.trashedAt) {
      active++;
      entry = await withTitle(entry);
    }
    const hash = await fingerprint(entry);
    check();
    if (!revision || hash !== prior) revision = (await call('write', { video, revision, entry })).revision;
    if (hash !== before) {
      const now = await getEntry(video);
      if ((now ? await fingerprint(now) : '') !== before) throw new Error('conflict');
      check();
      await putEntry(entry);
      changed = true;
    }
    if (known?.hash !== hash || known.revision !== revision) {
      state.items[video] = { hash, revision };
      await persist();
    }
  }
  return { changed, count: active };
}

let manual: (() => Promise<void>) | undefined;
export async function refreshAccountLibrary() { await manual?.(); }

export function bindSync(apply: (patch: Partial<ExtensionSettings>) => Promise<void>, refresh: () => Promise<void>) {
  const panel = document.getElementById('account-sync');
  const toggle = document.querySelector<HTMLButtonElement>('#account-enable');
  const retry = document.querySelector<HTMLButtonElement>('#account-retry');
  const status = document.getElementById('account-progress');
  let generation = 0;
  let timer: ReturnType<typeof setInterval>;
  return (account: Account | null) => {
    const version = ++generation;
    clearInterval(timer);
    manual = undefined;
    if (!panel || !toggle || !retry || !status) return;
    panel.hidden = !account;
    status.textContent = '';
    if (!account) return;
    const key = 'cm.sync.1.' + account.id;
    const check = () => { if (version !== generation) throw new Error('changed'); };
    const run = async (flip = false) => {
      if (version !== generation) return;
      toggle.disabled = retry.disabled = true;
      try {
        await navigator.locks.request('cm-library-sync', async () => {
          const state: State = (await chrome.storage.local.get(key))[key] ?? { enabled: false, items: {} };
          const persist = async () => { check(); await chrome.storage.local.set({ [key]: state }); };
          check();
          if (flip) { state.enabled = !state.enabled; await persist(); }
          toggle.textContent = state.enabled ? 'Pause sync' : 'Enable account sync';
          retry.hidden = !state.enabled;
          if (!state.enabled) { status.textContent = 'Sync is off on this profile.'; return; }
          status.textContent = 'Syncing your account…';
          const call = await librarySession(account.id);
          const count = await providers(call, state, check, apply);
          await persist();
          const videos = await syncVideos(call, state, check, persist);
          check();
          if (videos.changed) await refresh();
          status.textContent = 'Synced · ' + videos.count + (videos.count === 1 ? ' video · ' : ' videos · ') + count + (count === 1 ? ' AI connection · ' : ' AI connections · ') + new Date().toLocaleTimeString();
        });
      } catch (e) {
        if (version === generation) status.textContent = e instanceof Error && ['conflict', 'Sync 409'].includes(e.message)
          ? 'Conflicting changes. Both copies kept. Review before retrying.'
          : 'Sync incomplete. Check your connection. Retrying automatically.';
      } finally {
        if (version === generation) toggle.disabled = retry.disabled = false;
      }
    };
    manual = async () => {
      await run();
      if (version === generation && status.textContent?.match(/^(Sync incomplete|Conflicting)/)) throw new Error('Incomplete sync');
    };
    toggle.onclick = () => void run(true);
    retry.onclick = () => void run();
    timer = setInterval(() => { if (!toggle.disabled) void run(); }, 45000);
    void run();
  };
}
