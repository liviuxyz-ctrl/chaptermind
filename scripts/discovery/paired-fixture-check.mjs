/** Manual CM-178 test only. Run from the app root with the local CM-177 checkout as argument.
 * Only a throwaway test extension in a new disposable profile can reach this ephemeral fixture.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';
import { buildSync } from 'esbuild';

assert(process.argv[2], 'Pass the local CM-177 directory');
const runtime = file => import(pathToFileURL(resolve(process.argv[2], 'src', file)).href);
const { startRuntime } = await runtime('runtime.mjs');
const { youtubeSchedule } = await runtime('youtube.mjs');
const root = mkdtempSync(join(tmpdir(), 'paired-check-'));
const ext = join(root, 'test-extension');
const dataDir = join(root, 'runtime');
const channelId = 'UC' + 'a'.repeat(22);
const youtube = {
  channelId, mode: 'fixture', pollLimit: 1, intervalMs: 1800000,
  fetch: async () => new Response(`<feed xmlns="http://www.w3.org/2005/Atom" xmlns:yt="http://www.youtube.com/xml/schemas/2015">
    <yt:channelId>${channelId}</yt:channelId><entry><yt:channelId>${channelId}</yt:channelId>
    <yt:videoId>cmPilot0001</yt:videoId><title>Paper harbor</title>
    <published>2026-12-11T05:30:00Z</published></entry></feed>`, { headers: { 'Content-Type': 'application/atom+xml' } }),
};
let context, app;
async function open(profile) {
  context = await chromium.launchPersistentContext(join(root, profile), {
    executablePath: chromium.executablePath(), headless: false, args: [
      '--headless=new', '--disable-background-networking', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
      '--disable-extensions-except=' + ext, '--load-extension=' + ext,
    ],
  });
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  return tab(worker.url().replace('worker.js', 'test.html'));
}

async function tab(url) {
  const page = await context.newPage();
  await page.goto(url);
  await page.evaluate(async () => {
    const db = await new Promise((ok, fail) => {
      const open = indexedDB.open('fixture');
      open.onupgradeneeded = () => open.result.createObjectStore('grants');
      open.onsuccess = () => ok(open.result);
      open.onerror = () => fail(open.error);
    });
    function operation(fn) {
      return new Promise((ok, fail) => {
        const tx = db.transaction('grants', 'readwrite');
        const req = fn(tx.objectStore('grants'));
        tx.oncomplete = () => ok(req.result);
        tx.onabort = () => fail(tx.error);
      });
    }
    window.store = {
      read: id => operation(s => s.get(id)),
      remove: id => operation(s => s.delete(id)),
      grant: value => operation(s => s.add(value, value.id)),
    };
    window.post = async (url, init) => {
      if (url !== window.endpoint) throw new Error('Unexpected endpoint');
      const response = await fetch(url, init);
      if (!response.ok) throw new Error('Fixture HTTP ' + response.status);
      return response;
    };
  });
  return page;
}

try {
  mkdirSync(ext);
  mkdirSync(dataDir);
  writeFileSync(join(ext, 'manifest.json'), JSON.stringify({
    manifest_version: 3, name: 'Disposable fixture', version: '1', permissions: ['storage'],
    host_permissions: ['http://127.0.0.1/*'], background: { service_worker: 'worker.js' },
  }));
  writeFileSync(join(ext, 'worker.js'), 'chrome.runtime.onInstalled.addListener(() => {});');
  writeFileSync(join(ext, 'test.html'), '<script src="test.js"></script>');
  writeFileSync(join(ext, 'discovery-snapshot.json'), 'null');
  buildSync({ stdin: { contents: `
    export { pairedFixture } from './src/shared/paired-fixture';
    export { loadChannel, saveDecision } from './src/shared/channel';
  `, resolveDir: process.cwd() }, outfile: join(ext, 'test.js'), globalName: 'demo', bundle: true });
  const source = youtubeSchedule(dataDir, youtube);
  let runId;
  try {
    await source.wake();
    runId = source.status().runId;
    assert.equal(source.status().lastSeq, 1);
  } finally { await source.close(); }

  const page = await open('first');
  const { origin, clientPublicKey } = await page.evaluate(async () => {
    window.keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    return { origin: location.origin, clientPublicKey: Array.from(new Uint8Array(await crypto.subtle.exportKey('spki', keys.publicKey))) };
  });
  const id = crypto.randomUUID().replaceAll('-', '');
  const server = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  app = await startRuntime({ port: 0, dataDir, youtube, pairedFixture: {
    origin, id, runId, channelId, serverPrivateKey: server.privateKey,
    clientPublicKey: Buffer.from(clientPublicKey).toString('base64url'),
  } });
  assert.equal(app.url, 'http://127.0.0.1:' + app.port);
  const endpoint = app.url + '/v1/paired/snapshot';
  const grant = { id, origin, runId, channelId, port: app.port, granted: true,
    serverPublicKey: Buffer.from(await crypto.subtle.exportKey('spki', server.publicKey)).toString('base64url') };
  assert.equal(await page.evaluate(async ({ grant, endpoint }) => {
    window.endpoint = endpoint;
    await store.grant({ ...grant, signingKey: keys.privateKey });
    const changed = await demo.pairedFixture(grant.id, store, post).wake();
    const [item] = (await demo.loadChannel('dev')).items;
    await demo.saveDecision('dev', item.itemId, item.revision, 'known', item.seq);
    return changed;
  }, { grant, endpoint }), true);
  await context.close();
  const next = await open('first');
  const peer = await tab(next.url());
  assert.deepEqual(await next.evaluate(async ({ id, endpoint }) => {
    window.endpoint = endpoint;
    const key = (await store.read(id)).signingKey;
    const changed = await demo.pairedFixture(id, store, post).wake();
    return [key.extractable, changed, (await demo.loadChannel('dev')).items[0].known];
  }, { id, endpoint }), [false, false, true]);

  // Pause a genuine signed reply, then revoke from a different extension tab.
  await next.evaluate(async id => {
    let ready;
    const started = new Promise(resolve => { ready = resolve; });
    const pause = new Promise(resolve => { window.release = resolve; });
    const client = demo.pairedFixture(id, store, async (...args) => {
      const response = await post(...args);
      ready();
      await pause;
      return response;
    });
    window.result = client.wake().then(() => false, () => true);
    await Promise.race([started, result.then(() => { throw new Error('No signed response'); })]);
  }, id);
  assert.deepEqual(await peer.evaluate(async id => {
    let calls = 0;
    const client = demo.pairedFixture(id, store, async () => { calls++; throw new Error('Unexpected request'); });
    const skipped = await client.wake();
    await client.disconnect();
    return [skipped, await store.read(id) === undefined, calls];
  }, id), [false, true, 0]);
  assert.deepEqual(await next.evaluate(async id => {
    release();
    const refused = await result;
    const denied = await demo.pairedFixture(id, store, post).wake().then(() => false, () => true);
    return [refused, denied, (await demo.loadChannel('dev')).items[0].known];
  }, id), [true, true, true]);
  await context.close();
  const other = await open('second');
  assert.deepEqual(await other.evaluate(async ({ grant, endpoint }) => {
    window.endpoint = endpoint;
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    await store.grant({ ...grant, signingKey: pair.privateKey });
    const reason = await demo.pairedFixture(grant.id, store, post).wake().then(() => '', e => e.message);
    return [reason, await demo.loadChannel('dev')];
  }, { grant, endpoint }), ['Fixture HTTP 403', null]);
  console.log('PASS paired fixture, non-extractable IndexedDB key, cold restart, Known, cross-tab wake, late disconnect and foreign key refusal');
} finally {
  await context?.close();
  await app?.close();
  rmSync(root, { recursive: true, force: true });
}
