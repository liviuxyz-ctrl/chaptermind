import { normalizePlaybackRate } from '../../shared/pace';
import { noteExtensionRate } from '../../shared/plan-playback';
import { syncCrispVoice } from '../voice-enhancer';
import { inSilenceBoost, planState, setPlanState, setSilenceBaseRate, settings, state } from '../state';
import { getVideoElement } from '../page';
import { broadcastStateToPanel } from '../runtime';
import { renderInPageStrip } from '../hud/strip';

/**
 * The viewer's explicit speed choice (panel / strip speed controls). Not noted as an extension
 * write, so the `ratechange` listener records it as the viewer's own speed.
 */
export function setPlaybackRate(rate: number) {
  const clamped = normalizePlaybackRate(rate);
  setPlanState({ ...planState, lastExtensionRate: null });
  if (!inSilenceBoost) {
    setSilenceBaseRate(clamped);
  }
  const video = getVideoElement();
  if (video) {
    video.playbackRate = clamped;
    syncCrispVoice(video, Boolean(settings.crispVoiceEnabled), clamped);
  }
  state.playbackRate = clamped;
  renderInPageStrip();
  broadcastStateToPanel(true);
}

/**
 * Automation speed writes (Focus spans, Silence Boost, pace modes) go through here so the
 * `ratechange` listener does not mistake them for the viewer's own choice (#20 / G-7).
 */
export function writeAutomationRate(video: HTMLVideoElement, rate: number) {
  setPlanState(noteExtensionRate(planState, rate));
  video.playbackRate = rate;
  syncCrispVoice(video, Boolean(settings.crispVoiceEnabled), rate);
  state.playbackRate = rate;
}

/**
 * Pace writes (speaker auto-pace on load, window / chapter pace). Decision: a pace mode the viewer
 * turned on is the extension's automation, not a speed the viewer picked, so its writes go through
 * writeAutomationRate. `userBaseRate` (what Focus restores) therefore stays the viewer's own speed,
 * and a pace write during a Focus span is never read as a viewer override. The viewer's base rate
 * changes only on a change the extension did not make: YouTube's own speed menu / keys, or the
 * panel / strip explicit speed controls (setPlaybackRate), which are viewer choices.
 */
export function writePaceRate(video: HTMLVideoElement, rate: number) {
  writeAutomationRate(video, rate);
  if (!inSilenceBoost) setSilenceBaseRate(rate);
  renderInPageStrip();
  broadcastStateToPanel(true);
}
