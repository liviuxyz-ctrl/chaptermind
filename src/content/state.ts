import type {
  ActiveVideoState,
  Chapter,
  ExtensionSettings,
  PaceMode,
  SponsorSegment,
} from '../shared/types';
import { DEFAULT_SETTINGS } from '../shared/types';
import { SkipHistory } from '../shared/skip-history';
import type { WatchPlan } from '../shared/watch-plan';
import { createPlanPlaybackState, type PlanPlaybackState } from '../shared/plan-playback';
import type { ProtectedSpan } from '../shared/protected-spans';
import { extractSponsorBlockChapters } from '../shared/sponsorblock';
import { mergeChapters } from '../shared/chapters';

// Shared mutable state of the isolated-world content script (video context, settings, plan,
// skip history, protected spans, rate bookkeeping). Objects and Sets are mutated in place;
// reassigned bindings are exported read-only (live bindings) and written through the setters below.
// State used by one module only stays in that module.

export const state: ActiveVideoState = {
  meta: null,
  currentTimeSec: 0,
  paused: true,
  youtubeChapters: [],
  sponsorSegments: [],
  aiSponsors: [],
  transcript: [],
  transcriptStatus: 'idle',
  kbEntry: null,
};

export let settings: ExtensionSettings = { ...DEFAULT_SETTINGS };
export let currentVideoId: string | null = null;
export const skippedOrHandledUuids = new Set<string>();
export const suggestedUuids = new Set<string>();
export const undoneUuids = new Set<string>();
export const skippedChapterIds = new Set<string>();
export const undoneChapterIds = new Set<string>();
// Plan segments whose suggested skip the viewer undid (or kept) this session: never suggested again.
export const undonePlanSegmentIds = new Set<string>();
export const skipHistory = new SkipHistory();
export let activeWatchPlan: WatchPlan | null = null;
// #20: focus / normal / Skip? playback state machine (src/shared/plan-playback.ts).
export let planState: PlanPlaybackState = createPlanPlaybackState(1);
// #21: spans the viewer pinned for the current video (from the service worker's store).
export let protectedSpans: ProtectedSpan[] = [];
export let activeMutedUuid: string | null = null;
export let silenceBaseRate = 1.0;
export let silenceStartedAt: number | null = null;
export let inSilenceBoost = false;
// #3: the viewer picked a speed during a boost; do not boost again until sound returns.
export let silenceHoldUntilSound = false;

export const IS_HEADLESS_TAB = new URLSearchParams(window.location.search).get('cm_headless') === '1';

export function setSettings(next: ExtensionSettings) {
  settings = next;
}

// Preview only masks automatic actions while the viewer is within this exact range.
// It never changes category rules, the saved scan or the undo stack.
let previewRange: Pick<SponsorSegment, 'startTime' | 'endTime'> | null = null;

export function setPreviewRange(segment: SponsorSegment | null) {
  previewRange = segment;
}

export function previewingAt(time: number): boolean {
  if (previewRange && (time < previewRange.startTime - 0.1 || time >= previewRange.endTime)) {
    previewRange = null;
  }
  return previewRange !== null;
}

export function setCurrentVideoId(next: string | null) {
  if (currentVideoId !== next) setPreviewRange(null);
  currentVideoId = next;
}

export function setActiveWatchPlan(next: WatchPlan | null) {
  activeWatchPlan = next;
}

export function setPlanState(next: PlanPlaybackState) {
  planState = next;
}

export function setProtectedSpans(next: ProtectedSpan[]) {
  protectedSpans = next;
}

export function setActiveMutedUuid(next: string | null) {
  activeMutedUuid = next;
}

export function setSilenceBaseRate(next: number) {
  silenceBaseRate = next;
}

export function setSilenceStartedAt(next: number | null) {
  silenceStartedAt = next;
}

export function setInSilenceBoost(next: boolean) {
  inSilenceBoost = next;
}

export function setSilenceHoldUntilSound(next: boolean) {
  silenceHoldUntilSound = next;
}

export function getEffectivePaceMode(): PaceMode {
  if (settings.paceMode && settings.paceMode !== 'off') return settings.paceMode;
  return settings.dynamicPaceEnabled ? 'window' : 'off';
}

export function getEffectiveChapters(): Chapter[] {
  const sbChapters = extractSponsorBlockChapters(
    state.sponsorSegments,
    state.meta?.durationSec ?? 0
  );
  const aiChapters = state.kbEntry?.chapters ?? [];
  return mergeChapters(
    state.youtubeChapters,
    sbChapters,
    aiChapters,
    settings.chapterFilterMode,
    state.meta?.durationSec ?? 0
  );
}

export function getAllSkipSegments(): SponsorSegment[] {
  const hints = settings.heatmapSponsorHintsEnabled !== false ? (state.heatmapSponsorHints ?? []) : [];
  return [...state.sponsorSegments, ...state.aiSponsors, ...hints].sort(
    (a, b) => a.startTime - b.startTime
  );
}
