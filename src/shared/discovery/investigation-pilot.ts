import frozen from './morning.json';
import { model, type Adapter, type Job, type Ledger, type Packet, type Selection } from './investigation';

/** One origin-local ledger for the entire installation. The callback never awaits external work. */
export const pilotLedger: Ledger = {
  edit<T>(update: (jobs: Job[]) => T) {
    return new Promise<T>((resolve, reject) => {
      const open = indexedDB.open('cm-investigation-pilot-v1', 1);
      open.onupgradeneeded = () => open.result.createObjectStore('ledger');
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        try {
          const tx = db.transaction('ledger', 'readwrite', { durability: 'strict' });
          const store = tx.objectStore('ledger');
          const request = store.get('installation');
          let result: T;
          let failure: unknown;
          tx.onabort = () => reject(failure ?? tx.error ?? new Error('Ledger aborted'));
          tx.oncomplete = () => resolve(result);
          request.onsuccess = () => {
            try {
              const jobs: Job[] = request.result ?? [];
              result = update(jobs);
              store.put(jobs, 'installation');
            } catch (error) {
              failure = error;
              tx.abort();
            }
          };
        } catch (error) { reject(error); }
        finally { db.close(); }
      };
    });
  },
};

export function lectureSelection(spaceId: string): Selection {
  // CM-105 morning two. The clip's correction was reverted at sequence 3.
  return {
    spaceId, question: 'Can a 12 GB GPU transcribe a whole lecture?', allowed: true, policy: 1,
    evidence: frozen.items.slice(-2).map(item => ({
      id: item.itemId, revision: item.revision, locator: 'listing.description', text: item.description,
      spaceId, available: true,
    })),
  };
}

export type Format = 'json' | 'rows' | 'offline';

/** Two deterministic, local wire formats. The critique repeats the citation check. */
export function fixtureAdapter(format: Format, beforeReply?: (signal: AbortSignal) => Promise<void>): Adapter {
  return {
    model, destination: format, local: true, ready: format !== 'offline', credits: 0,
    async send(packet: Packet, signal: AbortSignal) {
      await beforeReply?.(signal);
      signal.throwIfAborted();
      const citations = format === 'json'
        ? JSON.parse(JSON.stringify({ claims: packet.excerpts })).claims
        : packet.excerpts.map(e => [e.id, e.revision, e.locator, e.text])
          .map(([id, revision, locator, text]) => ({ id, revision, locator, text }));
      const outputTokens = new TextEncoder().encode(JSON.stringify({ model, citations })).length;
      return { model, citations, outputTokens };
    },
  };
}
