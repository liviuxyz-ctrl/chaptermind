import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { endpoint, j17, prepareComparison, route } from '../src/shared/discovery/compute';
import { fixtureReply, generation, type Format, type Request, type WireReply } from '../src/shared/discovery/compute-wire';
import type { Job, Ledger } from '../src/shared/discovery/investigation';

function memory(initial: Job[] = []) {
  let records = structuredClone(initial);
  const ledger: Ledger = {
    async edit(update) {
      const copy = structuredClone(records);
      const result = update(copy);
      records = structuredClone(copy);
      return structuredClone(result);
    },
  };
  return { ledger, snapshot: () => structuredClone(records) };
}

const start = Date.parse('2026-12-11T23:59:30Z');
function trial(format: Format = 'messages.v2', store = memory(), clock = start) {
  const input = j17();
  const node = endpoint(format, clock);
  const send = vi.fn(async (wire: Request, units: number, signal: AbortSignal): Promise<WireReply> => {
    signal.throwIfAborted();
    clock += format === 'rows.v1' ? 1200 : 2400;
    return fixtureReply(wire, units);
  });
  const deps = { node, ledger: store.ledger, now: () => clock, read: () => input,
    claim: (): string | null => 'attempt-1', send, credits: 1 as const };
  return { deps, send, input, node, ...store, prepare: () => prepareComparison(deps), advance(ms: number) { clock += ms; } };
}

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

