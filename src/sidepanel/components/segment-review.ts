import type { ExtensionSettings, SponsorSegment } from '../../shared/types';
import { isEphemeralEntry } from '../../shared/ephemeral-analysis';
import { hasLibraryReview } from '../../shared/deep-scan';
import { formatTimestamp } from '../../shared/chapters';
import { CATEGORY_COLORS, CATEGORY_LABELS } from '../../shared/sponsorblock';
import { segmentCoverage, segmentPolicy, type SegmentPolicy } from '../../shared/segment-policy';
import { preserveFocus } from '../dom-utils';
import { settings, activeTabId, videoState } from '../store';
import { sendMessage, sendTabMessage } from '../messaging';
import { S } from '../strings';
import { button } from './button';
import { showBanner, showErrorBanner, hideBanner } from './banner';
import { bindHoverFramePreview, hideFramePreview } from './frame-preview';
import { emptyState } from './empty-state';

type Refresh = () => void;
type Seek = (seconds: number, action?: { reason?: string; segmentUuid?: string; preview?: string }) => Promise<void>;
const sourceNames = { sponsorblock: 'SponsorBlock', ai: 'AI', heatmap: 'Replay hint' };
const actionsByPolicy: Record<SegmentPolicy, string> = {
  skip: 'Auto-skip', mute: 'Mute', show: 'Suggest', ignore: 'Off',
  protected: 'Pinned', keep: 'Keep', excluded: 'Off', marker: 'Marker',
};
let savingFiller = false;
const pendingVideos = new Set<string>();

export function syncFillerControls() {
  const enabled = settings.categoryRules.filler === 'skip';
  for (const id of ['quick-autoskip-fluff-toggle', 'set-ai-skip']) {
    const input = document.getElementById(id) as HTMLInputElement | null;
    if (!input) continue;
    input.checked = enabled;
    input.disabled = savingFiller || !settings.sponsorBlockEnabled;
    input.title = settings.sponsorBlockEnabled ? '' : 'Turn on SponsorBlock and segment suggestions first.';
  }
  const rule = document.getElementById('rule-filler') as HTMLSelectElement | null;
  if (rule) rule.value = settings.categoryRules.filler;
}

export function bindFillerControls(save: (patch: Partial<ExtensionSettings>) => Promise<void>, refresh: Refresh) {
  for (const id of ['quick-autoskip-fluff-toggle', 'set-ai-skip']) {
    document.getElementById(id)?.addEventListener('change', async (event) => {
      if (savingFiller || !settings.sponsorBlockEnabled) return;
      const on = (event.currentTarget as HTMLInputElement).checked;
      savingFiller = true;
      try {
        await save({ categoryRules: { ...settings.categoryRules, filler: on ? 'skip' : 'show' } });
        showBanner(on ? S.fluffOn : S.fluffOff, 'info');
      } catch (error) {
        showErrorBanner(error, S.saveFailed);
      } finally {
        savingFiller = false;
        refresh();
      }
    });
  }
}

/** Serialize user actions per video; the background broadcasts only committed scan changes. */
async function editScan(videoId: string, refresh: Refresh, run: () => Promise<void>) {
  if (pendingVideos.has(videoId)) return;
  pendingVideos.add(videoId);
  try {
    await run();
  } catch (error) {
    if (videoState?.meta?.videoId === videoId) showErrorBanner(error, 'Could not update these segments');
  } finally {
    pendingVideos.delete(videoId);
    if (videoState?.meta?.videoId === videoId) refresh();
  }
}

async function saveScan(videoId: string, segments: SponsorSegment[], draftId?: string) {
  if (videoState?.meta?.videoId !== videoId) return;
  const entry = videoState.kbEntry;
  const expected = videoState.deepScanSaved ? videoState.aiSponsors
    : entry && !isEphemeralEntry(entry) ? entry.aiSponsors ?? [] : [];
  const saved = await sendMessage<{ segments: SponsorSegment[] }>({
    type: 'DEEP_SCAN_SAVE', videoId, segments, draftId, expected,
  });
  if (videoState?.meta?.videoId !== videoId) return;
  if (draftId && videoState.deepScanDraft?.id === draftId) delete videoState.deepScanDraft;
  videoState.aiSponsors = saved.segments;
  videoState.deepScanSaved = true;
}

