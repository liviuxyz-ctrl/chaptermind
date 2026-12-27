/** Watch plan (PLAN_WATCH_CUT) and pinned spans. */

import { verifyTranscriptOwnership } from '../../shared/transcript';
import {
  buildCandidateSegments,
  buildWatchPlanRankingPrompt,
  enforceTimeBudget,
  parseWatchPlanRankings,
  rankSegmentsLocally,
} from '../../shared/watch-plan';
import {
  getVideoProtectedSpans,
  normalizeProtectedSpan,
  type ProtectedSpan,
} from '../../shared/protected-spans';
import { addActivityLog } from '../services/logs';
import { loadSettings } from '../services/settings-store';
import { loadProtectedStore, replaceProtectedSpans, updateProtectedSpan } from '../services/protected-spans-store';
import { runAi } from '../services/ai';
import { runPlanJob, throwIfCancelled } from '../services/jobs';
import { getSeenTranscriptFingerprints } from '../state';
import type { PartialHandlerRegistry } from '../router';

const seenTranscriptFingerprints = getSeenTranscriptFingerprints();

export const planHandlers = {
  PLAN_WATCH_CUT: (msg) => runPlanJob(msg.jobId, async (signal) => {
    const settings = await loadSettings();
    throwIfCancelled(signal);
    if (!settings.watchPlanEnabled) throw new Error('Turn on Show Plan in Settings → Playback first.');
    const verification = verifyTranscriptOwnership(msg.meta, msg.transcript, seenTranscriptFingerprints);
    if (!verification.ok && verification.confidence === 'mismatch') {
      throw new Error(`Refused to build cut: ${verification.reason || 'Transcript does not match video.'}`);
    }
    // Pinned spans come from storage (authoritative) plus whatever the panel sent.
    const storedSpans = getVideoProtectedSpans(await loadProtectedStore(), msg.meta.videoId);
    throwIfCancelled(signal);
    const sentSpans = (Array.isArray(msg.protectedSpans) ? msg.protectedSpans : [])
      .map(normalizeProtectedSpan)
      .filter((s): s is ProtectedSpan => s !== null);
    const candidates = buildCandidateSegments(
      msg.chapters,
      msg.transcript,
      msg.sponsorSegments,
      msg.meta.durationSec,
      new Set(msg.protectedIds ?? []),
      settings.targetWpm ?? 185,
      [...storedSpans, ...sentSpans]
    );
    if (candidates.length === 0) {
      throw new Error('No chapters or transcript available to build a watch cut.');
    }

    let rankings = rankSegmentsLocally(candidates, msg.goalPrompt, msg.transcript, msg.heatmapPeaks);
    let usedAi = false;
    const hasApiKey = Boolean(settings.apiKey?.trim() || settings.providerKeys?.[settings.apiProvider]?.trim());
    if (hasApiKey) {
      try {
        const prompt = buildWatchPlanRankingPrompt(
          msg.meta.title,
          msg.goalPrompt,
          msg.budgetMinutes,
          candidates,
          msg.transcript,
          msg.heatmapPeaks
        );
        const { text: raw } = await runAi(settings, prompt, true, 'any', signal);
        const aiRanks = parseWatchPlanRankings(raw);
        if (aiRanks.length > 0) {
          rankings = aiRanks;
          usedAi = true;
        }
      } catch (err) {
        // A cancel is not an AI failure: stop instead of falling back to the local ranker.
        throwIfCancelled(signal);
        addActivityLog(
          'ai',
          'warn',
          `Watch cut AI rank failed — using local ranker: ${err instanceof Error ? err.message : String(err)}`,
          msg.meta.videoId
        );
      }
    }

    throwIfCancelled(signal);
    // K3: the model only ranked; the budget is enforced here, deterministically.
    const plan = enforceTimeBudget(
      msg.meta.videoId,
      msg.goalPrompt,
      Math.max(1, msg.budgetMinutes) * 60,
      candidates,
      rankings,
      { baseRate: msg.baseRate, focusRate: settings.focusPlaybackRate }
    );
    const counts = { focus: 0, normal: 0, suggest_skip: 0 };
    for (const seg of plan.segments) counts[seg.action] += 1;
    addActivityLog(
      'ai',
      'success',
      `Planned ${msg.budgetMinutes}m target (${usedAi ? 'AI-ranked' : 'local-ranked'}): ${counts.focus} focus, ${counts.normal} normal, ${counts.suggest_skip} Skip? suggestions, about ${Math.round(plan.estimatedWatchSec / 60)}m`,
      msg.meta.videoId
    );
    return { ok: true, plan, usedAi };
  }),

  PROTECTED_SPANS_GET: async (msg) => {
    if (typeof msg.videoId !== 'string' || !msg.videoId) return { spans: [] };
    return { spans: getVideoProtectedSpans(await loadProtectedStore(), msg.videoId) };
  },

  PROTECTED_SPANS_REPLACE: async (msg, { fromExtensionPage }) => {
    if (!fromExtensionPage) throw new Error('Extension page only');
    const spans = await replaceProtectedSpans(msg.owner, msg.videoId, msg.previous, msg.spans);
    return { spans };
  },

  PROTECTED_SPAN_SET: async (msg) => {
    const span = normalizeProtectedSpan(msg.span);
    if (typeof msg.videoId !== 'string' || !msg.videoId || msg.videoId.length > 32 || !span) {
      throw new Error('Invalid pinned span.');
    }
    const spans = await updateProtectedSpan(msg.videoId, span, msg.protected === true);
    return { ok: true, spans };
  },
} satisfies PartialHandlerRegistry;
