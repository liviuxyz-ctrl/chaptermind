// Local Chrome rehearsal only. Never invoke Runtime's environment-driven CLI.
import assert from 'node:assert/strict';
import childProcess, { execFileSync, fork } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { get } from 'node:http';
import { release, tmpdir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { pathToFileURL } from 'node:url';
import { exportChannel } from './export-channel.mjs';

const pin = '620bf2ee6d81ec691265fb3a9c5e60210997c723';
const channelId = 'UC' + 'a'.repeat(22);
const first = Date.parse('2026-12-10T00:00:00.000Z');
const intervalMs = 30 * 60_000;

class RehearsalCancelled extends Error {}

function pinnedRuntime(directory) {
  const cwd = realpathSync(directory);
  const git = (...args) => execFileSync('git', args, {
    cwd, env: { GIT_NO_LAZY_FETCH: '1', GIT_CONFIG_NOSYSTEM: '1', GIT_NO_REPLACE_OBJECTS: '1' }, stdio: ['ignore', 'pipe', 'ignore'],
  });
  assert.equal(git('rev-parse', 'HEAD').toString().trim(), pin);
  for (const file of ['package.json', 'package-lock.json', 'src/runtime.mjs', 'src/schedule.mjs',
    'src/youtube.mjs', 'src/youtube-feed.mjs', 'scripts/discovery/collector.mjs', 'scripts/discovery/fixture.mjs']) {
    const path = join(cwd, file);
    assert.equal(realpathSync(path), path);
    assert(readFileSync(path).equals(git('cat-file', 'blob', pin + ':' + file)));
  }
  return cwd;
}

function atom(count) {
  const entry = (n, title) => `<entry><yt:videoId>cmPilot000${n}</yt:videoId>
    <yt:channelId>${channelId}</yt:channelId><published>2026-12-09T23:59:00Z</published><title>${title}</title></entry>`;
  return new Response(`<feed xmlns="http://www.w3.org/2005/Atom" xmlns:yt="http://www.youtube.com/xml/schemas/2015">
    <yt:channelId>${channelId}</yt:channelId>
    ${count === 2 ? entry(2, 'Offline sample · Add a lighthouse') : ''}
    ${entry(1, 'Offline sample · Fold a paper harbor')}</feed>`, { headers: { 'Content-Type': 'application/atom+xml' } });
}

// Only the ephemeral fixture listener can answer. No ambient proxy, redirects or credentials.
function reader(port) {
  return async (path, runId, signal) => {
    assert(path === 'status' || /^events\?[a-z0-9=&]+$/.test(path));
    const res = await new Promise((ok, fail) => get({
      hostname: '127.0.0.1', port, agent: false, path: '/v1/youtube/' + path,
      headers: runId ? { 'X-CM-Run': runId } : {}, signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    }, ok).on('error', fail));
    assert.equal(res.statusCode, 200);
    const chunks = [];
    let size = 0;
    for await (const chunk of res) {
      size += chunk.length;
      assert(size < 65536);
      chunks.push(chunk);
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  };
}

async function rehearse({ runtime, work, output, verify, windowsPath }) {
  // Only this disposable child sees the stub. Runtime normally tries two
  // optional nvidia-smi binaries. This fixture needs no hardware inventory.
  assert(!Object.keys(process.env).length);
  assert.equal(pinnedRuntime(runtime), runtime);
  childProcess.execFileSync = () => { throw Error('Hardware probes disabled'); };
  syncBuiltinESMExports();
  globalThis.fetch = async () => { throw Error('External requests disabled'); };
  const { startRuntime } = await import(pathToFileURL(join(runtime, 'src/runtime.mjs')));
  const { verifySnapshot, importChannel, loadChannel, saveDecision } = await import(pathToFileURL(join(work, 'channel.mjs')));
  const target = join(output, 'feed.json');
  const stop = new AbortController();
  const cancel = () => stop.abort();
  process.on('SIGINT', cancel);
  process.on('SIGTERM', cancel);
  let now = first, calls = 0;
  const youtube = { mode: 'fixture', channelId, pollLimit: 2, intervalMs, clock: () => now,
    fetch: async () => {
      assert.equal(++calls, now === first ? 1 : 2);
      return atom(calls);
    } };
  const app = await startRuntime({ port: 0, dataDir: join(work, 'database'), youtube });
  try {
    assert.equal(app.url, 'http://127.0.0.1:' + app.port);
    await app.pollYoutube(); // Join the initial wake. The fixture clock has not advanced.
    let baseline, inode;
    async function inspect(count) {
      const stat = lstatSync(target);
      assert(stat.isFile() && stat.nlink === 1 && (stat.mode & 0o777) === 0o600 && stat.size <= 65536);
      const bytes = readFileSync(target);
      const snapshot = await verifySnapshot(JSON.parse(bytes.toString('utf8')));
      assert.equal(snapshot.channelId, channelId);
      assert.equal(snapshot.events.length, count);
      assert.equal(snapshot.observedAt, new Date(now).toISOString());
      const receipt = { synthetic: true, listings: count, sourceObservedAt: snapshot.observedAt,
        fileWrittenAt: stat.mtime.toISOString(), sha256: createHash('sha256').update(bytes).digest('hex') };
      writeFileSync(join(output, count === 1 ? 'first.txt' : 'second.txt'),
        JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
      console.log('Verified %d · simulated observation %s · file written %s', count, receipt.sourceObservedAt, receipt.fileWrittenAt);
      console.log('SHA-256 %s', receipt.sha256);
      return { snapshot, inode: stat.ino };
    }
    const result = await exportChannel(target, { mode: 'fixture', follow: true, read: reader(app.port),
      signal: stop.signal, timeoutMs: 15 * 60_000, async sleep(ms, signal) {
        assert.equal(ms, 15000);
        assert.equal(calls, 1);
        if (!baseline) {
          ({ snapshot: baseline, inode } = await inspect(1));
          return; // Exercise one unchanged sweep before offering the second poll.
        }
        assert.equal(lstatSync(target).ino, inode);
        if (!verify) {
          console.log('In a disposable profile, open Library → Discovery. Choose Follow file if available, or Import snapshot for manual updates. Select this file.');
          console.log(target);
          if (windowsPath) console.log('Windows Chrome · Paste this path into the file picker\n%s', windowsPath);
          else if (windowsPath === null) console.log('Windows path unavailable. Use Linux Chrome or stop and run --verify.');
          console.log('Mark the paper harbor Useful. Keep Discovery open. Type next within 15 minutes or Ctrl+C to stop.');
          const input = createInterface({ input: process.stdin, terminal: false });
          try {
            const answer = await Promise.race([
              input.question('', { signal }), once(input, 'close').then(() => ''),
            ]);
            if (answer.trim() !== 'next') stop.abort();
            signal.throwIfAborted();
          } catch (error) {
            if (signal.aborted) {
              throw new RehearsalCancelled('Stopped before the second update. The first file is still available. To advance, type lowercase next within 15 minutes.');
            }
            throw error;
          } finally { input.close(); }
        }
        signal.throwIfAborted();
        now += 3 * intervalMs;
        await app.pollYoutube();
      } });
    assert.deepEqual(result, { writes: 2, events: 2, outcome: 'ok' });
    assert.equal(calls, 2);
    const final = await inspect(2);
    assert.notEqual(final.inode, inode);
    assert.deepEqual(final.snapshot.events[0], baseline.events[0]);
    assert.equal(final.snapshot.events[0].publishedAt, final.snapshot.events[1].publishedAt);
    assert.equal(final.snapshot.missedSlots, 2);
    assert.equal(final.snapshot.lastMissedAfterSeq, 1);

    // Check the actual extension importer against isolated in-memory storage.
    const local = { 'cm.discovery.source.v1': structuredClone(baseline) };
    globalThis.chrome = { storage: { local: {
      setAccessLevel: async options => assert.deepEqual(options, { accessLevel: 'TRUSTED_CONTEXTS' }),
      get: async key => ({ [key]: structuredClone(local[key]) }),
      set: async values => Object.assign(local, structuredClone(values)),
    } } };
    const event = baseline.events[0];
    await saveDecision('dev', event.itemId, event.revision, 'useful', event.seq);
    const file = value => new File([JSON.stringify(value)], 'feed.json');
    assert(await importChannel(file(final.snapshot)));
    assert.equal(await importChannel(file(final.snapshot)), false);
    await assert.rejects(importChannel(file(baseline)));
    const state = await loadChannel('dev');
    assert.equal(state.items.length, 2);
    assert.equal(state.missedSlots, 2);
    assert(state.items.find(item => item.itemId === event.itemId).useful);
    console.log('PASS · Two fixture polls, two verified writes, two missed checks. In-memory review survived replay and refused rollback.');
  } finally {
    await app.close();
    console.log('Fixture Runtime stopped. No further updates are scheduled.');
  }
}

function trustedHome() {
  // Use the account record even when a launcher overrides HOME.
  const home = userInfo().homedir;
  const dir = lstatSync(home);
  assert(home.startsWith('/') && home !== '/' && !/[\\:*?"<>|\x00-\x1f\x7f]/.test(home) &&
    realpathSync(home) === home && dir.isDirectory() && dir.uid === process.getuid() &&
    !(dir.mode & 0o022), 'WSL needs a trusted home directory. Use --verify instead.');
  return home;
}

function windowsPickerPath(target) {
  // No shell, inherited distro name, Windows process or arbitrary network share.
  try {
    const unc = execFileSync('/usr/bin/wslpath', ['-w', target], {
      encoding: 'utf8', env: {}, timeout: 2000, maxBuffer: 4096, stdio: ['ignore', 'pipe', 'ignore'],
    }).replace(/\r?\n$/, '');
    const suffix = target.replaceAll('/', '\\');
    if (unc.endsWith(suffix) && /^\\\\(?:wsl\.localhost|wsl\$)\\[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/i.test(
      unc.slice(0, -suffix.length))) return unc;
  } catch { /* A Linux-only rehearsal still works without WSL path conversion. */ }
  return null;
}

async function main() {
  const [directory, flag, extra] = process.argv.slice(2);
  if (!directory || directory.startsWith('-') || (flag !== undefined && flag !== '--verify') || extra !== undefined) {
    throw Error('Usage: node scripts/discovery/rehearse-channel.mjs RUNTIME_CHECKOUT [--verify]');
  }
  let runtime;
  try { runtime = pinnedRuntime(directory); }
  catch { throw Error('Use a clean local Runtime checkout at ' + pin); }
  const verify = flag === '--verify';
  console.log('Offline Chrome rehearsal · Runtime %s · synthetic listings only', pin.slice(0, 12));
  const temp = realpathSync(tmpdir());
  const parent = lstatSync(temp);
  assert(parent.isDirectory() && [0, process.getuid()].includes(parent.uid) &&
    ((parent.mode & 0o1000) || !(parent.mode & 0o022)), 'Use a trusted private temporary directory.');
  const wsl = !verify && /microsoft|wsl/i.test(release());
  const handoffRoot = wsl ? trustedHome() : temp;
  const work = mkdtempSync(join(temp, 'cm-rehearsal-'));
  // Keep the advertised handoff path separate from disposable Runtime data.
  let output;
  try {
    output = verify ? work : mkdtempSync(join(handoffRoot, 'cm-handoff-'));
    const windowsPath = wsl ? windowsPickerPath(join(output, 'feed.json')) : undefined;
    // Avoid passing the caller's environment even to the local bundler.
    for (const name of Object.keys(process.env)) delete process.env[name];
    const { buildSync } = await import('esbuild');
    buildSync({ entryPoints: [resolve(import.meta.dirname, '../../src/shared/channel.ts')], bundle: true,
      platform: 'node', format: 'esm', outfile: join(work, 'channel.mjs') });
    const child = fork(import.meta.filename, [], { env: {}, execArgv: [] });
    const cancel = () => child.kill('SIGTERM');
    process.on('SIGINT', cancel);
    process.on('SIGTERM', cancel);
    child.send({ runtime, work, output, verify, windowsPath });
    const [code] = await once(child, 'exit');
    if (code !== 0) process.exitCode = 1;
  } finally {
    rmSync(work, { recursive: true, force: true });
    if (!verify && output && !readdirSync(output).length) rmdirSync(output);
    else if (!verify && output) {
      if (!process.exitCode) console.log('In Discovery, choose Check now if following the file. For manual updates, choose Import snapshot again and select the updated file at the same path. Look for two listings and two missed checks.');
      console.log('If following the file, choose Disconnect in Discovery before removing this temporary folder.');
      console.log(output);
    }
  }
}

if (import.meta.main) {
  process.umask(0o077);
  try {
    if (process.send) {
      const [options] = await once(process, 'message');
      process.disconnect();
      await rehearse(options);
    } else await main();
  } catch (error) {
    console.error(process.send && !(error instanceof RehearsalCancelled)
      ? 'Rehearsal stopped. Check the local Runtime dependencies, temporary directory and file.' : error.message);
    process.exitCode = 1;
  }
}
