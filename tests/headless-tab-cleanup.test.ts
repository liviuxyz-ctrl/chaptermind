/**
 * Silent capture tabs (`&cm_headless=1`) left behind by an earlier service worker. The pending
 * capture (its tab id and 45 s timeout) lives only in worker memory, so a worker that stops
 * mid-capture (extension reload, worker killed) leaves a full YouTube tab that nothing closes, and
 * the re-queued job opens another one on the next start. The next worker must close them.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface FakeTab {
  id: number;
  url?: string;
  pendingUrl?: string;
}

function fakeChrome(initial: FakeTab[]) {
  const tabs = new Map<number, FakeTab>(initial.map((t) => [t.id, t]));
  let nextId = 500;
  const removed: number[] = [];
  const chromeFake = {
    tabs: {
      async query(_q: unknown) {
        return [...tabs.values()].filter((t) => (t.url ?? t.pendingUrl ?? '').startsWith('https://www.youtube.com/'));
      },
      async create(info: { url: string }) {
        const tab = { id: nextId++, url: info.url };
        tabs.set(tab.id, tab);
        return tab;
      },
      async update() {
        return {};
      },
      async remove(id: number) {
        removed.push(id);
        tabs.delete(id);
      },
    },
  };
  return { chromeFake, tabs, removed };
}

async function loadCapture() {
  vi.resetModules(); // a fresh import = a fresh service-worker lifetime (empty in-memory state)
  return import('../src/background/services/capture');
}

describe('closeOrphanedHeadlessTabs', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('recognises only youtube.com capture URLs', async () => {
    const { isHeadlessCaptureUrl } = await loadCapture();
    expect(isHeadlessCaptureUrl('https://www.youtube.com/watch?v=abcdefghijk&cm_headless=1')).toBe(true);
    expect(isHeadlessCaptureUrl('https://www.youtube.com/watch?v=abcdefghijk')).toBe(false);
    expect(isHeadlessCaptureUrl('https://www.youtube.com/watch?v=abcdefghijk&cm_headless=0')).toBe(false);
    expect(isHeadlessCaptureUrl('https://evil.example/watch?cm_headless=1')).toBe(false);
    expect(isHeadlessCaptureUrl(undefined)).toBe(false);
    expect(isHeadlessCaptureUrl('not a url')).toBe(false);
  });

  it('closes capture tabs left by an earlier worker and leaves the viewer\'s own tabs alone', async () => {
    const { chromeFake, removed } = fakeChrome([
      { id: 1, url: 'https://www.youtube.com/watch?v=userVideo01' },
      { id: 2, url: 'https://www.youtube.com/watch?v=leftover001&cm_headless=1' },
      { id: 3, pendingUrl: 'https://www.youtube.com/watch?v=leftover002&cm_headless=1' },
      { id: 4, url: 'https://www.youtube.com/' },
    ]);
    vi.stubGlobal('chrome', chromeFake);
    const { closeOrphanedHeadlessTabs } = await loadCapture();
    expect(await closeOrphanedHeadlessTabs()).toBe(2);
    expect(removed.sort()).toEqual([2, 3]);
  });

  it('a worker restart during a capture: the next worker closes the tab the dead one opened', async () => {
    vi.useFakeTimers();
    const { chromeFake, tabs, removed } = fakeChrome([]);
    vi.stubGlobal('chrome', chromeFake);

    // Worker 1 opens a capture tab and is then stopped before the page reports back.
    const worker1 = await loadCapture();
    void worker1.captureViaHeadlessTab('videoAAAAAA').catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    expect([...tabs.keys()]).toEqual([500]);

    // Worker 2: fresh module state. Its own live capture tab must survive the cleanup.
    const worker2 = await loadCapture();
    void worker2.captureViaHeadlessTab('videoBBBBBB').catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    expect([...tabs.keys()]).toEqual([500, 501]);

    expect(await worker2.closeOrphanedHeadlessTabs()).toBe(1);
    expect(removed).toEqual([500]);
    expect([...tabs.keys()]).toEqual([501]);
  });

  it('a query failure closes nothing and does not throw', async () => {
    vi.stubGlobal('chrome', {
      tabs: {
        query: async () => {
          throw new Error('no tabs API');
        },
        remove: async () => {},
      },
    });
    const { closeOrphanedHeadlessTabs } = await loadCapture();
    await expect(closeOrphanedHeadlessTabs()).resolves.toBe(0);
  });
});

describe('worker start order', () => {
  let src = '';
  beforeEach(async () => {
    const fs = (await import('node:fs' as string)) as { readFileSync(p: URL, enc: string): string };
    src = fs.readFileSync(new URL('../src/background/index.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  });

  it('closes leftover capture tabs before the re-queued jobs run', () => {
    expect(src).toContain('const orphanedCaptureTabsClosed = closeOrphanedHeadlessTabs()');
    expect(src).toMatch(/orphanedCaptureTabsClosed\s*\n?\s*\.then\(\(\) => recoverStaleQueueJobs\(\)\)/);
    // No direct start-up path around the cleanup.
    expect(src).not.toMatch(/^void recoverStaleQueueJobs\(\)/m);
  });
});
