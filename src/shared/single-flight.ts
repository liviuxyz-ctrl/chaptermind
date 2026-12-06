/**
 * Shares one running call per key: a second call with the same key while the first is still
 * running gets the same promise instead of starting the work again. The key is free again as soon
 * as the call settles.
 */
export function createSingleFlight<T>() {
  const running = new Map<string, Promise<T>>();
  return {
    run(key: string, work: () => Promise<T>): Promise<T> {
      const existing = running.get(key);
      if (existing) return existing;
      const promise = Promise.resolve()
        .then(work)
        .finally(() => {
          if (running.get(key) === promise) running.delete(key);
        });
      running.set(key, promise);
      return promise;
    },
    size: () => running.size,
  };
}