async function editDraft(videoId: string, draftId: string, action: 'dismiss' | { uuid: string; disabled: boolean }) {
  const tabId = activeTabId;
  if (!tabId || videoState?.meta?.videoId !== videoId || videoState.deepScanDraft?.id !== draftId) return;
  const result = await sendTabMessage<{ ok: boolean }>(tabId, {
    type: 'EDIT_DEEP_SCAN', videoId, draftId, action,
  });
  if (tabId !== activeTabId || videoState?.meta?.videoId !== videoId) return;
  if (!result?.ok) throw new Error(S.reconnect);
  if (action === 'dismiss') {
    if (videoState.deepScanDraft?.id === draftId) delete videoState.deepScanDraft;
    showBanner(S.deepScanDismissedToast, 'info');
  } else if (videoState.deepScanDraft?.id === draftId) {
    const segment = videoState.deepScanDraft.segments.find(s => s.uuid === action.uuid);
    if (segment) segment.disabled = action.disabled;
  }
}

function renderScanBar(review: HTMLElement, refresh: Refresh) {
  review.replaceChildren();
  const draft = videoState?.deepScanDraft;
  const segments = draft?.segments ?? videoState?.aiSponsors ?? [];
  if (draft && document.querySelector('#banner .banner-text')?.textContent === S.deepScanDismissedToast) hideBanner();
  const videoId = videoState?.meta?.videoId;
  if (!videoId || !videoState) return;
  const libraryOnly = !draft && !videoState.deepScanSaved && hasLibraryReview(videoState);
  if (!draft && !videoState.deepScanSaved && !libraryOnly) return;
  const kept = !draft;
  const included = segments.filter((seg) => !seg.disabled).length;
  const bar = document.createElement('div');
  bar.className = 'deep-scan-persist-bar ' + (kept ? 'is-saved' : 'is-draft');
  const info = document.createElement('span');
  info.className = 'deep-scan-persist-text';
  if (libraryOnly) {
    info.textContent = `Kept in Library · ${included}/${segments.length} included`;
    bar.append(info);
    review.appendChild(bar);
    return;
  }
  info.textContent = kept ? S.deepScanSavedHint(included, segments.length) : S.deepScanUnsavedHint(included, segments.length);
  const action = button({
    label: kept ? S.deepScanClearBtn : S.deepScanKeepBtn,
    variant: kept ? 'secondary' : 'primary',
    icon: kept ? undefined : 'check',
    focusKey: 'deepscan:persist',
    disabled: pendingVideos.has(videoId),
    title: kept ? 'Remove this saved scan and return to the original analysis' : 'Keep included and excluded ranges for this video',
    onClick: () => void editScan(videoId, refresh, async () => {
      if (kept) {
        const res = await sendMessage<{ segments: SponsorSegment[] }>({
          type: 'DEEP_SCAN_CLEAR', videoId, expected: segments,
        });
        if (videoState?.meta?.videoId !== videoId) return;
        videoState.deepScanSaved = false;
        videoState.aiSponsors = res.segments;
        if (videoState.kbEntry && !isEphemeralEntry(videoState.kbEntry)) {
          videoState.kbEntry = { ...videoState.kbEntry, aiSponsors: res.segments };
        }
        showBanner(S.deepScanClearedToast, 'info');
      } else {
        await saveScan(videoId, segments, draft.id);
        if (videoState?.meta?.videoId === videoId) showBanner(S.deepScanSavedToast(included), 'success');
      }
    }),
  });
  bar.append(info);
  if (draft) {
    const detail = document.createElement('span');
    detail.className = 'scan-draft-note';
    detail.textContent = videoState.deepScanSaved || hasLibraryReview(videoState)
      ? 'Your kept scan stays active until you replace it.'
      : 'Playback stays the same until you keep this scan.';
    const dismiss = button({
      label: 'Dismiss', variant: 'secondary', focusKey: 'deepscan:dismiss',
      title: 'Discard this review and keep your current ranges',
      disabled: pendingVideos.has(videoId),
      onClick: () => void editScan(videoId, refresh, () => editDraft(videoId, draft.id, 'dismiss')),
    });
    bar.append(detail, dismiss);
  }
  bar.append(action);
  review.appendChild(bar);
}

