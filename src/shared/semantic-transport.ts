import {
  SEMANTIC_ENDPOINT, SEMANTIC_MAX_RESPONSE_BYTES, SEMANTIC_MODEL, SEMANTIC_DIMENSIONS,
  type SemanticResult, type SemanticRun,
} from './semantic-search';

export const MAX_REVIEWED_PASSAGES = 31; // Leave the last input in one batch for the question.
const MAX_MS = 90_000;
const INVALID = 'OpenAI returned an incomplete or invalid search result.';
const STOPPED = 'Search stopped. Review your selection again.';
const LARGE = 'The OpenAI reply exceeded the 1 MiB search limit. Select fewer passages.';

/** Only renderer-owned messages may be displayed. Never include request content or server diagnostics. */
export class MeaningError extends Error {}

// Reject duplicate fields and excessive nesting before accepting provenance, usage or vector indexes.
// The provider's numeric wire format has only short, plain JSON keys and model names.
function parseReply(text: string): unknown {
  const scopes: (Set<string> | null)[] = [];
  let elements = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '{' || c === '[') {
      if (scopes.length === 8) throw new MeaningError(INVALID);
      scopes.push(c === '{' ? new Set() : null);
    } else if (c === '}' || c === ']') scopes.pop();
    else if (c === ',' && ++elements > 20_000) throw new MeaningError(INVALID);
    else if (c === '"') {
      const start = ++i;
      while (i < text.length && text[i] !== '"') {
        if (text[i] === '\\' || i - start >= 256) throw new MeaningError(INVALID);
        i++;
      }
      const names = scopes.at(-1);
      let end = i + 1;
      while (end < text.length && ' \t\r\n'.includes(text[end]!)) end++;
      if (names && text[end] === ':') {
        const key = text.slice(start, i);
        if (names.size >= 32 || names.has(key)) throw new MeaningError(INVALID);
        names.add(key);
      }
    }
  }
  return JSON.parse(text);
}

async function readReply(response: Response, signal: AbortSignal, check: () => void): Promise<unknown> {
  const type = response.headers.get('content-type')?.trim() ?? '';
  const size = response.headers.get('content-length');
  if (!/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(type) ||
      !response.body || (size != null && !/^[1-9]\d*$/.test(size))) throw new MeaningError(INVALID);
  if (size != null && Number(size) > SEMANTIC_MAX_RESPONSE_BYTES) throw new MeaningError(LARGE);
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0, text = '';
  try {
    for (;;) {
      check();
      const chunk = await reader.read();
      check();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > SEMANTIC_MAX_RESPONSE_BYTES) throw new MeaningError(LARGE);
      text += decoder.decode(chunk.value, { stream: true });
    }
    // Fetch transparently decompresses responses. Compare Content-Length only for identity.
    if (!bytes || (size != null && !response.headers.get('content-encoding') && bytes !== Number(size)))
      throw new MeaningError(INVALID);
    return parseReply(text + decoder.decode());
  } catch (error) {
    if (error instanceof MeaningError) throw error;
    throw new MeaningError(INVALID);
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}

/** Called only inside the verified account connection callback. One approved batch, one attempt. */
export async function embedApproved(run: SemanticRun, key: string, signal: AbortSignal,
    onSend: () => void): Promise<SemanticResult> {
  const controller = new AbortController();
  const stop = () => { controller.abort(); run.cancel(); };
  const timer = setTimeout(stop, MAX_MS);
  signal.addEventListener('abort', stop, { once: true });
  function check() {
    if (signal.aborted || controller.signal.aborted || !run.current()) throw new MeaningError(STOPPED);
  }
  try {
    check();
    const batch = run.next();
    if (!batch || !/^[!-~]{1,1024}$/.test(key)) throw new MeaningError(STOPPED);
    const body = batch.body();
    if (body.model !== SEMANTIC_MODEL || body.dimensions !== SEMANTIC_DIMENSIONS || body.encoding_format !== 'float'
        || body.input.length < 1 || body.input.length > MAX_REVIEWED_PASSAGES + 1) throw new MeaningError(STOPPED);
    check();
    onSend();
    check();
    const response = await fetch(SEMANTIC_ENDPOINT, {
      method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
      signal: controller.signal, body: JSON.stringify(body),
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', Accept: 'application/json' },
    });
    check();
    if (response.redirected || response.url !== SEMANTIC_ENDPOINT || response.status !== 200) {
      void response.body?.cancel().catch(() => {});
      throw new MeaningError(response.status === 429 ? 'OpenAI reported a rate or quota limit.'
        : response.status === 401 || response.status === 403 ? 'OpenAI rejected this connection. Review AI settings.'
        : 'OpenAI did not complete the search.');
    }
    const reply = await readReply(response, controller.signal, check);
    check();
    try {
      run.accept(batch, reply);
      if (run.next() !== null) throw new MeaningError(INVALID);
      return run.finish();
    } catch { throw new MeaningError(INVALID); }
  } catch (error) {
    const stopped = controller.signal.aborted || signal.aborted;
    stop();
    if (stopped) throw new MeaningError(signal.aborted ? STOPPED : 'The OpenAI request timed out.');
    if (error instanceof MeaningError) throw error;
    throw new MeaningError('The OpenAI connection was interrupted.');
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
  }
}
