export const policyNotice = 'Discovery could not confirm trusted storage. Update Chrome, reload the extension and retry.';

export class ChannelPolicyError extends Error {
  constructor() { super(policyNotice); }
}

// The worker also sets this at startup, but its startup can race a Studio
// write. Require fresh confirmation in the writing context under the lock.
export async function writeChannelData(key: string, value: unknown) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const confirmation = chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
    if (typeof confirmation?.then !== 'function') throw new ChannelPolicyError();
    await Promise.race([
      confirmation,
      new Promise<never>((_, reject) => { timer = setTimeout(reject, 5000); }),
    ]);
  } catch {
    throw new ChannelPolicyError();
  } finally {
    clearTimeout(timer);
  }
  await chrome.storage.local.set({ [key]: value });
}
