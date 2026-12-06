/**
 * Lifetime of the isolated-world content script. Reloading, updating or removing the extension
 * leaves this script running in tabs that were already open (Chrome does not unload it), but every
 * chrome.runtime call now throws "Extension context invalidated". Without a stop, the orphan kept
 * its document-wide MutationObserver, the 1.5 s navigation poll, the video listeners, the 80 ms
 * Silence Boost loop and the playback automation running until the tab was reloaded.
 *
 * `contentLifecycle.check()` notices the invalid context (chrome.runtime.id is gone) and runs every
 * registered disposer exactly once; nothing retries afterwards. No DOM access here, so it can be
 * unit-tested with fakes.
 */

export function isContextInvalidatedError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err ?? '');
  return /extension context invalidated/i.test(message);
}

/** False once the extension that injected this script was reloaded, updated or removed. */
export function extensionContextAlive(runtime?: { id?: string } | null): boolean {
  try {
    const rt = runtime === undefined ? (globalThis as { chrome?: { runtime?: { id?: string } } }).chrome?.runtime : runtime;
    return Boolean(rt?.id);
  } catch {
    return false;
  }
}

export interface ContentLifecycle {
  readonly stopped: boolean;
  /** Registers a disposer; runs at once when already stopped. */
  onStop(dispose: () => void): void;
  /** True while the context is valid; stops (once) when it is not. */
  check(): boolean;
  /** Runs every disposer once (each in its own try, in registration order). */
  stop(): void;
}

export function createContentLifecycle(isAlive: () => boolean): ContentLifecycle {
  let stopped = false;
  const disposers: Array<() => void> = [];
  const run = (fn: () => void) => {
    try {
      fn();
    } catch {
      /* one failing disposer must not keep the others running */
    }
  };
  const lifecycle: ContentLifecycle = {
    get stopped() {
      return stopped;
    },
    onStop(dispose) {
      if (stopped) run(dispose);
      else disposers.push(dispose);
    },
    check() {
      if (stopped) return false;
      if (isAlive()) return true;
      lifecycle.stop();
      return false;
    },
    stop() {
      if (stopped) return;
      stopped = true;
      for (const dispose of disposers.splice(0)) run(dispose);
    },
  };
  return lifecycle;
}

export const contentLifecycle = createContentLifecycle(() => extensionContextAlive());
