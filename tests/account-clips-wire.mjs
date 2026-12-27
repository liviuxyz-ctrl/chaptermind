// Optional offline check with Node 24 and a trusted local Library sandbox checkout.
// node tests/account-clips-wire.mjs <path-to-sandbox>
// Runs the actual browser handlers, account sync and Library route. No credentials, account, network or disk database.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildSync } from 'esbuild';

if (!process.argv[2]) throw new Error('Provide a local Library sandbox checkout.');
const sandbox = resolve(process.argv[2]);
const root = fileURLToPath(new URL('../', import.meta.url));
const local = {}, session = {};
const area = record => ({
  get: async keys => Object.fromEntries((Array.isArray(keys) ? keys : [keys]).filter(key => key in record)
    .map(key => [key, structuredClone(record[key])])),
  set: async values => Object.assign(record, structuredClone(values)),
});
globalThis.chrome = { storage: { local: area(local), session: area(session) }, runtime: { sendMessage: async () => {} } };
globalThis.fetch = () => { throw new Error('No network during the offline check'); };
const { library } = await import(pathToFileURL(join(sandbox, 'src/library.mjs')));
const entry = [
  'export { featuresLibraryHandlers } from "./src/background/handlers/features-library.ts"',
  'export { syncClips } from "./src/sidepanel/clip-sync.ts"',
  'export { confirmClipDeletion } from "./src/sidepanel/components/clip-collections.ts"',
  'export { reviewedClipVersion } from "./src/shared/account-clips.ts"',
  'export { bindLibrarySession, syncStateKey, syncOwnerKey } from "./src/shared/account-trash.ts"',
  'export { CLIP_COLLECTIONS_STORAGE_KEY } from "./src/shared/clip-collections.ts"',
].join('\n');
const program = buildSync({
  stdin: { contents: entry, resolveDir: root, loader: 'ts' }, platform: 'node', bundle: true, write: false, format: 'esm',
});
const browser = await import('data:text/javascript;base64,' + Buffer.from(program.outputFiles[0].contents).toString('base64'));
const database = new DatabaseSync(':memory:');
const env = { SAVES_DB: { prepare: query => ({ bind: (...args) => {
  const statement = database.prepare(query);
  return {
    first: async () => statement.get(...args) ?? null,
    all: async () => ({ results: statement.all(...args) }),
    run: async () => ({ meta: statement.run(...args) }),
  };
} }) } };
const owner = 'user_clips_fixture';
const key = browser.syncStateKey(owner);
const sessionKey = 'chaptermind.account.v1:fixture';
const storageKey = browser.CLIP_COLLECTIONS_STORAGE_KEY;
const route = async (op, args = {}, account = owner) => {
  const input = new Request('https://fixture.invalid/library', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...args, owner: account, op }),
  });
  const result = await library(input, env, account);
  if (!result.ok) throw new Error('Sync ' + result.status);
  return result.json();
};
let requests = [], offline = false, lose = false, onRead;
const call = Object.assign(async (op, args) => {
  if (offline) throw new Error('offline');
  requests.push(op);
  const result = await route(op, args);
  if (op === 'clipRead' && onRead) await onRead();
  if (op === 'clipWrite' && lose) throw new Error('lost receipt');
  return result;
}, { check: async () => assert.equal(session[sessionKey], 'synthetic-only') });
const sync = async choice => navigator.locks.request('cm-library-sync', async () => {
  const state = structuredClone(local[key]);
  return browser.syncClips(call, owner, state.clips, () => {}, extra =>
    chrome.storage.local.set({ ...extra, [key]: state }), choice);
});
async function edit(type, args) {
  const result = await browser.featuresLibraryHandlers[type]({ type, ...args }, { fromExtensionPage: true });
  assert.equal(result.ok, true);
  return result;
}

