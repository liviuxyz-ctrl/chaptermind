/**
 * Frame -> Artifact (v0.4 Phase 5, preview behind `frameArtifactsEnabled`, off by default).
 * FRAME_ARTIFACT_CREATE sends one captured frame to the user's own search-index Worker
 * (POST /frame-artifact), stores the returned text on the video's Library entry and lets the
 * normal save path re-index it. The image is never stored. Extension pages only (sender-policy).
 */

import type { ExtensionSettings, KnowledgeEntry } from '../../shared/types';
import { editVideo, getAllEntries, getEntry } from '../../shared/kb-storage';
import { isRagConfigured } from '../../shared/kb-rag-sync';
import {
  RagPermissionError,
  deleteFramePhotoFromR2,
  extractFrameArtifact,
  fetchFramePhotoFromR2,
  uploadFramePhotoToR2,
} from '../../shared/rag-client';
import {
  deleteFramePhotoFromGithub,
  fetchFramePhotoFromGithub,
  uploadFramePhotoToGithub,
} from '../../shared/github-sync';
import {
  FRAME_ARTIFACTS_PER_VIDEO,
  addFrameArtifact,
  newFrameArtifactId,
  normalizeFrameArtifactReply,
  parseImageDataUrl,
  removeFrameArtifact,
  roundTime,
  type FrameArtifact,
  type FrameCaptureErrorCode,
} from '../../shared/frame-artifact';
import { captureScreenshotFrame } from '../services/frame-screenshot';
import { deleteFrameThumb, getFrameThumb, saveFrameThumb } from '../../shared/frame-thumbs';
import { addActivityLog } from '../services/logs';
import { runAi } from '../services/ai';
import { workerInferenceFetch } from '../services/worker-inference';
import { loadSettings } from '../services/settings-store';
import { ragAuthFrom, saveEntry } from '../services/kb-sync';
import type { MessageOf, PartialHandlerRegistry } from '../router';

export type FrameArtifactErrorCode =
  | 'disabled'
  | 'not-configured'
  | 'permission'
  | 'invalid-request'
  | 'invalid-image'
  | 'too-large'
  | 'not-in-library'
  | 'worker-error'
  | 'bad-reply'
  | 'not-found';

type Failure = { ok: false; code: FrameArtifactErrorCode; error: string };
const fail = (code: FrameArtifactErrorCode, error: string): Failure => ({ ok: false, code, error });

/** Same rule as the Worker's VIDEO_ID_RE. */
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{4,32}$/;
/** Longest video time accepted (48 h); anything else is a bad request. */
const MAX_TIME_SEC = 48 * 3600;

export const FRAME_MESSAGES = {
  localOnly: 'Local-only AI blocks Worker frame analysis. Save a photo note without AI instead.',
  disabled: 'Snap frame is off. Turn it on in Settings, Search index.',
  notConfigured: 'Snap frame needs the search index. Set up your Worker in Settings, Search index.',
  notInLibrary: 'Save this video to the Library first, then snap frames.',
  badReply: 'The vision model reply could not be read. Try again, or snap a clearer frame.',
} as const;

function minimalEntry(msg: { videoId: string; title?: string; meta?: import('../../shared/types').VideoMetadata }, now: number): KnowledgeEntry | null {
  const meta = msg.meta;
  if (!meta || meta.videoId !== msg.videoId) return null;
  return {
    videoId: meta.videoId,
    url: meta.url,
    title: meta.title || msg.title || meta.videoId,
    channelName: meta.channelName,
    channelUrl: meta.channelUrl,
    durationSec: meta.durationSec,
    savedAt: now,
    updatedAt: now,
    aiProviderUsed: 'frame-artifact',
    tldr: '',
    chapters: [],
    aiSponsors: [],
    sponsorBlockCount: 0,
    sponsorTimeStrippedSec: 0,
    keyTakeaways: [],
    entities: [],
    tags: ['frame-artifact'],
    cleanedTranscript: [],
  };
}

type CreateInput = Omit<MessageOf<'FRAME_ARTIFACT_CREATE'>, 'type'>;
type CreateReply = Failure | { ok: true; artifact: FrameArtifact; entry: KnowledgeEntry };

