import { scrubSecret, validateBaseUrl } from './ai-client';
import { formatTimestamp } from './chapters';
import { buildEntryChunks, computeEntryContentHash } from './chunker';
import type { KnowledgeEntry } from './types';

export interface RagHealthResponse {
  ok: boolean;
  backend: string;
  embeddingModel: string;
  dims: number;
  videoCount?: number;
  chunkCount: number;
}

export interface RagSearchHit {
  score: number;
  vectorRank: number | null;
  keywordRank: number | null;
  chunk: {
    id: string;
    videoId: string;
    title: string;
    channelName: string;
    kind: string;
    startSec: number;
    endSec: number;
    category: string;
    tags: string[];
    text: string;
  };
}

export interface RagSearchFilters {
  category?: string;
  tag?: string;
  entityType?: string;
}

function buildRagHeaders(apiKey: string): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  const key = apiKey.trim();
  if (key) headers.Authorization = `Bearer ${key}`;
  return headers;
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  fetchFn: typeof fetch
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchFn(url, { ...init, signal: controller.signal, credentials: 'omit' });
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error(`RAG endpoint timed out after ${Math.round(timeoutMs / 1000)}s.`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export async function testRagConnection(
  endpointUrl: string,
  apiKey: string,
  fetchFn: typeof fetch = fetch
): Promise<RagHealthResponse> {
  const base = validateBaseUrl(endpointUrl);
  const res = await fetchWithTimeout(
    `${base}/health`,
    { method: 'GET', headers: buildRagHeaders(apiKey) },
    8_000,
    fetchFn
  );
  if (!res.ok) {
    const errText = scrubSecret(await res.text(), apiKey);
    throw new Error(`RAG /health HTTP ${res.status}: ${errText.slice(0, 200)}`);
  }
  const data = (await res.json()) as RagHealthResponse;
  if (!data?.ok) {
    throw new Error('RAG endpoint did not return ok: true.');
  }
  return data;
}

export async function indexEntryToRag(
  endpointUrl: string,
  apiKey: string,
  entry: KnowledgeEntry,
  fetchFn: typeof fetch = fetch
): Promise<{ skipped: boolean; chunkCount: number }> {
  const base = validateBaseUrl(endpointUrl);
  const [contentHash, chunks] = await Promise.all([
    computeEntryContentHash(entry),
    Promise.resolve(buildEntryChunks(entry)),
  ]);
  if (chunks.length === 0) return { skipped: true, chunkCount: 0 };

  const res = await fetchWithTimeout(
    `${base}/index`,
    {
      method: 'POST',
      headers: buildRagHeaders(apiKey),
      body: JSON.stringify({
        videoId: entry.videoId,
        title: entry.title,
        channelName: entry.channelName,
        contentHash,
        chunks,
      }),
    },
    30_000,
    fetchFn
  );
  if (!res.ok) {
    const errText = scrubSecret(await res.text(), apiKey);
    throw new Error(`RAG /index HTTP ${res.status}: ${errText.slice(0, 200)}`);
  }
  const data = (await res.json()) as { skipped?: boolean; chunkCount?: number };
  return { skipped: Boolean(data.skipped), chunkCount: data.chunkCount ?? chunks.length };
}

export async function searchRag(
  endpointUrl: string,
  apiKey: string,
  query: string,
  filters: RagSearchFilters = {},
  topK = 10,
  fetchFn: typeof fetch = fetch
): Promise<RagSearchHit[]> {
  const base = validateBaseUrl(endpointUrl);
  const res = await fetchWithTimeout(
    `${base}/search`,
    {
      method: 'POST',
      headers: buildRagHeaders(apiKey),
      body: JSON.stringify({ query, topK, filters }),
    },
    8_000,
    fetchFn
  );
  if (!res.ok) {
    const errText = scrubSecret(await res.text(), apiKey);
    throw new Error(`RAG /search HTTP ${res.status}: ${errText.slice(0, 200)}`);
  }
  const data = (await res.json()) as { hits?: RagSearchHit[] };
  return Array.isArray(data?.hits) ? data.hits : [];
}

export async function deleteVideoFromRag(
  endpointUrl: string,
  apiKey: string,
  videoId: string,
  fetchFn: typeof fetch = fetch
): Promise<void> {
  const base = validateBaseUrl(endpointUrl);
  const res = await fetchWithTimeout(
    `${base}/video/${encodeURIComponent(videoId)}`,
    { method: 'DELETE', headers: buildRagHeaders(apiKey) },
    8_000,
    fetchFn
  );
  if (!res.ok && res.status !== 404) {
    const errText = scrubSecret(await res.text(), apiKey);
    throw new Error(`RAG delete HTTP ${res.status}: ${errText.slice(0, 200)}`);
  }
}

export function buildRagQuestionPrompt(question: string, hits: RagSearchHit[]): string {
  const passages = hits
    .map((h, i) => {
      const c = h.chunk;
      const ts = formatTimestamp(c.startSec);
      const cat = c.category ? ` | Category: ${c.category}` : '';
      return `[${i + 1}] "${c.title}" (${c.channelName}${cat}) @ ${ts} [https://youtu.be/${c.videoId}?t=${c.startSec}]\n${c.text}`;
    })
    .join('\n\n');

  return `You are ChapterMind answering a question strictly from the user's personal YouTube Knowledge Base.
Below are the top hybrid semantic + exact-keyword passages retrieved from their library.

QUESTION:
${question}

RETRIEVED PASSAGES:
${passages}

INSTRUCTIONS:
- Answer concisely and directly using ONLY the passages above.
- Cite every claim with [Video Title @ MM:SS] so the user can jump straight to that moment.
- If the passages don't contain the answer, say so clearly.`;
}
