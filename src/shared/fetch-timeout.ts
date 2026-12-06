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

/**
 * fetch() plus body read under ONE deadline: `fetchWithTimeout` stops its timer once headers
 * arrive, so a server that sends headers and then stalls the body would hang the caller. Here the
 * timer covers both, and the body read is also raced against the deadline in case the response
 * stream ignores the abort signal.
 */
export async function fetchTextWithTimeout(
  input: string,
  init: RequestInit = {},
  timeoutMs: number = FETCH_TIMEOUTS.medium,
  fetchFn: typeof fetch = fetch,
  label = 'Request'
): Promise<{ response: Response; text: string }> {
  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      reject(new FetchTimeoutError(label, timeoutMs));
    }, timeoutMs);
  });
  deadline.catch(() => {});
  const external = init.signal;
  const onExternalAbort = () => controller.abort();
  if (external) {
    if (external.aborted) controller.abort();
    else external.addEventListener('abort', onExternalAbort, { once: true });
  }
  try {
    const response = await Promise.race([fetchFn(input, { ...init, signal: controller.signal }), deadline]);
    const text = await Promise.race([response.text(), deadline]);
    return { response, text };
  } catch (err) {
    if (timedOut) throw new FetchTimeoutError(label, timeoutMs);
    throw err;
  } finally {
    clearTimeout(timer);
    external?.removeEventListener('abort', onExternalAbort);
  }
}

/** Like fetchTextWithTimeout, then JSON.parse the body (throws on invalid JSON). */
export async function fetchJsonWithTimeout<T = unknown>(
  input: string,
  init: RequestInit = {},
  timeoutMs: number = FETCH_TIMEOUTS.medium,
  fetchFn: typeof fetch = fetch,
  label = 'Request'
): Promise<{ response: Response; data: T }> {
  const { response, text } = await fetchTextWithTimeout(input, init, timeoutMs, fetchFn, label);
  return { response, data: JSON.parse(text) as T };
}
