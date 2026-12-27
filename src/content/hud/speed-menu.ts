import type { Chapter, PaceMode } from '../../shared/types';
import {
  estimateChapterPace,
  estimateLocalPace,
  estimateSpeakerPace,
  normalizePlaybackRate,
} from '../../shared/pace';
import { buildSpeedMenu, isSpeakerPaceApplied, type SpeedItemId } from '../strip-ui';
import { syncCrispVoice } from '../voice-enhancer';
import { getEffectivePaceMode, setSettings, settings, state } from '../state';
import { getVideoElement } from '../page';
import { setPlaybackRate } from '../playback/rates';
import { syncSilenceBoostLoop } from '../playback/silence-boost';
import { maybeApplyDynamicPace } from '../playback/pace';
import { addStripMenuItem } from './strip-menu';
import { saveStripSettings } from './strip';

export interface BuildSpeedMenuOptions {
  /** Custom closer invoked before the item action runs (defaults to the #below strip menu closer). */
  onClose?: () => void;
}

export function buildSpeedMenuContent(
  menu: HTMLElement,
  chapters: Chapter[],
  currentRate: number,
  options?: BuildSpeedMenuOptions
) {
  const pace = estimateSpeakerPace(state.transcript, state.sponsorSegments, settings.targetWpm ?? 185);
  const paceMode = getEffectivePaceMode();
  const winSec = Math.min(180, Math.max(15, settings.dynamicWindowSec ?? 60));
  const localPace = estimateLocalPace(
    state.transcript,
    state.sponsorSegments,
    state.currentTimeSec,
    settings.targetWpm ?? 185,
    2.25,
    Math.round(winSec / 3),
    Math.round((winSec * 2) / 3)
  );
  const chPace = estimateChapterPace(
    state.transcript,
    state.sponsorSegments,
    chapters,
    state.currentTimeSec,
    settings.targetWpm ?? 185
  );
  const items = buildSpeedMenu({
    currentRate,
    speaker: pace ? { recommendedRate: pace.recommendedRate, wpm: pace.wpm } : null,
    paceMode,
    windowSec: winSec,
    windowRate: paceMode === 'window' ? currentRate : (localPace?.recommendedRate ?? currentRate),
    chapterRate: paceMode === 'chapter' ? currentRate : (chPace?.recommendedRate ?? currentRate),
    silenceBoostRate: normalizePlaybackRate(settings.silenceBoostRate ?? 2.5, 1.5, 3.0),
    crispOn: Boolean(settings.crispVoiceEnabled),
  });

  const actions: Record<SpeedItemId, () => void> = {
    speaker: () => {
      if (!pace) {
        setPlaybackRate(currentRate > 1.05 ? 1.0 : 1.5);
        return;
      }
      const target = isSpeakerPaceApplied(currentRate, pace.recommendedRate) ? 1.0 : pace.recommendedRate;
      if (settings.dynamicPaceEnabled) {
        setSettings({ ...settings, dynamicPaceEnabled: false });
        void saveStripSettings({ dynamicPaceEnabled: false });
      }
      setPlaybackRate(target);
    },
    window: () => {
      const nextMode: PaceMode = paceMode === 'window' ? 'off' : 'window';
      setSettings({ ...settings, paceMode: nextMode, dynamicPaceEnabled: nextMode === 'window' });
      syncSilenceBoostLoop();
      if (nextMode === 'window') maybeApplyDynamicPace(getVideoElement(), true);
      void saveStripSettings({ paceMode: nextMode, dynamicPaceEnabled: nextMode === 'window' });
    },
    chapter: () => {
      const nextMode: PaceMode = paceMode === 'chapter' ? 'off' : 'chapter';
      setSettings({ ...settings, paceMode: nextMode, dynamicPaceEnabled: false });
      syncSilenceBoostLoop();
      if (nextMode === 'chapter') maybeApplyDynamicPace(getVideoElement(), true);
      void saveStripSettings({ paceMode: nextMode, dynamicPaceEnabled: false });
    },
    silence: () => {
      const nextMode: PaceMode = paceMode === 'silence' ? 'off' : 'silence';
      setSettings({ ...settings, paceMode: nextMode, dynamicPaceEnabled: false });
      syncSilenceBoostLoop();
      void saveStripSettings({ paceMode: nextMode, dynamicPaceEnabled: false });
    },
    crisp: () => {
      const nextEnabled = !settings.crispVoiceEnabled;
      const video = getVideoElement();
      syncCrispVoice(video, nextEnabled, video?.playbackRate ?? state.playbackRate ?? 1);
      void saveStripSettings({ crispVoiceEnabled: nextEnabled });
    },
  };

  for (const item of items) {
    if (item.id === 'crisp') {
      const sep = document.createElement('div');
      sep.className = 'cm-menu-sep';
      sep.setAttribute('role', 'separator');
      menu.appendChild(sep);
    }
    addStripMenuItem(
      menu,
      `speed:${item.id}`,
      item.label,
      item.role,
      item.checked,
      actions[item.id],
      options?.onClose
    );
  }
}
