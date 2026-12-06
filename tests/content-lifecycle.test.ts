/**
 * Orphaned content script after an extension reload. Chrome keeps the old isolated-world script
 * running in open YouTube tabs while every chrome.runtime call throws "Extension context
 * invalidated". The script must notice, run its teardown once and stop calling into the dead
 * context (no retries).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createContentLifecycle, extensionContextAlive, isContextInvalidatedError } from '../src/content/lifecycle';

describe('content lifecycle', () => {
  it('detects an invalidated context from chrome.runtime.id or the thrown error', () => {
    expect(extensionContextAlive({ id: 'abc' })).toBe(true);
    expect(extensionContextAlive({})).toBe(false);
    expect(extensionContextAlive(null)).toBe(false);
    expect(isContextInvalidatedError(new Error('Extension context invalidated.'))).toBe(true);
    expect(isContextInvalidatedError(new Error('Could not establish connection'))).toBe(false);
  });

  it('runs every disposer exactly once, even when one throws, and later checks stay stopped', () => {
    let alive = true;
    const lc = createContentLifecycle(() => alive);
    const calls: string[] = [];
    lc.onStop(() => calls.push('a'));
    lc.onStop(() => {
      throw new Error('boom');
    });
    lc.onStop(() => calls.push('c'));
    expect(lc.check()).toBe(true);
    alive = false;
    expect(lc.check()).toBe(false);
    expect(lc.check()).toBe(false);
    lc.stop();
    expect(calls).toEqual(['a', 'c']);
    expect(lc.stopped).toBe(true);
    // Registered after the stop: runs at once.
    lc.onStop(() => calls.push('late'));
    expect(calls).toEqual(['a', 'c', 'late']);
  });

  it('a 1.5 s poll guarded by check() stops itself after the context goes away', () => {
    vi.useFakeTimers();
    let alive = true;
    const lc = createContentLifecycle(() => alive);
    let work = 0;
    const poll = setInterval(() => {
      if (!lc.check()) return;
      work += 1;
    }, 1500);
    lc.onStop(() => clearInterval(poll));
    vi.advanceTimersByTime(15_000);
    expect(work).toBe(10);
    alive = false;
    vi.advanceTimersByTime(60_000);
    expect(work).toBe(10);
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  });
});

describe('sendRuntimeMessage in an orphaned content script', () => {
  let sendCalls = 0;
  let runtime: { id?: string; lastError?: { message: string }; sendMessage: (m: unknown, cb: (r: unknown) => void) => void };

  beforeEach(() => {
    vi.resetModules();
    sendCalls = 0;
    runtime = {
      id: 'ext-id',
      sendMessage: (_m, cb) => {
        sendCalls += 1;
        if (!runtime.id) throw new Error('Extension context invalidated.');
        cb({ ok: true });
      },
    };
    vi.stubGlobal('chrome', { runtime });
    vi.doMock('../src/content/state', () => ({ IS_HEADLESS_TAB: false, currentVideoId: null, state: { meta: null } }));
  });
  afterEach(() => {
    vi.doUnmock('../src/content/state');
    vi.unstubAllGlobals();
  });

  it('stops the script on the first call after the reload and never calls into the dead runtime again', async () => {
    const { sendRuntimeMessage } = await import('../src/content/runtime');
    const { contentLifecycle } = await import('../src/content/lifecycle');
    let disposed = 0;
    contentLifecycle.onStop(() => (disposed += 1));

    await expect(sendRuntimeMessage({ type: 'SETTINGS_GET' })).resolves.toEqual({ ok: true });
    expect(sendCalls).toBe(1);

    // Extension reloaded: Chrome clears chrome.runtime.id in the old script.
    delete runtime.id;
    for (let i = 0; i < 100; i++) {
      await expect(sendRuntimeMessage({ type: 'VIDEO_STATE_CHANGED', state: {} as never })).rejects.toThrow(
        /context invalidated/i
      );
    }
    expect(sendCalls).toBe(1);
    expect(disposed).toBe(1);
  });

  it('a thrown "context invalidated" also stops the script (runtime.id still set)', async () => {
    runtime.sendMessage = () => {
      sendCalls += 1;
      throw new Error('Extension context invalidated.');
    };
    const { sendRuntimeMessage } = await import('../src/content/runtime');
    const { contentLifecycle } = await import('../src/content/lifecycle');
    await expect(sendRuntimeMessage({ type: 'SETTINGS_GET' })).rejects.toThrow();
    expect(contentLifecycle.stopped).toBe(true);
    await expect(sendRuntimeMessage({ type: 'SETTINGS_GET' })).rejects.toThrow();
    expect(sendCalls).toBe(1);
  });
});

describe('youtube-content teardown wiring', () => {
  let src = '';
  beforeEach(async () => {
    const fs = (await import('node:fs' as string)) as { readFileSync(p: URL, enc: string): string };
    src = fs.readFileSync(new URL('../src/content/youtube-content.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  });

  it('every long-lived observer, timer and listener is undone on stop', () => {
    const stop = src.slice(src.indexOf('contentLifecycle.onStop('));
    for (const needle of [
      'window.clearInterval(navigationPoll)',
      'observer.disconnect()',
      'themeObserver.disconnect()',
      'stopSilenceBoostLoop()',
      'videoUnbinders.splice(0)',
      'tickHub?.closeAll()',
      "removeEventListener('yt-navigate-finish', onYouTubeNavigation)",
      "removeEventListener('yt-page-data-updated', onYouTubeNavigation)",
      "removeEventListener('keydown', handleShortcutKeydown)",
      "removeEventListener('pointerdown', onOutsidePointerDown, true)",
      'chrome.runtime.onMessage.removeListener(handleRuntimeMessage)',
    ]) {
      expect(stop, needle).toContain(needle);
    }
    // Video listeners go through bindVideo so they can be removed.
    expect(src).not.toMatch(/video\.addEventListener\('(timeupdate|seeked|ratechange|play)'/);
    expect(src).toContain('if (!contentLifecycle.check()) return;');
  });
});