export function renderSegmentReview(active: SponsorSegment[], seconds: number, seek: Seek, refresh: Refresh) {
  const draft = videoState?.deepScanDraft;
  const segments = draft
    ? [...active.filter(s => s.source !== 'ai'), ...draft.segments].sort((a,b) => a.startTime - b.startTime)
    : active;
  if (draft) seconds = segmentCoverage(segments, videoState?.meta?.durationSec ?? 0);
  const count = document.getElementById('sb-summary-text')!;
  count.textContent = String(segments.length);
  const bySource = (['sponsorblock', 'ai', 'heatmap'] as const).flatMap(source => {
    const n = segments.filter((s) => s.source === source).length;
    return n ? [`${n} ${sourceNames[source]}${draft && source === 'ai' ? ' proposed' : ''}`] : [];
  });
  const breakdown = document.getElementById('skips-breakdown')!;
  breakdown.textContent = segments.length ? [...bySource, formatTimestamp(seconds)].join(' · ') : '';
  breakdown.title = draft
    ? 'Proposed ranges by source and combined time if kept'
    : 'Total ranges by source and combined time of included ranges';
  const hint = document.getElementById('scan-hint')!;
  hint.textContent = !settings.sponsorBlockEnabled
    ? 'Automatic actions are off. Enable SponsorBlock and segment suggestions in Now settings.'
    : settings.categoryRules.filler === 'skip'
      ? 'Only ranges marked Auto-skip are skipped. Undo with Alt+Z.'
      : 'Review each AI suggestion. SponsorBlock uses your separate category rules.';
  const review = document.getElementById('scan-review')!;
  preserveFocus(review, () => renderScanBar(review, refresh));
  const list = document.getElementById('segments-list')!;
  preserveFocus(list, () => {
    list.replaceChildren();
    if (!segments.length) {
      list.removeAttribute('role');
      list.appendChild(emptyState({
        title: S.segmentsNone,
        body: videoState?.transcript.length
          ? 'Use Deep Scan to check the transcript with your AI provider.'
          : 'Deep Scan needs a transcript. Check the Transcript tab for captions.',
        compact: true,
      }));
      return;
    }
    list.setAttribute('role', 'list');
    for (const segment of segments) list.appendChild(renderSegmentRow(segment, seek, refresh,
      segment.source === 'ai' ? draft?.id : undefined));
  });
}

/** Past ranges still offer Preview. Skipping can only ever move the player forward. */
export function syncSkipTargets(time: number) {
  document.querySelectorAll<HTMLButtonElement>('#segments-list .seg-skip').forEach(button => {
    const end = Number(button.closest<HTMLElement>('.seg-row')?.dataset.end);
    if (button.disabled !== (time >= end - 0.25)) button.disabled = time >= end - 0.25;
  });
}

function segmentSnippet(seg: SponsorSegment): string {
  if (!videoState?.transcript?.length) return '';
  const winStart = Math.max(0, seg.startTime - 1);
  const winEnd = Math.max(seg.endTime + 1, seg.startTime + 8);
  const cues = videoState.transcript;
  const text = cues
    .filter((c, idx) => {
      const nextStart = cues[idx + 1]?.startSec;
      const cueEnd =
        c.durationSec && c.durationSec > 0
          ? c.startSec + c.durationSec
          : nextStart !== undefined
            ? nextStart
            : c.startSec + 8;
      return cueEnd > winStart && c.startSec < winEnd;
    })
    .map((c) => c.text.trim())
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ');
  if (!text) return '';
  return text.length > 160 ? `“${text.slice(0, 157).trim()}…”` : `“${text}”`;
}

