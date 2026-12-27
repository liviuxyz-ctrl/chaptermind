import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS, type ExtensionSettings, type KnowledgeEntry } from '../src/shared/types';
import { bindLibrarySession, syncOwnerKey, syncStateKey } from '../src/shared/account-trash';
import { ACTIVE_SPACE_STORAGE_KEY, SPACES_STORAGE_KEY } from '../src/shared/spaces';
import { fingerprint } from '../src/shared/account-providers';
import { SEMANTIC_ENDPOINT, SEMANTIC_MODEL } from '../src/shared/semantic-search';

const api = vi.hoisted(() => ({
  currentAccount: vi.fn(), librarySession: vi.fn(), getEntry: vi.fn(), sendMessage: vi.fn(), seek: vi.fn(),
}));
vi.mock('../src/sidepanel/account', () => ({
  currentAccount: api.currentAccount, librarySession: api.librarySession,
}));
vi.mock('../src/sidepanel/messaging', () => ({ sendMessage: api.sendMessage, openOrSeekVideo: api.seek }));
vi.mock('../src/shared/kb-storage', () => ({ getEntry: api.getEntry }));

import { openMeaningLibrary, SearchApiChoice } from '../src/sidepanel/semantic-library';
import { bindMeaningSearch, cueTime, estimate, invalidatesMeaning } from '../src/sidepanel/components/meaning-search';
import { setKbEntries } from '../src/sidepanel/store';

const owner = 'user_fixture', A = 'A1234567890', B = 'B1234567890';
const accountKey = 'chaptermind.account.v1:https://search.example.test:offline';
const selection = { provider: 'openai', model: 'gpt-4.1-mini' };
const question = 'question';
const pick = [{ video: A, segments: [0] }];

function entry(videoId: string): KnowledgeEntry {
  return {
    videoId, durationSec: 160, title: 'Source', channelName: 'Creator', spaceId: 'dev',
    cleanedTranscript: [{ startSec: 3.125, durationSec: 1, text: 'Original caption', translation: 'Private translation' },
      { startSec: 90.5, durationSec: 1, text: 'Not selected' }],
    updatedAt: 12, savedAt: 10, tldr: 'Private summary', tags: ['private-tag'], myTake: 'Private opinion',
    keyTakeaways: [{ text: 'Private note', timestampSec: 3 }], chapters: [], entities: [], aiSponsors: [],
    url: '', channelUrl: '', aiProviderUsed: '', sponsorBlockCount: 0, sponsorTimeStrippedSec: 0,
  } as KnowledgeEntry;
}

// Arithmetic only. No live result or relevance is asserted.
function coordinates(count: number) {
  const values = [1, ...Array(511).fill(0)];
  const data = Array.from({ length: count }, (_, index) => ({ object: 'embedding', index, embedding: values }));
  const response = new Response(JSON.stringify({ data, model: SEMANTIC_MODEL, object: 'list',
    usage: { prompt_tokens: count, total_tokens: count } }), { headers: { 'content-type': 'application/json' } });
  return Object.defineProperty(response, 'url', { value: SEMANTIC_ENDPOINT });
}

