import { refreshChannelFile, type OpenChannelFile } from './channel-link';

export const CHANNEL_ALARM = 'cm.discovery.read-file.v1';
export const CHANNEL_MESSAGES = 'chaptermind:discovery';
export type LinkStatus = Awaited<ReturnType<typeof refreshChannelFile>> | 'manual';

// A file grant never authorizes a publisher request. Only the local handle is
// used, including after a worker restart. Rechecking cannot grant permission.
export async function checkChannelFile(open?: OpenChannelFile): Promise<LinkStatus> {
  return navigator.locks.request('cm.discovery.check-file.v1', async () => {
    const status = await refreshChannelFile(open);
    const active = status === 'updated' || status === 'unchanged';
    try {
      const alarm = await chrome.alarms.get(CHANNEL_ALARM);
      if (active && !alarm) await chrome.alarms.create(CHANNEL_ALARM, { periodInMinutes: 1 });
      if (!active && alarm) await chrome.alarms.clear(CHANNEL_ALARM);
    } catch {
      if (active) return 'manual';
    }
    return status;
  });
}

// Let open extension tabs reflect a background import without a second file read.
export async function refreshFromWorker() {
  const status = await checkChannelFile();
  if (status === 'unchanged' || status === 'unlinked') return;
  const channel = new BroadcastChannel(CHANNEL_MESSAGES);
  try {
    channel.postMessage({ type: 'channel-file', status });
  } finally {
    channel.close();
  }
}
