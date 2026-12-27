export type LibraryActivity = { check: () => void; waiting?: (seconds: number) => void };

// Leave space for session checks and the other clients sharing a connection. Ordinary
// Libraries need no delay. A long import, its readbacks and the refresh share one window.
// The server remains authoritative if another panel or device uses the same quota.
export function libraryPacer(now = () => performance.now(), pause = (ms: number) =>
  new Promise<void>(resolve => setTimeout(resolve, ms))) {
  const starts: number[] = [];
  const windowMs = 61_000;
  const budget = 96;
  return async (cost: 1 | 2, activity?: LibraryActivity) => {
    for (;;) {
      activity?.check();
      const time = now();
      while (starts.length && starts[0]! + windowMs <= time) starts.shift();
      if (starts.length + cost <= budget) {
        starts.push(time);
        if (cost === 2) starts.push(time);
        return;
      }
      const remaining = starts[starts.length + cost - budget - 1]! + windowMs - time;
      activity?.waiting?.(Math.ceil(remaining / 1000));
      // Check cancellation while waiting, including sign-out and changing panels.
      await pause(Math.min(remaining, 1000));
    }
  };
}

export const reserveLibraryRequests = libraryPacer();