async function setup() {
  const expires = Date.now() + 120_000;
  const settings: ExtensionSettings = { ...DEFAULT_SETTINGS, aiMode: 'api', apiProvider: 'openai',
    apiModel: selection.model, providerKeys: { openai: 'offline' }, apiKey: 'offline' };
  const remote = { keys: { openai: 'offline' }, selection: { ...selection }, revision: 3 };
  const state = {
    enabled: false, accountLibrary: 'active', shareAI: true, enrollingAI: false,
    ai: { selected: JSON.stringify(selection), hash: await fingerprint(remote.keys), revision: 3 },
    items: {} as Record<string, { revision: number; hash: string; unlinked?: boolean; purgedTrash?: boolean }>,
  };
  const stored: Record<string, unknown> = {
    [syncOwnerKey]: owner, [syncStateKey(owner)]: state, [ACTIVE_SPACE_STORAGE_KEY]: 'dev',
  };
  const session: Record<string, unknown> = { [accountKey]: 'session-fixture' };
  vi.stubGlobal('chrome', { storage: {
    local: { get: async () => structuredClone(stored) },
    session: { get: async () => structuredClone(session), set: async (data: object) => Object.assign(session, data) },
  } });
  const here = new Map<string, KnowledgeEntry>(), there = new Map<string, KnowledgeEntry>();
  const index: { video: string; revision: number; trashedAt?: number }[] = [];
  const reads: string[] = [];
  const checked = vi.fn(async () => {
    if (session[accountKey] !== 'session-fixture') throw new Error('revoked');
  });
  const call = vi.fn(async (op: string, values: { after?: string; video?: string } = {}) => {
    if (op === 'index') return { items: structuredClone(index.filter(row => row.video > (values.after ?? '')).slice(0, 200)) };
    if (op === 'providers') return structuredClone(remote);
    if (op === 'read') {
      reads.push(values.video!);
      return { revision: 6, entry: structuredClone(there.get(values.video!)) };
    }
    throw Error('unexpected operation');
  });
  api.currentAccount.mockResolvedValue({ id: owner, expires });
  api.librarySession.mockImplementation(async (id: string) => {
    expect(id).toBe(owner);
    await bindLibrarySession(owner, expires, accountKey, 'session-fixture');
    return Object.assign(call, { check: checked });
  });
  api.sendMessage.mockImplementation(async (message: { type: string }) => {
    expect(message).toEqual({ type: 'SETTINGS_GET' });
    return { settings: structuredClone(settings) };
  });
  api.getEntry.mockImplementation(async (id: string) => structuredClone(here.get(id)));
  const fetch = vi.fn(async (_url: string, init: RequestInit) => coordinates(JSON.parse(String(init.body)).input.length));
  vi.stubGlobal('fetch', fetch);
  async function add(row: KnowledgeEntry) {
    here.set(row.videoId, structuredClone(row));
    there.set(row.videoId, structuredClone(row));
    state.items[row.videoId] = { revision: 6, hash: await fingerprint(row) };
    index.push({ video: row.videoId, revision: 6 });
  }
  await add(entry(A));
  const ctrl = new AbortController();
  const ui = { visible: true };
  const open = () => openMeaningLibrary([...here.values()], ctrl.signal, () => ui.visible);
  const review = async () => (await open()).review(question, pick);
  return { add, open, review, settings, remote, state, stored, session, here, there, index, reads, call, fetch, ui, ctrl };
}
type Fixture = Awaited<ReturnType<typeof setup>>;

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('__CHAPTERMIND_ACCOUNT__', { origin: 'https://search.example.test' });
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('authorized account caption search', () => {
  it('requires a new panel choice for a previous subscription preference and a separate paid review', async () => {
    const f = await setup();
    f.settings.aiMode = 'subscription';
    const original = structuredClone(f.settings);
    await expect(f.open()).rejects.toBeInstanceOf(SearchApiChoice);
    expect(f.call).not.toHaveBeenCalled();
    const library = await openMeaningLibrary([...f.here.values()], f.ctrl.signal, () => f.ui.visible, 'openai-for-this-panel');
    const review = await library.review(question, pick);
    expect(f.fetch).not.toHaveBeenCalled();
    await expect(review.send(false, review.preview.estimatedMicroUsd, vi.fn())).rejects.toThrow();
    expect(f.fetch).not.toHaveBeenCalled();
    expect(f.settings).toEqual(original);
    await expect(f.open()).rejects.toBeInstanceOf(SearchApiChoice);
  });

  it.each(['foreign profile', 'other provider', 'paused AI', 'unrecognized mode', 'mismatched key'])(
    'keeps the normal verification after choosing OpenAI for search with %s', async issue => {
      const f = await setup();
      f.settings.aiMode = 'subscription';
      if (issue === 'foreign profile') f.stored[syncOwnerKey] = 'user_else';
      if (issue === 'other provider') f.settings.apiProvider = 'openrouter';
      if (issue === 'paused AI') f.state.shareAI = false;
      if (issue === 'unrecognized mode') Object.assign(f.settings, {aiMode:'invalid'});
      if (issue === 'mismatched key') f.settings.apiKey = 'different';
      await expect(openMeaningLibrary([...f.here.values()], f.ctrl.signal, () => f.ui.visible,
        'openai-for-this-panel')).rejects.toThrow();
      expect(f.fetch).not.toHaveBeenCalled();
      expect(f.call).not.toHaveBeenCalled();
    });

  it('rechecks the remote connection before the paid request for an older profile', async () => {
    const f = await setup();
    f.settings.aiMode = 'subscription';
    const library = await openMeaningLibrary([...f.here.values()], f.ctrl.signal, () => f.ui.visible, 'openai-for-this-panel');
    const review = await library.review(question, pick);
    f.remote.revision++;
    await expect(review.send(true, review.preview.estimatedMicroUsd, vi.fn())).rejects.toThrow();
    expect(f.fetch).not.toHaveBeenCalled();
  });

  it.each([undefined, { origin: 'http://127.0.0.1:8791' }, { origin: 'https://bad.example.test/other' }])(
    'blocks an unconfigured or noncanonical account origin before loading captions (%j)', async build => {
      vi.stubGlobal('__CHAPTERMIND_ACCOUNT__', build);
      const f = await setup();
      await expect(f.open()).rejects.toThrow();
      expect(f.fetch).not.toHaveBeenCalled();
      expect(api.librarySession).not.toHaveBeenCalled();
    },
  );

  it('only sends the exact reviewed passage and question, then only the question with a warm cache', async () => {
    const f = await setup();
    const library = await f.open();
    expect(library.videos.map(v => v.id)).toEqual([A]);
    expect((await library.passages(A))[0]).toMatchObject({ startSec: 3.125, text: 'Original caption' });
    const first = await library.review(question, pick);
    expect(f.fetch).not.toHaveBeenCalled();
    await expect(first.verifyJump(A)).rejects.toThrow();
    expect(first.preview).toMatchObject({ requests: 1, uncached: 1, total: 2, partial: true, estimatedMicroUsd: 1 });
    const sent = vi.fn();
    const result = await first.send(true, 1, sent);
    expect(f.fetch).toHaveBeenCalledTimes(1);
    expect(sent).toHaveBeenCalledOnce();
    const [url, init] = f.fetch.mock.calls[0]!;
    expect(url).toBe(SEMANTIC_ENDPOINT);
    expect(init).toMatchObject({ method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error',
      referrerPolicy: 'no-referrer', headers: { Authorization: 'Bearer offline', 'Content-Type': 'application/json' } });
    expect(JSON.parse(String(init.body))).toEqual({ model: SEMANTIC_MODEL, dimensions: 512, encoding_format: 'float',
      input: ['Original caption', question] });
    expect(result.hits[0]?.segment).toMatchObject({ video: A, startSec: 3.125, lastSec: 3.125, revision: 6 });
    expect(JSON.stringify({ library, result, first })).not.toMatch(/offline|session-fixture|Private|private-tag|user_fixture/);
    await first.verifyJump(A);
    await expect(first.verifyJump(B)).rejects.toThrow();
    await expect(first.send(true, 1, sent)).rejects.toThrow();
    const second = await library.review('another', pick);
    expect(result.current()).toBe(false);
    expect(second.preview.uncached).toBe(0);
    await second.send(true, 1, sent);
    expect(JSON.parse(String(f.fetch.mock.calls[1]![1].body)).input).toEqual(['another']);
    expect(f.fetch).toHaveBeenCalledTimes(2);
    expect(f.call.mock.calls.every(([op]) => ['index', 'read', 'providers'].includes(op))).toBe(true);
    expect(f.reads).toEqual([A, A]);
  });

  it('excludes unsynced, unknown Space, Trash, unlinked, muted, modified and local-only rows before read', async () => {
    const f = await setup();
    await f.add({ ...entry(B), spaceId: 'finance' });
    await f.add({ ...entry('C1234567890'), spaceId: 'missing' });
    await f.add({ ...entry('D1234567890'), stance: 'exclude' });
    await f.add({ ...entry('E1234567890'), trashedAt: 45 });
    await f.add(entry('F1234567890'));
    f.state.items.F1234567890!.unlinked = true;
    await f.add(entry('G1234567890'));
    f.here.get('G1234567890')!.myTake = 'new edit';
    f.here.set('H1234567890', entry('H1234567890'));
    await f.add(entry('I1234567890'));
    f.index.at(-1)!.trashedAt = 1;
    await f.add(entry('J1234567890'));
    f.state.items.J1234567890!.purgedTrash = true;
    const library = await f.open();
    expect(library.videos.map(v => v.id)).toEqual([A]);
    for (const id of [...f.here.keys()].slice(1)) {
      await expect(library.passages(id)).rejects.toThrow();
      await expect(library.review(question, [{ video: id, segments: [0] }])).rejects.toThrow();
    }
    expect(f.reads).toEqual([]);
    expect(f.fetch).not.toHaveBeenCalled();
  });

  it('paginates the whole account index before probing a reviewed video', async () => {
    const f = await setup();
    f.index.unshift(...Array.from({ length: 200 }, (_, i) => ({ video: String(i).padStart(11, '0'), revision: 1 })));
    await f.review();
    expect(f.call).toHaveBeenCalledWith('index', { after: '00000000199' });
    expect(f.reads).toEqual([A]);
    f.index.push({ video: A, revision: 6 });
    await expect(f.open()).rejects.toThrow();
  });

  it('never sends on decline, budget mismatch, oversized selection or a replaced review', async () => {
    const f = await setup();
    const library = await f.open();
    for (const [confirmed, amount] of [[false, 1], [true, 0], [true, 2]] as const) {
      const review = await library.review(question, pick);
      await expect(review.send(confirmed, amount, vi.fn())).rejects.toThrow();
      await expect(review.send(true, 1, vi.fn())).rejects.toThrow();
    }
    await expect(library.review(question, [{ video: A, segments: Array(32).fill(0) }])).rejects.toThrow();
    const old = await library.review(question, pick);
    await library.review('changed', pick);
    await expect(old.send(true, 1, vi.fn())).rejects.toThrow();
    expect(f.fetch).not.toHaveBeenCalled();
  });

  it('refuses a guest and a mismatched account row before preview', async () => {
    const f = await setup();
    api.currentAccount.mockResolvedValueOnce(null);
    await expect(f.open()).rejects.toThrow();
    expect(f.call).not.toHaveBeenCalled();
    f.there.get(A)!.cleanedTranscript[0]!.text = 'different wire content';
    await expect(f.review()).rejects.toThrow();
    expect(f.fetch).not.toHaveBeenCalled();
  });

  const changes: Record<string, (f: Fixture) => void> = {
    'other active account': f => { f.stored[syncOwnerKey] = 'user_else'; },
    'signed out': f => { delete f.session[accountKey]; },
    'Library pause': f => { f.state.accountLibrary = 'paused'; },
    'AI pause': f => { f.state.shareAI = false; },
    'unsynced provider': f => { f.state.enrollingAI = true; },
    'different Space': f => { f.stored[ACTIVE_SPACE_STORAGE_KEY] = 'finance'; },
    'unknown Space': f => { f.stored[ACTIVE_SPACE_STORAGE_KEY] = 'gone'; },
    'missing Spaces': f => { f.stored[SPACES_STORAGE_KEY] = []; },
    'subscription mode': f => { f.settings.aiMode = 'subscription'; },
    'local provider switch': f => { f.settings.apiProvider = 'openrouter'; },
    'local model change': f => { f.settings.apiModel = 'gpt-other'; },
    'remote provider switch': f => { f.remote.selection.provider = 'openrouter'; },
    'remote key rotation': f => { f.remote.keys.openai = 'changed'; },
    'remote model change': f => { f.remote.selection.model = 'gpt-other'; },
    'remote provider revision': f => { f.remote.revision++; },
    'provider revoked': f => { f.remote.keys.openai = ''; },
    'remote video revision': f => { f.index[0]!.revision++; },
    'remote Trash': f => { f.index[0]!.trashedAt = 123; },
    'deleted video': f => { f.index.pop(); },
    'local caption edit': f => { f.here.get(A)!.cleanedTranscript[0]!.text = 'edited'; },
    'newly muted': f => { f.here.get(A)!.stance = 'exclude'; },
    'visibility': f => { f.ui.visible = false; },
    'cancel': f => { f.ctrl.abort(); },
  };
  it.each(Object.keys(changes))('blocks a stale review after %s', async label => {
    const f = await setup();
    const review = await f.review();
    changes[label]!(f);
    await expect(review.send(true, 1, vi.fn())).rejects.toThrow();
    expect(f.fetch).not.toHaveBeenCalled();
  });

  it.each(['remote key rotation', 'remote Trash', 'different Space', 'signed out', 'cancel'])(
    'discards the reply after %s during dispatch', async label => {
      const f = await setup();
      const review = await f.review();
      f.fetch.mockImplementationOnce(async () => { changes[label]!(f); return coordinates(2); });
      await expect(review.send(true, 1, vi.fn())).rejects.toThrow();
      expect(f.fetch).toHaveBeenCalledOnce();
      await expect(review.verifyJump(A)).rejects.toThrow();
    });
  it('expires the account and prevents access to a stale jump', async () => {
    const f = await setup();
    const review = await f.review();
    const result = await review.send(true, 1, vi.fn());
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 180_000);
    expect(result.current()).toBe(false);
    await expect(review.verifyJump(A)).rejects.toThrow();
    expect(f.fetch).toHaveBeenCalledOnce();
  });
});

