/**
 * Frame -> Artifact (v0.4 Phase 5, preview behind `frameArtifactsEnabled`, off by default).
 * FRAME_ARTIFACT_CREATE sends one captured frame to the user's own search-index Worker
 * (POST /frame-artifact), stores the returned text on the video's Library entry and lets the
 * normal save path re-index it. The image is never stored. Extension pages only (sender-policy).
 */

import type { KnowledgeEntry } from '../../shared/types';
import { getEntry } from '../../shared/kb-storage';
import { isRagConfigured } from '../../shared/kb-rag-sync';
import { RagPermissionError, extractFrameArtifact } from '../../shared/rag-client';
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
import { deleteFrameThumb, saveFrameThumb } from '../../shared/frame-thumbs';
import { addActivityLog } from '../services/logs';
import { runAi } from '../services/ai';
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
      reply = await extractFrameArtifact(settings.ragEndpointUrl, ragAuthFrom(settings), {
        videoId: msg.videoId,
        timeSec,
        dataUrl: msg.dataUrl,
        title,
      });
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
  // Re-read: the entry may have changed while the vision model was working.
  const base = (await getEntry(msg.videoId)) ?? minimalEntry(msg, now);
  if (!base) return fail('not-in-library', FRAME_MESSAGES.notInLibrary);
  const entry: KnowledgeEntry = {
    ...base,
    frameArtifacts: addFrameArtifact(base.frameArtifacts, artifact, FRAME_ARTIFACTS_PER_VIDEO),
    updatedAt: now,
  };
  // saveEntry queues the re-index: the artifact becomes a 'frame' chunk (src/shared/chunker.ts).
  await saveEntry(entry, settings);
  // Save the captured photo locally in IndexedDB only (never stored on KnowledgeEntry / D1 / GitHub).
  await saveFrameThumb(artifact.id, msg.dataUrl).catch(() => {});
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
    const entry = typeof msg.videoId === 'string' ? await getEntry(msg.videoId) : null;
    if (!entry || !(entry.frameArtifacts ?? []).some((a) => a.id === msg.artifactId)) {
      return fail('not-found', 'That frame is no longer in the Library.');
    }
    const updated: KnowledgeEntry = {
      ...entry,
      frameArtifacts: removeFrameArtifact(entry.frameArtifacts, msg.artifactId),
      updatedAt: Date.now(),
    };
    await saveEntry(updated);
    await deleteFrameThumb(msg.artifactId).catch(() => {});
    return { ok: true, entry: updated };
  },
} satisfies PartialHandlerRegistry;
