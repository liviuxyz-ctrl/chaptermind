import { managedBackup } from './account';

type Display = { userCode: string; expires: number };
const validInterval = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= 90;

function delay(milliseconds: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const stop = () => { clearTimeout(timer); reject(new Error('cancelled')); };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', stop);
      resolve();
    }, milliseconds);
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, {once:true});
  });
}

// Only the short user code is for display. Neither the approval handle nor the
// code is persisted, sent to a tab, put in a URL or written to the activity log.
export async function connectByDevice(owner: string, signal: AbortSignal, show: (value: Display) => void) {
  const started = Date.now();
  const data = await managedBackup(owner, {op:'device-start', includeTopics:true, allowUniqueName:true});
  const {state,userCode,expires} = data;
  if (typeof state !== 'string' || !/^[\w-]{43}$/.test(state)) throw new Error('unavailable');
  let done = false;
  try {
    if (data.includeTopics !== true || data.allowUniqueName !== true) throw new Error('scope');
    if (typeof userCode !== 'string' || !/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(userCode) ||
        typeof expires !== 'number' || !Number.isSafeInteger(expires) ||
        expires <= Date.now() || expires > started + 300_000 ||
        !validInterval(data.interval) || data.interval < 5 ||
        Object.keys(data).some(k => !['state','userCode','expires','interval','includeTopics','allowUniqueName'].includes(k)))
      throw new Error('unavailable');
    if (signal.aborted) throw new Error('cancelled');
    show({userCode,expires});
    let seconds = data.interval;
    for (;;) {
      await delay(Math.min(seconds * 1000, Math.max(0,expires - Date.now())),signal);
      if (Date.now() >= expires) throw new Error('expired');
      const reply = await managedBackup(owner, {op:'device-poll',state});
      if (signal.aborted) throw new Error('cancelled');
      if (reply.waiting === undefined) {
        if (typeof reply.repository !== 'string' || !['pending','saved'].includes(String(reply.status)) ||
            reply.includeTopics !== true) throw new Error('unavailable');
        done = true;
        return reply;
      }
      if (reply.waiting !== true || !validInterval(reply.interval) || Object.keys(reply).length !== 2)
        throw new Error('unavailable');
      seconds = reply.interval;
    }
  } finally {
    if (!done) await managedBackup(owner,{op:'device-cancel',state}).catch(() => undefined);
  }
}