function renderSegmentRow(seg: SponsorSegment, seekVideo: Seek, refresh: Refresh, draftId?: string): HTMLElement {
  const card = document.createElement('div');
  card.dataset.end = String(seg.endTime);
  card.className = `item-card seg-row${seg.disabled ? ' is-disabled' : ''}`;
  card.setAttribute('role', 'listitem');
  const label = CATEGORY_LABELS[seg.category] || seg.category;

  const seek = document.createElement('button');
  seek.type = 'button';
  seek.className = 'ch-seek';
  seek.dataset.focusKey = `seg:${seg.uuid}:seek`;
  const dot = document.createElement('span');
  dot.className = 'seg-dot';
  dot.style.background = CATEGORY_COLORS[seg.category] || '#00d400';
  dot.setAttribute('aria-hidden', 'true');
  const ts = document.createElement('span');
  ts.className = 'ts-badge';
  ts.textContent = `${formatTimestamp(seg.startTime)}–${formatTimestamp(seg.endTime)}`;
  const text = document.createElement('span');
  text.className = 'ch-text';
  const title = document.createElement('span');
  title.className = 'item-title';
  title.textContent = label;
  text.appendChild(title);
  const snippet = segmentSnippet(seg);
  if (seg.description || snippet) {
    const sub = document.createElement('span');
    sub.className = 'item-sub';
    sub.textContent = seg.description && snippet ? `${seg.description} — ${snippet}` : seg.description || snippet;
    text.appendChild(sub);
  }
  const source = document.createElement('span');
  source.className = 'seg-source seg-' + seg.source;
  source.textContent = sourceNames[seg.source];
  seek.append(dot, ts, text, source);
  seek.setAttribute('aria-label', `Preview from ${formatTimestamp(seg.startTime)}: ${label}`);
  seek.addEventListener('click', () => {
    hideFramePreview();
    void seekVideo(seg.startTime, { preview: seg.uuid });
  });
  bindHoverFramePreview(seek, () => ({
    spec: videoState?.storyboardSpec,
    durationSec: videoState?.meta?.durationSec ?? 0,
    timeSec: seg.startTime + Math.min(3, Math.max(0, Math.floor((seg.endTime - seg.startTime) / 3))),
    caption: label,
  }));

  const actions = document.createElement('div');
  actions.className = 'ch-actions';
  const videoId = videoState!.meta!.videoId;
  const mode = segmentPolicy(seg, settings, videoState?.protectedSpans ?? []);
  const status = document.createElement('span');
  status.className = 'seg-policy';
  status.textContent = draftId && !seg.disabled ? 'In review' : actionsByPolicy[mode];
  const toggle = button({
    label: seg.disabled ? 'Excluded' : 'Included',
    icon: seg.disabled ? undefined : 'check',
    className: 'seg-include',
    variant: 'secondary',
    pressed: !seg.disabled,
    disabled: pendingVideos.has(videoId),
    focusKey: `seg:${seg.uuid}:toggle`,
    title: seg.disabled ? 'Include this range' : 'Exclude this range from suggestions and automatic actions',
    onClick: () => void editScan(videoId, refresh, async () => {
      if (videoState?.meta?.videoId !== videoId || !activeTabId) return;
      const disabled = !seg.disabled;
      if (draftId) {
        await editDraft(videoId, draftId, { uuid: seg.uuid, disabled });
      } else if (seg.source === 'ai' && (videoState.deepScanSaved || hasLibraryReview(videoState))) {
        await saveScan(videoId, videoState.aiSponsors.map(s => s.uuid === seg.uuid ? { ...s, disabled } : s));
        if (document.querySelector('#banner.success') && videoState?.meta?.videoId === videoId) hideBanner();
      } else {
        const result = await sendTabMessage<{ ok: boolean }>(activeTabId, {
          type: 'TOGGLE_SEGMENT_DISABLED', videoId, uuid: seg.uuid, disabled,
        });
        if (!result?.ok) throw new Error(S.reconnect);
        seg.disabled = disabled;
      }
    }),
  });
  toggle.setAttribute('aria-label', `Include ${label} at ${formatTimestamp(seg.startTime)}`);
  if (seg.source !== 'heatmap' && mode !== 'marker') actions.append(toggle);
  actions.append(status, button({
    label: 'Preview',
    variant: 'secondary',
    className: 'seg-preview',
    title: `Go to ${formatTimestamp(seg.startTime)} and temporarily pause skipping`,
    focusKey: `seg:${seg.uuid}:preview`,
    onClick: () => {
      hideFramePreview();
      void seekVideo(seg.startTime, { preview: seg.uuid });
    },
  }));
  if (seg.endTime > seg.startTime && seg.actionType !== 'poi') {
    actions.append(button({
      label: 'Skip now',
      className: 'seg-skip',
      disabled: (videoState?.currentTimeSec ?? 0) >= seg.endTime - 0.25,
      variant: 'primary',
      title: S.segJumpPast(formatTimestamp(seg.endTime)),
      focusKey: `seg:${seg.uuid}:jump`,
      onClick: () => {
        if (!videoState || videoState.currentTimeSec >= seg.endTime - 0.25) return;
        hideFramePreview();
        void seekVideo(seg.endTime, { reason: `Skipped ${label}`, segmentUuid: seg.uuid });
      },
    }));
  }
  card.append(seek, actions);
  return card;
}
