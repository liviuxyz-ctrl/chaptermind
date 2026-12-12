import { afterEach, expect, it, vi } from 'vitest';
import { refreshPageViews, registerPageRefresh } from '../src/background/services/page-refresh';
import { ACTIVE_SPACE_STORAGE_KEY, SPACES_STORAGE_KEY } from '../src/shared/spaces';
import { HOME_RADAR_KEY } from '../src/shared/home-radar';
import { WATCHLIST_REVISION_KEY } from '../src/shared/watchlist-scope';

afterEach(() => vi.unstubAllGlobals());

function browser() {
  const local = { setAccessLevel: vi.fn().mockResolvedValue(undefined), onChanged: { addListener: vi.fn() } };
  const query = vi.fn().mockResolvedValue([
    { id: 1, url: 'https://www.youtube.com/?app=desktop' },
    { id: 2, url: 'https://www.youtube.com/watch?v=cmPilot0001' },
    { id: 3, url: 'https://www.youtube.com/', incognito: true },
    { id: 4, url: 'https://www.youtube.com/?cm_headless=1' },
    { id: 5, url: 'https://example.org/' },
    { id: 6, url: 'not a URL' },
    { id: 7 }, { url: 'https://www.youtube.com/' },
  ]);
  const sendMessage = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('chrome', { storage: { local }, tabs: { query, sendMessage } });
  return { local, query, sendMessage };
}

it('restricts local storage on each worker start and registers a trusted listener', () => {
  const { local } = browser();
  registerPageRefresh();
  expect(local.setAccessLevel).toHaveBeenCalledWith({ accessLevel: 'TRUSTED_CONTEXTS' });
  expect(local.onChanged.addListener).toHaveBeenCalledWith(expect.any(Function));
});

it.each([HOME_RADAR_KEY, 'chaptermind_settings', 'cm.discovery.source', 'cm.discovery.votes'])(
  'sends a payload-free refresh to Home for %s', async key => {
    const { sendMessage } = browser();
    await refreshPageViews({ [key]: { oldValue: { missedSlots: 17 }, newValue: { known: true } } });
    expect(sendMessage.mock.calls).toEqual([[1, { type: 'HOME_REFRESH' }, { frameId: 0 }]]);
  },
);

it.each([ACTIVE_SPACE_STORAGE_KEY, SPACES_STORAGE_KEY, WATCHLIST_REVISION_KEY])(
  'refreshes badge views without sending %s or its value', async key => {
    const { sendMessage } = browser();
    sendMessage.mockRejectedValueOnce(new Error('Tab closed'));
    await refreshPageViews({ [key]: { newValue: 'private' }, 'cm.discovery.votes': { newValue: 1 } });
    expect(sendMessage.mock.calls).toEqual([1, 2].map(id => [id, { type: 'WATCHLIST_REFRESH' }, { frameId: 0 }]));
  },
);

it('ignores unrelated mutations and tolerates a stopped browser', async () => {
  const { query, sendMessage } = browser();
  await refreshPageViews({ unrelated: { newValue: true } });
  expect(query).not.toHaveBeenCalled();
  query.mockRejectedValueOnce(new Error('Browser stopped'));
  await refreshPageViews({ [HOME_RADAR_KEY]: { newValue: false } });
  expect(sendMessage).not.toHaveBeenCalled();
});
