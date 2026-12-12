import { WorkerInferenceBlocked } from '../../shared/kb-rag-sync';
import { loadSettings } from './settings-store';

// Hashing, permission checks or a queue may have delayed this dispatch since the task started.
export const workerInferenceFetch: typeof fetch = async (input, init) => {
  if ((await loadSettings()).aiLocalOnly) throw new WorkerInferenceBlocked();
  return fetch(input, init);
};