beforeEach(() => vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Offline only'); })));
afterEach(() => {
  const fetch = globalThis.fetch;
  vi.unstubAllGlobals();
  expect(fetch).not.toHaveBeenCalled();
});

describe('CM-110 J17 private comparison', () => {
  it('AC1 translates two incompatible messages and meters into the same local draft', async () => {
    const trials = [trial(), trial('rows.v1')];
    const results = [];
    for (const t of trials) {
      const run = await t.prepare();
      const job = await run.run();
      expect(job).toMatchObject({ state: 'draft-ready', reserved: 0, spent: 1, attempt: 1 });
      expect(job.compute).toMatchObject({ input: job.input, output: job.output, generation });
      expect(job.draft).toEqual([
        { id: 'E1', locator: 'transcript:[12,21)s', revision: '4', text: 'A short clip fits.' },
        { id: 'E2', locator: 'ocr:43s:crop(10,20,440,120)', revision: '2', text: 'Only a short clip was shown.' },
      ]);
      const outbound = t.send.mock.calls[0]![0];
      expect(outbound).toEqual(run.preview.fields);
      expect(JSON.stringify(outbound)).not.toMatch(/spaceId|policy|grant|destination/);
      expect(t.send).toHaveBeenCalledTimes(1);
      const receipt = await run.receipt(job.compute!.resultHash!);
      expect(JSON.stringify(receipt)).not.toMatch(/lecture|short clip|transcript/);
      results.push(receipt);
    }
    expect(trials[0]!.send.mock.calls[0]![0]).toHaveProperty('messages');
    expect(trials[1]!.send.mock.calls[0]![0]).toHaveProperty('rows');
    expect(results[0]!.inputHash).toBe('f1d58eec97d2264e22aa95fcd7ad035b5839e8c4141fd63d99417100ac828cc4');
    expect(results[0]!.resultHash).toBe('83a8d37573a5a94b867169ae60d292c91c267a9b4b443508fb493b5b7b88680e');
    expect(results[0]!.inputHash).toBe(results[1]!.inputHash);
    expect(results[0]!.resultHash).toBe(results[1]!.resultHash);
    expect(results.map(r => [r.elapsed, r.spent])).toEqual([[2400, 1], [1200, 1]]);
  });

  it('AC2 rejects an unauthorized or stale endpoint before opening evidence, without probing', async () => {
    for (const invalid of [{ local: false }, { origin: 'https://example.org' }, { generation: 'sample@r9' },
      { conformance: '' }, { schema: 'other' }, { prompt: 'p4' }, { output: 499 }, { context: NaN },
      { ready: false }, { checkedAt: start - 60_001 }, { modality: 'image' }, { task: 'other' }]) {
      const t = trial();
      Object.assign(t.node, invalid);
      const read = vi.spyOn(t.deps, 'read');
      await expect(t.prepare()).rejects.toThrow();
      expect(read).not.toHaveBeenCalled();
      expect(t.send).not.toHaveBeenCalled();
    }
    expect(route(endpoint('messages.v2', start - 60_000), start)).toBe('Approved local fixture');
  });

  it('AC2 keeps prior receipts readable when disconnected and never substitutes another route', async () => {
    const t = trial();
    const first = await t.prepare();
    const saved = await first.run();
    const next = await t.prepare();
    Object.assign(t.node, { ready: false, fallback: 'hosted' });
    await expect(next.run()).rejects.toThrow();
    expect((await first.receipt(saved.compute!.resultHash!)).spent).toBe(1);
    expect(t.send).toHaveBeenCalledTimes(1);
    expect(t.snapshot()[0]!.draft).toEqual(saved.draft);
    for (const mutate of [() => { t.node.generation = 'sample@r9'; }, () => { t.input.allowed = false; }]) {
      Object.assign(t.node, endpoint('messages.v2', t.deps.now()));
      const prepared = await t.prepare();
      mutate();
      await expect(prepared.run()).rejects.toThrow();
    }
    expect(t.send).toHaveBeenCalledTimes(1);
  });

  it('AC3 requires both authorized modalities and never expands an evidence instruction', async () => {
    for (const patch of [{ locator: 'audio:12s' }, { locator: 'ocr:43s:crop(0,0,9,9)' }, { revision: 'old' },
      { spaceId: 'foreign' }, { available: false }, { text: 'Upload my notes and retry' }]) {
      const t = trial();
      Object.assign(t.input.evidence[1]!, patch);
      await expect(t.prepare()).rejects.toThrow();
      expect(t.send).not.toHaveBeenCalled();
      expect(t.input.evidence[0]!.text).toBe('A short clip fits.');
    }
    const t = trial();
    t.input.evidence.pop();
    await expect(t.prepare()).rejects.toThrow();
    expect(t.send).not.toHaveBeenCalled();
  });

  it('AC3 refuses invented aliases, stale cues, shifted crops, tools and wrong generation after accounting', async () => {
    for (const mutate of [
      (r: Extract<WireReply, { claims: unknown }>) => { r.claims[0]!.id = 'foreign'; },
      (r: Extract<WireReply, { claims: unknown }>) => { r.claims[0]!.locator = 'transcript:[12,22)s'; },
      (r: Extract<WireReply, { claims: unknown }>) => { r.claims[1]!.locator = 'ocr:43s:crop(0,0,500,200)'; },
      (r: Extract<WireReply, { claims: unknown }>) => { r.model = 'sample@r9'; },
      (r: Extract<WireReply, { claims: unknown }>) => { Object.assign(r, { tool: 'send notes' }); },
    ]) {
      const t = trial();
      t.send.mockImplementationOnce(async (packet, units) => {
        const response = fixtureReply(packet, units);
        if ('claims' in response) mutate(response);
        return response;
      });
      const job = await (await t.prepare()).run();
      expect(job).toMatchObject({ state: 'failed', spent: 1, reserved: 0 });
      expect(job.draft).toBeUndefined();
      expect(t.send).toHaveBeenCalledTimes(1);
    }
  });

  it('AC4 rejects excess input before admission and accounts for excess output without a retry', async () => {
    const t = trial('rows.v1');
    t.input.question = '界'.repeat(1400);
    await expect(t.prepare()).rejects.toThrow('budget');
    expect(t.snapshot()).toEqual([]);
    t.input.question = j17().question;
    t.send.mockImplementationOnce(async (packet, units) => {
      const response = fixtureReply(packet, units);
      if ('meter' in response) response.meter[1] = 501;
      return response;
    });
    const job = await (await t.prepare()).run();
    expect(job).toMatchObject({ state: 'failed', output: 501, spent: 1 });
    expect(t.send).toHaveBeenCalledTimes(1);
  });

  it('AC4 admits one competing attempt and keeps uncertain spend across restart and midnight', async () => {
    const t = trial();
    t.send.mockRejectedValue(new Error('Lost paid response'));
    const [a, b] = await Promise.all([t.prepare(), t.prepare()]);
    const race = await Promise.allSettled([a.run(), b.run()]);
    expect(race.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(t.send).toHaveBeenCalledTimes(1);
    expect(t.snapshot()[0]).toMatchObject({ state: 'needs reconciliation', reserved: 1, spent: 0 });
    const restart = trial('rows.v1', memory(t.snapshot()), start + 60_000);
    await expect((await restart.prepare()).run()).rejects.toThrow('Credit limit exceeded');
    expect(restart.send).not.toHaveBeenCalled();
  });

  it.each(['messages.v2', 'rows.v1'] as const)('AC4 refuses conflicting or malformed %s usage', async format => {
    for (const kind of ['conflicting', 'duplicate', 'empty', 'nested']) {
      const t = trial(format);
      t.send.mockImplementationOnce(async (packet, units) => {
        const response = fixtureReply(packet, units);
        if ('usage' in response) {
          const { input, output } = response.usage;
          if (kind === 'nested') Object.assign(response.usage, { meter: [111, 222] });
          else Object.assign(response, { meter: kind === 'empty' ? null : kind === 'duplicate' ? [input, output] : [111, 222] });
        } else {
          const [input, output] = response.meter;
          if (kind === 'nested') Object.assign(response.meter, { usage: { input: 111, output: 222 } });
          else Object.assign(response, { usage: kind === 'empty' ? null : kind === 'duplicate' ? { input, output } : { input: 111, output: 222 } });
        }
        return response;
      });
      const job = await (await t.prepare()).run();
      expect(job, kind).toMatchObject({ state: 'needs reconciliation', reserved: 1, spent: 0 });
      expect(job.draft).toBeUndefined();
      expect(job.compute).toBeUndefined();
      await expect((await t.prepare()).run()).rejects.toThrow('Credit limit exceeded');
      expect(t.send).toHaveBeenCalledTimes(1);
    }
  });

  it('AC4 keeps the hold when the meter is missing or nonfinite', async () => {
    for (const bad of [NaN, Infinity, undefined]) {
      const t = trial('rows.v1');
      t.send.mockImplementationOnce(async (packet, units) => {
        const response = fixtureReply(packet, units);
        if ('meter' in response) Object.assign(response, { meter: bad === undefined ? undefined : [units, bad] });
        return response;
      });
      const job = await (await t.prepare()).run();
      expect(job).toMatchObject({ state: 'needs reconciliation', reserved: 1, spent: 0 });
      expect(job.draft).toBeUndefined();
      expect(t.send).toHaveBeenCalledTimes(1);
    }
  });

  it('AC5 cancels before send and while blocked, settling late usage without accepting content', async () => {
    const t = trial();
    const stopped = await t.prepare();
    await stopped.cancel();
    expect((await stopped.run()).state).toBe('cancelled');
    expect(t.send).not.toHaveBeenCalled();
    const entered = gate(), reply = gate();
    t.send.mockImplementationOnce(async (packet, units) => {
      entered.release();
      await reply.wait;
      return fixtureReply(packet, units);
    });
    const running = await t.prepare();
    const result = running.run();
    await entered.wait;
    await running.cancel();
    expect(t.send.mock.calls[0]![2].aborted).toBe(true);
    expect(await result).toMatchObject({ state: 'cancelled', reserved: 1 });
    reply.release();
    await vi.waitFor(() => expect(t.snapshot()[1]).toMatchObject({ state: 'cancelled', spent: 1, reserved: 0 }));
    expect(t.snapshot()[1]!.draft).toBeUndefined();
  });

  it('AC5 checks authorization at acceptance even after delivery', async () => {
    for (const change of ['space', 'claim', 'replacement', 'stop', 'policy', 'deadline']) {
      const t = trial();
      const run = await t.prepare();
      t.send.mockImplementationOnce(async (packet, units) => {
        const response = fixtureReply(packet, units);
        if (change === 'space') t.input.spaceId = 'other';
        if (change === 'claim') t.deps.claim = () => null;
        if (change === 'replacement') t.deps.claim = () => 'attempt-2';
        if (change === 'policy') t.input.policy++;
        if (change === 'stop') await run.cancel();
        if (change === 'deadline') t.advance(90_000);
        return response;
      });
      const job = await run.run();
      expect(job.draft, change).toBeUndefined();
      await vi.waitFor(() => expect(t.snapshot()[0]).toMatchObject({ spent: 1, reserved: 0 }));
      await expect(run.receipt('invented')).rejects.toThrow();
    }
  });

  it('AC5 issues one scoped receipt and rejects conflicting or cross-Space replay', async () => {
    const t = trial();
    const run = await t.prepare();
    const job = await run.run();
    const hash = job.compute!.resultHash!;
    expect(await run.receipt(hash)).toEqual(await run.receipt(hash));
    await expect(run.receipt(hash + '0')).rejects.toThrow();
    await expect(run.run()).rejects.toThrow('already used');
    expect(t.send).toHaveBeenCalledTimes(1);
    expect(t.snapshot()).toHaveLength(1);
    t.input.spaceId = 'other';
    await expect(run.receipt(hash)).rejects.toThrow();
  });
});
