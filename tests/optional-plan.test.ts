import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS } from '../src/shared/types';
import {
  beginJob,
  cancelJob,
  cancelPlanJobs,
  clientJobKey,
  endJob,
  JobCancelledError,
  queueJobKey,
  runPlanJob,
  throwIfCancelled,
} from '../src/background/services/jobs';

describe('optional watch planning', () => {
  it('starts off independently of pace and sponsor settings', () => {
    expect(DEFAULT_SETTINGS.watchPlanEnabled).toBe(false);
  });

  it('cancels work from all plan panels, including older clients without a job id', async () => {
    const scan = beginJob(clientJobKey('scan'));
    const analysis = beginJob(clientJobKey('analysis'));
    const queue = beginJob(queueJobKey('video'));
    try {
      const mode = async (signal: AbortSignal) => {
        await Promise.resolve();
        throwIfCancelled(signal);
        return 'stale result';
      };
      const plans = [runPlanJob('watch-a', mode), runPlanJob('watch-b', mode), runPlanJob(undefined, mode)];
      cancelPlanJobs();
      await Promise.all(plans.map(job => expect(job).rejects.toBeInstanceOf(JobCancelledError)));
      expect([scan, analysis, queue].every(s => !s.aborted)).toBe(true);
      expect(cancelJob(clientJobKey('watch-a'))).toBe(false);
      await expect(runPlanJob('fresh', async s => !s.aborted)).resolves.toBe(true);
    } finally {
      endJob(clientJobKey('scan'), scan);
      endJob(clientJobKey('analysis'), analysis);
      endJob(queueJobKey('video'), queue);
    }
  });

  it('never cancels a newer non-plan job that reused the same id', async () => {
    const replaced = runPlanJob('one', async s => {
      await Promise.resolve();
      throwIfCancelled(s);
    });
    const next = beginJob(clientJobKey('one'));
    try {
      cancelPlanJobs();
      await expect(replaced).rejects.toBeInstanceOf(JobCancelledError);
      expect(next.aborted).toBe(false);
    } finally {
      endJob(clientJobKey('one'), next);
    }
  });
});