/** Settings gate shared by every way in: `failure` is null when Snap frame may run. */
async function frameGate(): Promise<{ failure: Failure | null; settings: Awaited<ReturnType<typeof loadSettings>> }> {
  const settings = await loadSettings();
  if (!settings.frameArtifactsEnabled) return { failure: fail('disabled', FRAME_MESSAGES.disabled), settings };
  if (settings.aiLocalOnly) return { failure: fail('disabled', FRAME_MESSAGES.localOnly), settings };
  if (!isRagConfigured(settings)) return { failure: fail('not-configured', FRAME_MESSAGES.notConfigured), settings };
  return { failure: null, settings };
}

/**
 * Screenshot path (FRAME_SCREENSHOT_CREATE and the right-click menu): the settings gate first, so
 * nothing is captured while the preview is off or no Worker is set up; then the capture, then the
 * same create path as a page capture or a pasted image.
 */
export async function createFrameArtifactFromScreenshot(
  tabId: number,
  extra: { title?: string; meta?: import('../../shared/types').VideoMetadata } = {}
): Promise<CreateReply | { ok: false; code: FrameCaptureErrorCode; error: string }> {
  const gate = await frameGate();
  if (gate.failure) return gate.failure;
  const shot = await captureScreenshotFrame(tabId);
  if (!shot.ok) {
    addActivityLog('system', 'warn', `Snap frame screenshot: ${shot.code}`);
    return shot.capture;
  }
  // The panel's title and meta only count when the tab still shows that video.
  const samePanelVideo = extra.meta?.videoId === shot.frame.videoId;
  const meta = samePanelVideo ? extra.meta : shot.meta;
  const title = (samePanelVideo ? extra.title : undefined) || meta?.title;
  return createFrameArtifact({
    videoId: shot.frame.videoId,
    timeSec: shot.frame.timeSec,
    dataUrl: shot.frame.dataUrl,
    ...(title ? { title } : {}),
    ...(meta ? { meta } : {}),
  });
}

