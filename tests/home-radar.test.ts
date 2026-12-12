import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { watchlistHandlers } from '../src/background/handlers/watchlist';
import type { HandlerContext } from '../src/background/router';
import { HOME_RADAR_KEY } from '../src/shared/home-radar';
import { ACTIVE_SPACE_STORAGE_KEY } from '../src/shared/spaces';
import { DEFAULT_SETTINGS } from '../src/shared/types';
import { loadChannel } from '../src/shared/channel';
import { loadSettings } from '../src/background/services/settings-store';

vi.mock('../src/shared/channel', () => ({ loadChannel: vi.fn() }));
vi.mock('../src/background/services/settings-store', () => ({ loadSettings: vi.fn() }));

const stored: Record<string, unknown> = {};
const item = {
  title: 'Systems', itemId: 'abcdefghijk', publishedAt: '2025-01-01T10:00:00.000Z',
  description: 'First line. More.\n3:55 - Coding agents in practice', known: false, useful: true,
  seq: 1, revision: 'private-revision', canonicalUrl: 'ignored',
};
const channel = { missedSlots: 0, items: [item], observedAt: item.publishedAt, canUndo: true, undoToken: 'private', undoDescription: 'private decision', channelId: 'private' };
function read(url = 'https://www.youtube.com/', frameId = 0, incognito = false) {
  return watchlistHandlers.HOME_RADAR_GET({ type: 'HOME_RADAR_GET' },
    { sender: { tab: { url, incognito }, frameId }, senderContext: { kind: 'youtube' } } as HandlerContext);
}

beforeEach(() => {
  stored[HOME_RADAR_KEY] = true;
  stored[ACTIVE_SPACE_STORAGE_KEY] = 'dev';
  vi.stubGlobal('chrome', { storage: { local: { get: async () => ({ ...stored }) } } });
  vi.mocked(loadChannel).mockReset().mockResolvedValue(channel);
  vi.mocked(loadSettings).mockResolvedValue({ ...DEFAULT_SETTINGS, topicsCare: ['coding agents', 'secret subject'] });
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('Home Radar', () => {
  it('only serves opted-in top-level Home with an active Space', async () => {
    expect(await read('https://www.youtube.com.evil.example/')).toEqual([]);
    expect(await read('https://www.youtube.com/watch?v=abcdefghijk')).toEqual([]);
    expect(await read('https://www.youtube.com/?cm_headless=1')).toEqual([]);
    expect(await read(undefined, 1)).toEqual([]);
    expect(await read(undefined, 0, true)).toEqual([]);
    stored[HOME_RADAR_KEY] = undefined;
    expect(await read()).toEqual([]);
    stored[HOME_RADAR_KEY] = true;
    stored[ACTIVE_SPACE_STORAGE_KEY] = 'all';
    expect(await read()).toEqual([]);
    expect(loadChannel).not.toHaveBeenCalled();
  });

  it('projects only the card fields and a matching public chapter', async () => {
    expect(await read()).toEqual([{
      videoId: item.itemId, title: item.title, publishedAt: '2025-01-01',
      reason: 'Channel or description mentions a priority topic', seconds: 235, label: 'Coding agents in practice',
    }]);
    expect(loadChannel).toHaveBeenCalledWith('dev');
  });

  it('indicates an incomplete feed without sharing schedule details or decision metadata', async () => {
    vi.mocked(loadChannel).mockResolvedValue({ ...channel, missedSlots: 17 });
    expect(await read()).toEqual([{
      videoId: item.itemId, title: item.title, publishedAt: '2025-01-01', incomplete: true,
      reason: 'Channel or description mentions a priority topic', seconds: 235, label: 'Coding agents in practice',
    }]);
    vi.mocked(loadChannel).mockResolvedValue({ ...channel, missedSlots: 17, items: [{ ...item, known: true }] });
    expect(await read()).toEqual([]);
  });

  it('uses the opening sentence when an invalid time would misdirect the viewer', async () => {
    vi.mocked(loadChannel).mockResolvedValue({ ...channel, items: [{ ...item, description: 'First line. Other.\n3:88 - Coding agents' }] });
    expect(await read()).toMatchObject([{ seconds: 0, label: 'First line.' }]);
  });

  it('does not fill the shelf with unrelated, muted or known listings', async () => {
    vi.mocked(loadChannel).mockResolvedValueOnce({ ...channel, items: [{ ...item, known: true }] });
    expect(await read()).toEqual([]);
    vi.mocked(loadSettings).mockResolvedValue({ ...DEFAULT_SETTINGS, topicsIgnore: ['systems'] });
    expect(await read()).toEqual([]);
    vi.mocked(loadSettings).mockResolvedValue({ ...DEFAULT_SETTINGS, topicsCare: [] });
    expect(await read()).toEqual([]);
  });

  it('respects Focus mode, badges and HUD controls without reading a source', async () => {
    for (const setting of [{ workFocusMode: 'soft' } as const, { watchlistBadges: false }, { inPageHudEnabled: false }]) {
      vi.mocked(loadSettings).mockResolvedValueOnce({ ...DEFAULT_SETTINGS, ...setting });
      expect(await read()).toEqual([]);
    }
    expect(loadChannel).not.toHaveBeenCalled();
  });

  it('suppresses results when Focus mode starts during a source read', async () => {
    vi.mocked(loadChannel).mockImplementationOnce(async () => {
      vi.mocked(loadSettings).mockResolvedValue({ ...DEFAULT_SETTINGS, workFocusMode: 'soft' });
      return channel;
    });
    expect(await read()).toEqual([]);
  });

  it('discards stale and failed reads', async () => {
    vi.mocked(loadChannel).mockRejectedValueOnce(new Error('invalid')).mockImplementationOnce(async () => {
      stored[ACTIVE_SPACE_STORAGE_KEY] = 'finance';
      return channel;
    });
    expect(await read()).toEqual([]);
    expect(await read()).toEqual([]);
  });
});