describe('panel scope events and labels', () => {
  it('tracks session, account, model, Space and CM-102 writes and ignores unrelated changes', () => {
    for (const key of [syncOwnerKey, syncStateKey(owner), ACTIVE_SPACE_STORAGE_KEY, SPACES_STORAGE_KEY,
      'chaptermind_settings', 'chaptermind_watchlist_revision_v1'])
      expect(invalidatesMeaning({ [key]: { newValue: {} } }, 'local')).toBe(true);
    expect(invalidatesMeaning({ [accountKey]: { oldValue: 'old' } }, 'session')).toBe(true);
    expect(invalidatesMeaning({ 'cm.sync.verified-session': { newValue: {} } }, 'session')).toBe(false);
    expect(invalidatesMeaning({ 'cm.sync.verified-session': {
      oldValue: { owner, version: 1 }, newValue: { owner: 'user_other', version: 1 },
    } }, 'session')).toBe(true);
    expect(invalidatesMeaning({ [syncStateKey(owner)]: { oldValue: { watch: 1 }, newValue: { watch: 2 } } }, 'local')).toBe(false);
  });
  it('preserves fractional starting times and small estimated charges', () => {
    expect(cueTime(3673.125)).toBe('1:01:13.125');
    expect(estimate(1)).toBe('US$0.000001');
  });
});