try {
  database.exec(readFileSync(join(sandbox, 'migrations/0006_clip_collections.sql'), 'utf8'));
  local[key] = { enabled: true, clips: { enabled: true, stamps: [] } };
  local[browser.syncOwnerKey] = owner;
  session[sessionKey] = 'synthetic-only';
  await browser.bindLibrarySession(owner, Date.now() + 120000, sessionKey, session[sessionKey]);

  const created = await edit('CLIP_COLLECTION_SAVE', { name: 'Știință și idei' });
  const id = created.collection.id;
  for (let i = 0; i < 3; ++i) {
    await edit('CLIP_COLLECTION_ITEM_ADD', {
      collectionId: id, item: { videoId: 'saved000001', startSec: i * 8 + .5, endSec: i * 8 + 4.5,
        clipId: 'takeaway-' + i, note: 'Example ' + i },
    });
  }
  const inBrowser = () => local[storageKey].collections.find(c => c.id === id);
  const read = () => route('clipRead', { id });
  const upload = (revision, collection) => route('clipWrite', { id, revision, collection });
  assert.equal((await sync()).count, 1);
  assert.deepEqual((await read()).collection, inBrowser());
  assert.deepEqual(await route('clipRead', { id }, 'user_other_fixture'), { id, revision: 0, collection: null });
  requests = [];
  await sync();
  assert.deepEqual(requests, ['clipIndex']);

  const reviewed = structuredClone(inBrowser());
  const expected = await browser.reviewedClipVersion(reviewed);
  const phone = (await read()).collection;
  phone.items.reverse();
  phone.items[1].note = 'Phone note';
  // Keep the millisecond identical to show that timestamps alone are insufficient.
  const staleDelete = await browser.confirmClipDeletion(reviewed, async prompt => {
    assert.equal(prompt.danger, true);
    assert.ok(prompt.message.includes(reviewed.name));
    await upload(1, phone);
    await sync();
    return true;
  });
  assert.equal(staleDelete.expected, expected);
  assert.deepEqual(inBrowser(), phone);
  const before = structuredClone(local);
  const itemId = reviewed.items[0].id;
  for (const command of [
    staleDelete,
    { type: 'CLIP_COLLECTION_SAVE', id, name: 'Stale rename',
      expected: await browser.reviewedClipVersion({ ...reviewed, name: 'Before' }, true) },
    { type: 'CLIP_COLLECTION_ITEM_ADD', expected, collectionId: id, item: { videoId: 'saved000001', startSec: 92 } },
    { type: 'CLIP_COLLECTION_ITEM_REMOVE', expected, collectionId: id, itemId },
    { type: 'CLIP_COLLECTION_REORDER', expected, collectionId: id, itemId, toIndex: 1 },
    { type: 'CLIP_COLLECTION_EXPORT', id, expected },
  ]) {
    const result = await browser.featuresLibraryHandlers[command.type](command, { fromExtensionPage: true });
    assert.equal(result.ok, false);
    assert.match(result.error, /changed/);
    assert.deepEqual(local, before);
  }
  requests = [];
  await sync();
  assert.deepEqual(requests, ['clipIndex']);
  assert.equal(await browser.confirmClipDeletion(phone, async () => false), null);

  // A rename must preserve an independent item edit. It still cannot overwrite a second rename.
  const nameVersion = await browser.reviewedClipVersion(reviewed, true);
  await edit('CLIP_COLLECTION_SAVE', { id, expected: nameVersion, name: 'Revised title' });
  assert.equal(inBrowser().name, 'Revised title');
  assert.deepEqual(inBrowser().items, phone.items);
  const conflict = await browser.featuresLibraryHandlers.CLIP_COLLECTION_SAVE(
    { type: 'CLIP_COLLECTION_SAVE', id, expected: nameVersion, name: 'Competing rename' }, { fromExtensionPage: true });
  assert.equal(conflict.ok, false);
  assert.match(conflict.error, /changed/);
  assert.equal(inBrowser().name, 'Revised title');
  assert.deepEqual(inBrowser().items, phone.items);
  await edit('CLIP_COLLECTION_REORDER', { collectionId: id, expected: await browser.reviewedClipVersion(inBrowser()),
    itemId: phone.items[2].id, toIndex: 0 });
  offline = true;
  await assert.rejects(sync(), /offline/);
  offline = false;
  lose = true;
  assert.equal((await sync()).pending, 1);
  lose = false;
  await sync();
  assert.deepEqual((await read()).collection, inBrowser());
  assert.equal((await read()).revision, 3);

  await edit('CLIP_COLLECTION_SAVE', { id, name: 'From browser' });
  await upload(3, { ...phone, name: 'From phone' });
  const stale = (await sync()).conflicts[0];
  assert.ok(stale);
  await edit('CLIP_COLLECTION_SAVE', { id, name: 'Second change' });
  const changed = await sync({ ...stale, keep: 'remote' });
  assert.equal(changed.conflicts.length, 1);
  await sync({ ...changed.conflicts[0], keep: 'local' });
  assert.equal((await read()).collection.name, 'Second change');

  await upload(5, { ...phone, name: 'While open' });
  onRead = async () => { await edit('CLIP_COLLECTION_DELETE', { id }); };
  assert.equal((await sync()).pending, 1);
  onRead = undefined;
  assert.equal(inBrowser(), undefined);
  const removal = (await sync()).conflicts[0];
  assert.equal(removal.local, null);
  await sync({ ...removal, keep: 'local' });
  assert.deepEqual(await read(), { id, revision: 7, collection: null });

  local[storageKey].collections.push(phone);
  const tombstone = (await sync()).conflicts[0];
  assert.equal(tombstone.remote, null);
  await sync({ ...tombstone, keep: 'remote' });
  assert.equal(inBrowser(), undefined);
  assert.equal((await read()).revision, 7);

  const full = { ...phone, items: Array.from({ length: 200 }, (_, i) => ({
    id: 'item' + i, videoId: 'saved000001', startSec: i, endSec: i + 1,
    clipId: 'clip' + i, note: '文'.repeat(500),
  })) };
  await upload(7, full);
  assert.equal((await sync()).count, 1);
  assert.deepEqual(inBrowser(), full);
  console.log('PASS: offline browser and Library collection order, owner, restart, lost receipt, stale prompts, conflict, concurrent delete, tombstone and 200-clip round trip.');
} finally {
  database.close();
}
