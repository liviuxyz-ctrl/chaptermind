/**
 * Active Library ids (KB_IDS_GET on every YouTube page load, QUEUE_UPDATED to every YouTube tab on
 * every queue change). Each answer used to read the whole Library, transcripts included. Now one
 * read serves concurrent callers and stays cached until the next Library write.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { getActiveVideoIds, noteLibraryWrite, resetActiveVideoIdsCache } from '../src/background/services/library-ids';
import type { KnowledgeEntry } from '../src/shared/types';

function entry(videoId: string, trashedAt?: number): KnowledgeEntry {
  return { videoId, updatedAt: 1, ...(trashedAt ? { trashedAt } : {}) } as KnowledgeEntry;
}

describe('getActiveVideoIds', () => {
  let reads = 0;
  let store: KnowledgeEntry[] = [];
  const read = async () => {
    reads += 1;
    await Promise.resolve();
    return store.map((e) => ({ ...e }));
  };

  beforeEach(() => {
    resetActiveVideoIdsCache();
    reads = 0;
    store = [entry('aaaaaaaaaaa'), entry('bbbbbbbbbbb', 5), entry('ccccccccccc')];
  });

  it('twenty YouTube tabs loading at once cost one Library read', async () => {
    const all = await Promise.all(Array.from({ length: 20 }, () => getActiveVideoIds(read)));
    for (const ids of all) expect(ids).toEqual(['aaaaaaaaaaa', 'ccccccccccc']);
    expect(reads).toBe(1);
    // Queue broadcasts afterwards read nothing.
    for (let i = 0; i < 50; i++) await getActiveVideoIds(read);
    expect(reads).toBe(1);
  });

  it('a Library write drops the cache', async () => {
    await getActiveVideoIds(read);
    store.push(entry('ddddddddddd'));
    noteLibraryWrite();
    expect(await getActiveVideoIds(read)).toEqual(['aaaaaaaaaaa', 'ccccccccccc', 'ddddddddddd']);
    expect(reads).toBe(2);
  });

  it('a write during the read is not hidden by a stale cached result', async () => {
    let release: () => void = () => {};
    const slowRead = async () => {
      reads += 1;
      const snapshot = store.map((e) => ({ ...e }));
      await new Promise<void>((r) => (release = r));
      return snapshot;
    };
    const first = getActiveVideoIds(slowRead);
    await Promise.resolve();
    store.push(entry('eeeeeeeeeee'));
    noteLibraryWrite();
    release();
    expect(await first).toEqual(['aaaaaaaaaaa', 'ccccccccccc']);
    expect(await getActiveVideoIds(read)).toContain('eeeeeeeeeee');
  });

  it('callers cannot change the cached list', async () => {
    const ids = await getActiveVideoIds(read);
    ids.push('zzzzzzzzzzz');
    expect(await getActiveVideoIds(read)).toEqual(['aaaaaaaaaaa', 'ccccccccccc']);
  });

  it('kb-sync marks every Library write', async () => {
    const fs = (await import('node:fs' as string)) as { readFileSync(p: URL, enc: string): string };
    const src = fs.readFileSync(new URL('../src/background/services/kb-sync.ts', import.meta.url), 'utf8');
    expect(src.match(/noteLibraryWrite\(\)/g)?.length).toBe(2);
  });
});
