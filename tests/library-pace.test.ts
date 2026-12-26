import { describe, expect, it, vi } from 'vitest';
import { libraryPacer } from '../src/sidepanel/library-pace';

function clock() {
  let ms = 0;
  const advance = (n: number) => { ms += n; };
  const pause = vi.fn(async (n: number) => advance(n));
  const now = () => ms;
  const reserve = libraryPacer(now, pause);
  const fill = async (count: number) => {
    for (let i = 0; i < count; i++) await reserve(1);
  };
  return { now, advance, pause, reserve, fill };
}

describe('Library request pacing', () => {
  it('does not slow a normal Library, then spreads large imports across minute boundaries', async () => {
    const { now, pause, reserve, fill } = clock();
    await fill(96);
    expect(pause).not.toHaveBeenCalled();
    const activity = { check: vi.fn(), waiting: vi.fn() };
    await reserve(1, activity);
    expect(now()).toBe(61_000);
    expect(activity.waiting).toHaveBeenNthCalledWith(1, 61);
    expect(activity.waiting).toHaveBeenLastCalledWith(1);
    expect(activity.check).toHaveBeenCalledTimes(62);
    await fill(95);
    expect(now()).toBe(61_000);
    await reserve(1);
    expect(now()).toBe(122_000);
  });
  it('waits for two slots before a linked GitHub record and session pair', async () => {
    const { now, advance, reserve, fill } = clock();
    await reserve(1);
    advance(700);
    await fill(95);
    await reserve(2);
    expect(now()).toBe(61_700);
  });
  it('allows cancellation within one second and never consumes a cancelled slot', async () => {
    const { now, advance, reserve, fill } = clock();
    await fill(96);
    await expect(reserve(2, { check: () => { if (now()) throw new Error('stopped'); } }))
      .rejects.toThrow('stopped');
    expect(now()).toBe(1000);
    advance(60_000);
    await fill(96);
    expect(now()).toBe(61_000);
  });
  it('checks the account even with no delay', async () => {
    const { now, reserve, fill } = clock();
    await expect(reserve(1, { check: () => { throw new Error('changed'); } })).rejects.toThrow('changed');
    await fill(96);
    expect(now()).toBe(0);
  });
});
