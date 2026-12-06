/**
 * Refresh in the side panel asks the page for the transcript again (forceRefresh). Each click used
 * to start its own capture, all of them opening and closing YouTube's transcript panel at once.
 * Clicks while one capture runs now join it.
 */
import { describe, expect, it } from 'vitest';
import { createSingleFlight } from '../src/shared/single-flight';

describe('createSingleFlight', () => {
  it('ten Refresh clicks during one capture run the capture once and all get its result', async () => {
    const flight = createSingleFlight<string[]>();
    let runs = 0;
    let finish: (v: string[]) => void = () => {};
    const capture = () => {
      runs += 1;
      return new Promise<string[]>((r) => (finish = r));
    };
    const results = Array.from({ length: 10 }, () => flight.run('vid|1', capture));
    await Promise.resolve();
    expect(runs).toBe(1);
    finish(['cue']);
    for (const r of await Promise.all(results)) expect(r).toEqual(['cue']);
    expect(flight.size()).toBe(0);
    // A click after it finished starts a new capture.
    void flight.run('vid|1', capture);
    await Promise.resolve();
    expect(runs).toBe(2);
  });

  it('different keys run separately and a failure frees the key', async () => {
    const flight = createSingleFlight<number>();
    await expect(
      flight.run('a', async () => {
        throw new Error('x');
      })
    ).rejects.toThrow('x');
    expect(await flight.run('a', async () => 1)).toBe(1);
    const [b, c] = await Promise.all([flight.run('b', async () => 2), flight.run('c', async () => 3)]);
    expect([b, c]).toEqual([2, 3]);
  });

  it('the page script routes transcript requests through it', async () => {
    const fs = (await import('node:fs' as string)) as { readFileSync(p: URL, enc: string): string };
    const src = fs.readFileSync(new URL('../src/content/main-world.ts', import.meta.url), 'utf8');
    expect(src).toMatch(/transcriptCaptures\s*\n?\s*\.run\(/);
    // The handshake module stays the first import (S-2).
    expect(src.indexOf("from './main-world/handshake'")).toBeLessThan(src.indexOf("from '../shared/single-flight'"));
  });
});
