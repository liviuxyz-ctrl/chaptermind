/** Thrown when an outbound request is aborted because it exceeded its timeout. */
export class FetchTimeoutError extends Error {
  readonly timeoutMs: number;

  constructor(label: string, timeoutMs: number) {
    super(`${label} timed out after ${Math.round(timeoutMs / 1000)}s.`);
    this.name = 'FetchTimeoutError';
    this.timeoutMs = timeoutMs;
  }
}

/** Default timeouts (ms) for service-worker fetches, so a hung request never holds a queue slot. */
export const FETCH_TIMEOUTS = {
  short: 8_000,
  medium: 20_000,
  long: 30_000,
} as const;

/**
 * fetch() with an AbortController deadline. A caller-supplied `init.signal` is still honoured
 * (aborting it aborts the request); only our own deadline is reported as FetchTimeoutError.
 */
export async function fetchWithTimeout(
  input: string,
  init: RequestInit = {},
  timeoutMs: number = FETCH_TIMEOUTS.medium,
  fetchFn: typeof fetch = fetch,
  label = 'Request'
): Promise<Response> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const external = init.signal;
  const onExternalAbort = () => controller.abort();
  if (external) {
    if (external.aborted) controller.abort();
    else external.addEventListener('abort', onExternalAbort, { once: true });
  }
  try {
    return await fetchFn(input, { ...init, signal: controller.signal });
  } catch (err) {
    if (timedOut) throw new FetchTimeoutError(label, timeoutMs);
    throw err;
  } finally {
    clearTimeout(timer);
    external?.removeEventListener('abort', onExternalAbort);
  }
}
