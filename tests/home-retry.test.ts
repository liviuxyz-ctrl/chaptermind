import { afterEach, expect, it, vi } from 'vitest';
import { homeRadar } from '../src/content/hud/home-radar';
import { sendRuntimeMessage } from '../src/content/runtime';

vi.mock('../src/content/runtime', () => ({ sendRuntimeMessage: vi.fn() }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it.each([true, false])('bounds retries and caches valid empty responses (recovery %s)', async recovers => {
  vi.stubGlobal('chrome', { storage: { local: { onChanged: { addListener: vi.fn(), removeListener: vi.fn() } } } });
  vi.stubGlobal('location', new URL('https://www.youtube.com/'));
  const grid = {};
  vi.stubGlobal('document', { querySelector: () => ({ querySelector: () => grid }) });
  const send = vi.mocked(sendRuntimeMessage).mockRejectedValueOnce(new Error('worker restart'));
  if (recovers) send.mockResolvedValue([]);
  else send.mockRejectedValue(new Error('offline'));
  const controller = homeRadar();
  for (let i = 0; i < 10; i++) {
    controller.sync();
    await Promise.resolve();
    await Promise.resolve();
  }
  expect(send).toHaveBeenCalledTimes(recovers ? 2 : 3);
  controller.stop();
});
