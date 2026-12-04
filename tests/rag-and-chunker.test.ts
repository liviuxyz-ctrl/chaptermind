import { describe, expect, it } from 'vitest';
import {
  buildEntryChunks,
  computeEntryContentHash,
  cosineInt8,
  quantizeInt8,
} from '../src/shared/chunker';
import {
  buildRagQuestionPrompt,
  indexEntryToRag,
  searchRag,
  testRagConnection,
} from '../src/shared/rag-client';
import type { KnowledgeEntry } from '../src/shared/types';

function makeEntry(overrides: Partial<KnowledgeEntry> = {}): KnowledgeEntry {
  return {
    videoId: 'vid12345',
    url: 'https://www.youtube.com/watch?v=vid12345',
    title: 'Fast Local Coding Agents Explained',
    channelName: 'AI Builder',
    channelUrl: '',
    durationSec: 240,
    savedAt: 1000,
    updatedAt: 2000,
    aiProviderUsed: 'openrouter:google/gemma-4-31b-it:free',
    category: 'AI & Tech / Coding Agents',
    tldr: 'Compares Qwen3-Coder and Aider running locally on an RTX 4090.',
    chapters: [
      {
        id: 'ch1',
        title: 'Qwen3-Coder Benchmarks',
        startTime: 0,
        endTime: 120,
        source: 'ai',
        summary: 'Qwen3-Coder hits 68% on SWE-bench locally.',
        topicTags: ['coding-agents'],
      },
      {
        id: 'ch2',
        title: 'Aider Live Demo',
        startTime: 120,
        endTime: 240,
        source: 'ai',
        summary: 'Live refactor demo using Aider + Ollama.',
      },
    ],
    aiSponsors: [],
    sponsorBlockCount: 1,
    sponsorTimeStrippedSec: 45,
    keyTakeaways: [{ text: '68% SWE-bench local score', timestampSec: 40 }],
    entities: [{ name: 'Qwen3-Coder', type: 'model', note: 'Local coding LLM', timestampSec: 15 }],
    tags: ['coding-agents', 'local-llm'],
    cleanedTranscript: [
      { startSec: 5, durationSec: 10, text: 'Today we test Qwen3-Coder on SWE-bench.' },
      { startSec: 25, durationSec: 12, text: 'It beats older models by 12 percent locally.' },
      { startSec: 130, durationSec: 15, text: 'Now let us wire Aider to Ollama on port 11434.' },
    ],
    ...overrides,
  };
}

describe('Contextual Chunker & int8 Quantization', () => {
  it('builds Layer A (overview + chapters) and Layer B (transcript windows) with context headers', () => {
    const chunks = buildEntryChunks(makeEntry());
    expect(chunks.some((c) => c.kind === 'overview')).toBe(true);
    expect(chunks.filter((c) => c.kind === 'chapter')).toHaveLength(2);
    expect(chunks.filter((c) => c.kind === 'transcript').length).toBeGreaterThanOrEqual(2);

    const tx = chunks.find((c) => c.kind === 'transcript')!;
    expect(tx.embedText).toContain('[Video: Fast Local Coding Agents Explained');
    expect(tx.embedText).toContain('Category: AI & Tech / Coding Agents');
    expect(tx.embedText).toContain('Chapter: Qwen3-Coder Benchmarks');
    expect(tx.text).toContain('Qwen3-Coder');
  });

  it('changes contentHash when category or tags change', async () => {
    const a = makeEntry();
    const b = makeEntry({ category: 'Work' });
    const hA = await computeEntryContentHash(a);
    const hB = await computeEntryContentHash(b);
    expect(hA).toHaveLength(64);
    expect(hA).not.toBe(hB);
  });

  it('preserves high cosine similarity after scalar int8 quantization', () => {
    const v1 = [0.6, 0.8, 0.1, -0.3, 0.5];
    const v2 = [0.58, 0.81, 0.12, -0.28, 0.49];
    const vOpp = [-0.6, -0.8, -0.1, 0.3, -0.5];
    const q1 = quantizeInt8(v1);
    const q2 = quantizeInt8(v2);
    const qOpp = quantizeInt8(vOpp);
    expect(cosineInt8(q1, q2)).toBeGreaterThan(0.995);
    expect(cosineInt8(q1, qOpp)).toBeLessThan(-0.995);
  });
});

describe('RAG HTTP Client', () => {
  it('calls /health, /index, and /search with Bearer auth and builds grounded prompt', async () => {
    const seen: Array<{ url: string; method: string; auth: string | undefined }> = [];
    const mockFetch = async (url: RequestInfo | URL, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seen.push({ url: String(url), method: init?.method ?? 'GET', auth: headers.Authorization });
      if (String(url).endsWith('/health')) {
        return new Response(
          JSON.stringify({
            ok: true,
            backend: 'cloudflare-d1',
            embeddingModel: '@cf/baai/bge-base-en-v1.5',
            dims: 768,
            chunkCount: 120,
          }),
          { status: 200 }
        );
      }
      if (String(url).endsWith('/index')) {
        return new Response(JSON.stringify({ ok: true, skipped: false, chunkCount: 5 }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          ok: true,
          hits: [
            {
              score: 0.015,
              vectorRank: 1,
              keywordRank: 2,
              chunk: {
                id: 'vid12345:ch:0',
                videoId: 'vid12345',
                title: 'Fast Local Coding Agents Explained',
                channelName: 'AI Builder',
                kind: 'chapter',
                startSec: 40,
                endSec: 120,
                category: 'AI & Tech / Coding Agents',
                tags: ['coding-agents'],
                text: 'Qwen3-Coder hits 68% on SWE-bench locally.',
              },
            },
          ],
        }),
        { status: 200 }
      );
    };

    const health = await testRagConnection('https://rag.example.workers.dev/', 'secret_tok', mockFetch as typeof fetch);
    expect(health.backend).toBe('cloudflare-d1');

    const idxRes = await indexEntryToRag('https://rag.example.workers.dev', 'secret_tok', makeEntry(), mockFetch as typeof fetch);
    expect(idxRes.skipped).toBe(false);

    const hits = await searchRag(
      'https://rag.example.workers.dev',
      'secret_tok',
      'local coding agent',
      { category: 'AI & Tech' },
      8,
      mockFetch as typeof fetch
    );
    expect(hits).toHaveLength(1);
    expect(seen.every((s) => s.auth === 'Bearer secret_tok')).toBe(true);

    const prompt = buildRagQuestionPrompt('local coding agent?', hits);
    expect(prompt).toContain('Fast Local Coding Agents Explained');
    expect(prompt).toContain('0:40');
  });

  it('rejects insecure non-localhost http:// RAG URLs', async () => {
    await expect(testRagConnection('http://insecure.example.com', 'tok')).rejects.toThrow(/https/i);
  });
});
