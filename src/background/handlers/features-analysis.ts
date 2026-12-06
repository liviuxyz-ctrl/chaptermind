/**
 * F4 "Try without saving" (ANALYZE_EPHEMERAL / GET / KEEP / DISCARD_EPHEMERAL) and
 * F1 "Ask this video" (ASK_VIDEO).
 */
import {
  ASK_MAX_QUESTION_CHARS,
  buildAskVideoPrompt,
  parseAskVideoAnswer,
  selectRelevantWindows,
} from '../../shared/ask-video';
import { markEphemeral, unmarkEphemeral } from '../../shared/ephemeral-analysis';
import type { ExtensionSettings } from '../../shared/types';
import { addActivityLog } from '../services/logs';
import { loadSettings } from '../services/settings-store';
import { runAi } from '../services/ai';
import { buildAnalyzedEntry, persistAnalyzedEntry, pushAnalysisToYouTubeTabs } from '../services/analysis';
import { deleteEphemeralEntry, readEphemeralEntry, storeEphemeralEntry } from '../services/ephemeral-store';
import type { PartialHandlerRegistry } from '../router';

export const NO_AI_ENGINE_ERROR =
  'Ask this video needs an AI engine. Add an API key (or a local Custom endpoint) in Settings → AI engine.';

/** True when runAi can be called: a key for the provider, or a Custom (local) endpoint. */
export function hasAiEngine(settings: ExtensionSettings): boolean {
  if (settings.apiProvider === 'custom') return Boolean(settings.customBaseUrl?.trim());
  return Boolean(settings.apiKey?.trim() || settings.providerKeys?.[settings.apiProvider]?.trim());
}

export const featuresAnalysisHandlers = {
  ANALYZE_EPHEMERAL: async (msg) => {
    const startedAt = Date.now();
    const settings = await loadSettings();
    try {
      const built = await buildAnalyzedEntry(settings, {
        meta: msg.meta,
        transcript: msg.transcript,
        youtubeChapters: msg.youtubeChapters,
        sponsorSegments: msg.sponsorSegments,
      });
      const entry = markEphemeral(built);
      await storeEphemeralEntry(entry);
      // Show the chapters in the player for this session; nothing is saved, indexed or synced.
      await pushAnalysisToYouTubeTabs(entry);
      const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
      addActivityLog(
        'ai',
        'success',
        `Analyzed ${entry.chapters.length} ch in ${elapsedSec}s — not saved (session only)`,
        msg.meta.videoId
      );
      return { ok: true as const, entry };
    } catch (err) {
      addActivityLog('ai', 'error', err instanceof Error ? err.message : String(err), msg.meta.videoId);
      throw err;
    }
  },

  GET_EPHEMERAL: async (msg) => {
    return { ok: true as const, entry: await readEphemeralEntry(msg.videoId) };
  },

  KEEP_EPHEMERAL: async (msg) => {
    const held = await readEphemeralEntry(msg.videoId);
    if (!held) {
      return { ok: false as const, error: 'This unsaved analysis has expired — analyze the video again.' };
    }
    const settings = await loadSettings();
    const entry = unmarkEphemeral(held);
    await persistAnalyzedEntry(settings, entry, { logScope: 'ai' });
    await deleteEphemeralEntry(msg.videoId);
    return { ok: true as const, entry };
  },

  DISCARD_EPHEMERAL: async (msg) => {
    return { ok: true as const, discarded: await deleteEphemeralEntry(msg.videoId) };
  },

  ASK_VIDEO: async (msg) => {
    const question = String(msg.question ?? '').trim();
    if (!question) return { ok: false as const, error: 'Type a question about this video first.' };
    if (question.length > ASK_MAX_QUESTION_CHARS) {
      return { ok: false as const, error: `Keep the question under ${ASK_MAX_QUESTION_CHARS} characters.` };
    }
    const settings = await loadSettings();
    if (!hasAiEngine(settings)) {
      return { ok: false as const, code: 'NO_AI_ENGINE' as const, error: NO_AI_ENGINE_ERROR };
    }
    const windows = selectRelevantWindows(msg.transcript ?? [], question);
    if (!windows.length) {
      return { ok: false as const, error: 'No transcript is loaded for this video yet.' };
    }
    const prompt = buildAskVideoPrompt(msg.meta, question, windows);
    const { text: raw, label } = await runAi(settings, prompt, false);
    const parsed = parseAskVideoAnswer(raw, windows);
    if (!parsed.text) throw new Error(`AI reply from ${label} was empty — try again.`);
    addActivityLog(
      'ai',
      'success',
      `Ask this video: ${parsed.citations.length} citation(s)` +
        (parsed.droppedCitations.length ? `, ${parsed.droppedCitations.length} unsupported dropped` : ''),
      msg.meta.videoId
    );
    return {
      ok: true as const,
      answer: { text: parsed.text, citations: parsed.citations },
      droppedCitations: parsed.droppedCitations.length,
    };
  },
} satisfies PartialHandlerRegistry;