export async function createFrameArtifact(msg: CreateInput): Promise<CreateReply> {
  const mode = msg.mode ?? 'ocr';
  const settings = await loadSettings();
  if (!settings.frameArtifactsEnabled) return fail('disabled', FRAME_MESSAGES.disabled);
  if (mode !== 'note' && settings.aiLocalOnly) return fail('disabled', FRAME_MESSAGES.localOnly);
  if (mode !== 'note' && !isRagConfigured(settings)) {
    return fail('not-configured', FRAME_MESSAGES.notConfigured);
  }

  if (typeof msg.videoId !== 'string' || !VIDEO_ID_RE.test(msg.videoId)) {
    return fail('invalid-request', 'The frame request has no valid video id.');
  }
  if (typeof msg.timeSec !== 'number' || !Number.isFinite(msg.timeSec) || msg.timeSec < 0 || msg.timeSec > MAX_TIME_SEC) {
    return fail('invalid-request', 'The frame request has no valid video time.');
  }
  const image = parseImageDataUrl(msg.dataUrl);
  if (!image.ok) return fail(image.code, image.error);

  const existing = await getEntry(msg.videoId);
  if (existing?.trashedAt) return fail('not-in-library', 'This video is in the Trash. Restore it first, then snap frames.');
  if (!existing && !minimalEntry(msg, 0)) return fail('not-in-library', FRAME_MESSAGES.notInLibrary);

  const timeSec = roundTime(msg.timeSec);
  const title = (typeof msg.title === 'string' ? msg.title : existing?.title ?? msg.meta?.title ?? '').slice(0, 300);
  const caption = typeof msg.caption === 'string' ? msg.caption.trim().slice(0, 240) : '';

  let parsed: ReturnType<typeof normalizeFrameArtifactReply>;
  if (mode === 'note') {
    // 0-AI Local Photo + Note capture: never calls Worker or spends AI tokens.
    parsed = {
      kind: 'slide',
      summary: caption || `Visual note (${title || msg.videoId})`,
      text: caption || 'Local photo bookmark (captured with 0 AI tokens).',
    };
  } else {
    let reply: unknown;
    try {
      if ((await loadSettings()).aiLocalOnly) return fail('disabled', FRAME_MESSAGES.localOnly);
      reply = await extractFrameArtifact(settings.ragEndpointUrl, ragAuthFrom(settings), {
        videoId: msg.videoId,
        timeSec,
        dataUrl: msg.dataUrl,
        title,
      }, workerInferenceFetch);
    } catch (err) {
      if (err instanceof RagPermissionError) return fail('permission', err.message);
      const text = err instanceof Error ? err.message : String(err);
      addActivityLog('system', 'warn', `Snap frame failed: ${text.slice(0, 200)}`, msg.videoId);
      return fail('worker-error', text);
    }
    parsed = normalizeFrameArtifactReply(reply);
    if (!parsed) return fail('bad-reply', FRAME_MESSAGES.badReply);

    if (mode === 'diagram') {
      try {
        const diagPrompt = `Convert the slide/diagram notes below into a clean, concise Mermaid flowchart (starting with "graph LR" or "flowchart TD"). Output ONLY the Mermaid diagram, no fences or prose.\n\nSlide title: ${caption || parsed.summary}\nExtracted content:\n${parsed.text.slice(0, 2400)}`;
        const { text: mermaidRaw } = await runAi(settings, diagPrompt, false, 'any', undefined, 'diagramSvg');
        const cleaned = mermaidRaw.replace(/^```(?:mermaid)?\s*/i, '').replace(/\s*```$/i, '').trim();
        if (/^(graph|flowchart)\s+(LR|TD|TB)\b/i.test(cleaned)) {
          parsed = {
            kind: 'diagram',
            summary: caption || parsed.summary,
            text: cleaned,
          };
        }
      } catch (err) {
        addActivityLog(
          'ai',
          'warn',
          `Diagram route fallback to OCR text: ${err instanceof Error ? err.message : String(err)}`,
          msg.videoId
        );
      }
    }
  }

  const now = Date.now();
  const artifact: FrameArtifact = { id: newFrameArtifactId(now), timeSec, ...parsed, createdAt: now };
  // The model runs outside the lock. Only an originally absent video may use
  // request metadata for a first save. A late reply cannot restore a deleted entry.
  const entry = await editVideo(msg.videoId, async () => {
    const current = await getEntry(msg.videoId);
    if (current?.trashedAt || (existing && (!current || current.savedAt !== existing.savedAt))) return null;
    const base = current ?? minimalEntry(msg, now);
    if (!base) return null;
    const updated: KnowledgeEntry = {
      ...base,
      frameArtifacts: addFrameArtifact(base.frameArtifacts, artifact, FRAME_ARTIFACTS_PER_VIDEO),
      updatedAt: Date.now(),
    };
    await saveEntry(updated, settings);
    await saveFrameThumb(artifact.id, msg.dataUrl).catch(() => {});
    return updated;
  });
  if (!entry) return fail('not-in-library', 'This Library entry changed or was removed. Reopen it before capturing.');
async function syncFramePhotoRemote(
  settings: ExtensionSettings,
  videoId: string,
  artifactId: string,
  dataUrl: string
): Promise<{ r2: boolean; github: boolean }> {
  const mode = settings.framePhotoSyncMode ?? 'off';
  let r2 = false;
  let github = false;
  if ((mode === 'r2' || mode === 'both') && isRagConfigured(settings)) {
    try {
      const res = await uploadFramePhotoToR2(
        settings.ragEndpointUrl,
        ragAuthFrom(settings),
        videoId,
        artifactId,
        dataUrl
      );
      r2 = res.ok;
    } catch (err) {
      addActivityLog(
        'system',
        'warn',
        `R2 frame photo upload failed: ${err instanceof Error ? err.message : String(err)}`,
        videoId
      );
    }
  }
  if ((mode === 'github' || mode === 'both') && settings.githubRepo.trim() && settings.githubToken.trim()) {
    try {
      const res = await uploadFramePhotoToGithub(settings, videoId, artifactId, dataUrl);
      github = res.ok;
    } catch (err) {
      addActivityLog(
        'github',
        'warn',
        `GitHub frame photo upload failed: ${err instanceof Error ? err.message : String(err)}`,
        videoId
      );
    }
  }
  return { r2, github };
}

  if ((settings.framePhotoSyncMode ?? 'off') !== 'off') {
    void syncFramePhotoRemote(settings, msg.videoId, artifact.id, msg.dataUrl);
  }
  addActivityLog('system', 'success', `Snapped frame @ ${Math.floor(timeSec)}s (${artifact.kind})`, msg.videoId);
  return { ok: true, artifact, entry };
}

