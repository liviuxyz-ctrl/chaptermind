/**
 * #23 persisted bulk jobs: start one and list them. Extension pages only (sender policy). Progress
 * is broadcast as JOB_UPDATED; CANCEL_JOB (handlers/queue.ts) cancels a job by its id.
 */

import { isJobKind } from '../../shared/job-store';
import { jobRunner } from '../services/bulk-jobs';
import type { PartialHandlerRegistry } from '../router';

export const jobHandlers = {
  /** Returns as soon as the job is stored and running: { ok, jobId, job }. */
  JOB_START: async (msg) => {
    if (!isJobKind(msg.kind)) return { ok: false as const, error: 'Unknown job kind.' };
    const params: Record<string, unknown> = {};
    if (msg.kind === 'kb-auto-categorize-all') {
      params.onlyUncategorized = msg.params?.onlyUncategorized !== false;
    }
    try {
      return await jobRunner.start(msg.kind, params);
    } catch (err) {
      return { ok: false as const, error: err instanceof Error ? err.message : String(err) };
    }
  },

  /** Every stored job, newest first (finished ones are capped). */
  JOBS_GET: async () => {
    return { ok: true as const, jobs: await jobRunner.list() };
  },
} satisfies PartialHandlerRegistry;