// Tiny event surface for the real picker, review and result handlers. No browser profile or player.
class TestElement {
  type = '';
  value = '';
  textContent = '';
  children: TestElement[] = [];
  classList = { contains: (name: string) => name === 'active' };
  isConnected = true;
  open = false;
  disabled = false;
  checked = false;
  hidden = false;
  onchange?: () => void;
  oninput?: () => void;
  listeners = new Map<string, () => void>();
  constructor(readonly tag: string) {}
  get options() { return this.children; }
  append(...children: TestElement[]) { this.children.push(...children); }
  replaceChildren(...children: TestElement[]) {
    for (const old of this.children) old.isConnected = false;
    this.children = children;
  }
  setAttribute() {}
  toggleAttribute() {}
  addEventListener(name: string, handler: () => void) { this.listeners.set(name, handler); }
  fire(name: string) { this.listeners.get(name)?.(); }
  all(): TestElement[] { return [this, ...this.children.flatMap(n => n.all())]; }
  querySelectorAll(tag: string) { return this.all().filter(n => n.tag === tag); }
  find(label: string) { return this.all().find(n => n.textContent === label); }
  labels() { return this.all().map(n => n.textContent).join(' '); }
}

it.each(['api','subscription'] as const)('requires separate review and clears on Space change in %s mode', async mode => {
  const f = await setup();
  f.settings.aiMode = mode;
  setKbEntries([...f.here.values()]);
  const panel = new TestElement('details'), root = new TestElement('div'), status = new TestElement('p');
  const elements: Record<string, TestElement> = {
    'meaning-content': root, 'meaning-status': status, 'tab-kb': new TestElement('section'),
    'account-moments': new TestElement('section'),
  };
  vi.stubGlobal('document', {
    hidden: false, addEventListener() {}, querySelector: () => panel, getElementById: (id: string) => elements[id],
    createElement: (tag: string) => new TestElement(tag), createTextNode: (text: string) => ({ ...new TestElement('text'),
      textContent: text, all() { return [this]; } }),
  });
  vi.stubGlobal('window', { addEventListener() {} });
  vi.stubGlobal('MutationObserver', class { observe() {} });
  vi.stubGlobal('Option', class extends TestElement {
    constructor(text: string, value: string) { super('option'); this.value = value; this.textContent = text; }
  });
  let changed!: (changes: Record<string, chrome.storage.StorageChange>, area: string) => void;
  Object.assign(chrome.storage, { onChanged: { addListener: (handler: typeof changed) => { changed = handler; } } });
  bindMeaningSearch();
  expect(f.call).not.toHaveBeenCalled();
  panel.open = true;
  panel.fire('toggle');
  if (mode === 'subscription') {
    await vi.waitFor(() => expect(root.find('Use OpenAI for search')).toBeDefined());
    expect(status.textContent).toContain('synced OpenAI key');
    expect(root.labels()).toContain('review the passages and cost');
    expect(root.labels()).not.toContain('Original caption');
    expect(f.fetch).not.toHaveBeenCalled();
    const stale = root.find('Use OpenAI for search')!;
    panel.open = false;
    panel.fire('toggle');
    panel.open = true;
    panel.fire('toggle');
    await vi.waitFor(() => expect(root.find('Use OpenAI for search')).toBeDefined());
    stale.fire('click');
    expect(f.call).not.toHaveBeenCalled();
    root.find('Use OpenAI for search')!.fire('click');
  }
  await vi.waitFor(() => expect(root.querySelectorAll('input')).toHaveLength(3));
  const [field, first] = root.querySelectorAll('input');
  const preview = root.find('Review passages and cost')!;
  expect(preview.disabled).toBe(true);
  field!.value = question;
  field!.oninput!();
  expect(preview.disabled).toBe(true);
  first!.checked = true;
  first!.onchange!();
  expect(preview.disabled).toBe(false);
  preview.fire('click');
  await vi.waitFor(() => expect(root.find('Send one paid request')).toBeDefined());
  expect(root.labels()).toContain('US$0.000001');
  expect(root.labels()).toContain('Original caption');
  expect(root.labels()).not.toMatch(/Private|Not selected|offline/);
  expect(f.fetch).not.toHaveBeenCalled();
  const confirm = root.find('Send one paid request')!;
  confirm.fire('click');
  confirm.fire('click');
  await vi.waitFor(() => expect(root.find('Open at 0:03.125')).toBeDefined());
  expect(f.fetch).toHaveBeenCalledOnce();
  expect(root.labels()).toContain('Source · Creator');
  expect(f.settings.aiMode).toBe(mode);
  expect(status.textContent).toContain('2 input tokens');
  expect(api.seek).not.toHaveBeenCalled();
  root.find('Open at 0:03.125')!.fire('click');
  await vi.waitFor(() => expect(api.seek).toHaveBeenCalledWith(A, 3.125));
  changed({ [ACTIVE_SPACE_STORAGE_KEY]: { newValue: 'finance' } }, 'local');
  expect(root.labels()).not.toMatch(/Original caption|Source|question/);
  expect(root.find('Start again')).toBeDefined();
});