export const frameArtifactHandlers = {
  FRAME_ARTIFACT_CREATE: async (msg): Promise<CreateReply> => createFrameArtifact(msg),

  FRAME_QUICK_SNAP: async (msg): Promise<CreateReply> => {
    void chrome.runtime?.sendMessage?.({ type: 'FRAME_SNAP_STARTED' }).catch(() => {});
    const reply = await createFrameArtifact({
      videoId: msg.videoId,
      timeSec: msg.timeSec,
      dataUrl: msg.dataUrl,
      ...(msg.title ? { title: msg.title } : {}),
      ...(msg.mode ? { mode: msg.mode } : {}),
      ...(msg.caption ? { caption: msg.caption } : {}),
      ...(msg.meta ? { meta: msg.meta } : {}),
    });
    void chrome.runtime?.sendMessage?.({ type: 'FRAME_SNAP_RESULT', reply }).catch(() => {});
    return reply;
  },

  FRAME_SCREENSHOT_CREATE: async (msg) => {
    if (typeof msg.tabId !== 'number' || !Number.isInteger(msg.tabId) || msg.tabId < 0) {
      return fail('invalid-request', 'The screenshot request has no valid tab.');
    }
    return createFrameArtifactFromScreenshot(msg.tabId, {
      ...(typeof msg.title === 'string' ? { title: msg.title } : {}),
      ...(msg.meta ? { meta: msg.meta } : {}),
    });
  },

  FRAME_ARTIFACT_DELETE: async (msg): Promise<Failure | { ok: true; entry: KnowledgeEntry }> => {
    const settings = await loadSettings();
    const updated = typeof msg.videoId === 'string' && await editVideo(msg.videoId, async () => {
      const entry = await getEntry(msg.videoId);
      if (!entry?.frameArtifacts?.some(a => a.id === msg.artifactId)) return null;
      const next: KnowledgeEntry = {
        ...entry,
        frameArtifacts: removeFrameArtifact(entry.frameArtifacts, msg.artifactId),
        updatedAt: Date.now(),
      };
      await saveEntry(next);
      await deleteFrameThumb(msg.artifactId).catch(() => {});
      return next;
    });
    if (!updated) return fail('not-found', 'That frame is no longer in the Library.');
    const mode = settings.framePhotoSyncMode ?? 'off';
    if ((mode === 'r2' || mode === 'both') && isRagConfigured(settings)) {
      void deleteFramePhotoFromR2(settings.ragEndpointUrl, ragAuthFrom(settings), msg.videoId, msg.artifactId);
    }
    if ((mode === 'github' || mode === 'both') && settings.githubRepo.trim() && settings.githubToken.trim()) {
      void deleteFramePhotoFromGithub(settings, msg.videoId, msg.artifactId);
    }
    return { ok: true, entry: updated };
  },

  FRAME_PHOTO_FETCH: async (msg) => {
    if (typeof msg.videoId !== 'string' || typeof msg.artifactId !== 'string' || !msg.videoId || !msg.artifactId) {
      return { ok: false, dataUrl: null as string | null };
    }
    const local = await getFrameThumb(msg.artifactId).catch(() => null);
    if (local) return { ok: true, dataUrl: local, source: 'local' as const };

    const settings = await loadSettings();
    const mode = settings.framePhotoSyncMode ?? 'off';
    if (mode === 'off') return { ok: false, dataUrl: null as string | null };

    if ((mode === 'r2' || mode === 'both') && isRagConfigured(settings)) {
      const r2Url = await fetchFramePhotoFromR2(
        settings.ragEndpointUrl,
        ragAuthFrom(settings),
        msg.videoId,
        msg.artifactId
      ).catch(() => null);
      if (r2Url) {
        await saveFrameThumb(msg.artifactId, r2Url).catch(() => {});
        return { ok: true, dataUrl: r2Url, source: 'r2' as const };
      }
    }

    if ((mode === 'github' || mode === 'both') && settings.githubRepo.trim()) {
      const ghUrl = await fetchFramePhotoFromGithub(settings, msg.videoId, msg.artifactId).catch(() => null);
      if (ghUrl) {
        await saveFrameThumb(msg.artifactId, ghUrl).catch(() => {});
        return { ok: true, dataUrl: ghUrl, source: 'github' as const };
      }
    }

    return { ok: false, dataUrl: null as string | null };
  },

  FRAME_PHOTOS_BACKFILL: async () => {
    const settings = await loadSettings();
    const mode = settings.framePhotoSyncMode ?? 'off';
    if (mode === 'off') {
      return { ok: false, error: 'Pick Cloudflare R2, GitHub, or Both in Frame photo sync first.' };
    }
    const entries = await getAllEntries();
    let totalLocal = 0;
    let uploadedR2 = 0;
    let uploadedGithub = 0;
    for (const entry of entries) {
      if (entry.trashedAt) continue;
      for (const art of entry.frameArtifacts ?? []) {
        const dataUrl = await getFrameThumb(art.id).catch(() => null);
        if (!dataUrl) continue;
        totalLocal += 1;
        if ((mode === 'r2' || mode === 'both') && isRagConfigured(settings)) {
          const r = await uploadFramePhotoToR2(
            settings.ragEndpointUrl,
            ragAuthFrom(settings),
            entry.videoId,
            art.id,
            dataUrl
          ).catch(() => ({ ok: false }));
          if (r.ok) uploadedR2 += 1;
        }
        if ((mode === 'github' || mode === 'both') && settings.githubRepo.trim() && settings.githubToken.trim()) {
          const g = await uploadFramePhotoToGithub(settings, entry.videoId, art.id, dataUrl).catch(() => ({ ok: false }));
          if (g.ok) uploadedGithub += 1;
        }
      }
    }
    addActivityLog(
      'system',
      'success',
      `Synced ${totalLocal} local frame photo(s) (R2: ${uploadedR2}, GitHub: ${uploadedGithub})`
    );
    return { ok: true, totalLocal, uploadedR2, uploadedGithub };
  },

  FRAME_ARTIFACT_TO_MERMAID: async (msg) => {
    const entry = typeof msg.videoId === 'string' ? await getEntry(msg.videoId) : null;
    const artifacts = entry?.frameArtifacts ?? [];
    const idx = artifacts.findIndex((a) => a.id === msg.artifactId);
    if (!entry || entry.trashedAt || idx < 0) {
      return { ok: false, error: 'Saved frame not found in Library.' };
    }
    const target = artifacts[idx]!;
    const sourceText = (target.text || target.summary || '').trim();
    if (!sourceText) {
      return { ok: false, error: 'Frame has no OCR text or summary to convert.' };
    }
    const settings = await loadSettings();
    const prompt = [
      'Convert the slide/diagram notes below into a clean, concise Mermaid flowchart starting with "graph LR" or "flowchart TD".',
      'Use short readable node labels (2-5 words each) and 3-8 nodes connected with "-->".',
      'Output ONLY the Mermaid diagram, with no prose and no markdown fences.',
      '',
      `Video: ${entry.title}`,
      `Slide summary: ${target.summary || 'Slide'}`,
      'Content:',
      sourceText.slice(0, 2800),
    ].join('\n');
    const { text: raw, label } = await runAi(settings, prompt, false, 'any', undefined, 'diagramSvg');
    const fenced = raw.match(/```(?:mermaid)?\s*([\s\S]*?)\s*```/i);
    const cleaned = (fenced?.[1] ?? raw).trim();
    if (!/^(graph|flowchart)\s+(LR|TD|TB)\b/i.test(cleaned)) {
      return {
        ok: false,
        error: 'AI did not return a valid Mermaid flowchart (graph LR / flowchart TD). Try again or check your Diagram SVG route.',
      };
    }
    const nextArt: FrameArtifact = {
      ...target,
      kind: 'diagram',
      text: cleaned,
    };
    const updated = await editVideo(msg.videoId, async () => {
      const current = await getEntry(msg.videoId);
      if (!current || current.trashedAt || current.savedAt !== entry.savedAt) return null;
      const frames = [...(current.frameArtifacts ?? [])];
      const index = frames.findIndex(frame => frame.id === target.id);
      const frame = frames[index];
      if (!frame || frame.createdAt !== target.createdAt || frame.timeSec !== target.timeSec ||
          frame.kind !== target.kind || frame.text !== target.text || frame.summary !== target.summary) return null;
      frames[index] = nextArt;
      const next = { ...current, frameArtifacts: frames, updatedAt: Date.now() };
      await saveEntry(next, settings);
      return next;
    });
    if (!updated) return { ok: false, error: 'The saved frame changed or was removed. Reload before converting.' };
    addActivityLog('ai', 'success', `Generated Mermaid diagram for frame (${label})`, entry.videoId);
    return { ok: true, artifact: nextArt, entry: updated, model: label };
  },
} satisfies PartialHandlerRegistry;
