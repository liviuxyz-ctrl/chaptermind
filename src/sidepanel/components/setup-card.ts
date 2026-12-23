/** First-run setup card on the Now tab (U-1). */
import { getActiveEntries } from '../../shared/kb-storage';
import {
  DATA_DISCLOSURE,
  SETUP_CARD_DISMISSED_KEY,
  isAiEngineConfigured,
  setupCardState,
} from '../ui-logic';
import { videoState, settings, kbEntries, kbLoaded } from '../store';
import { openAiEngineSettings } from './tab-nav';
import { connectOpenRouterOAuth } from '../tabs/settings';

/** U-1: first-run card closed by the user (persisted under SETUP_CARD_DISMISSED_KEY). */
let setupCardDismissed = false;

/** U-1: let the active video take precedence over onboarding. */
export function renderSetupCard() {
  const card = document.getElementById('setup-card');
  if (!card) return;
  const state = setupCardState({
    engineConfigured: isAiEngineConfigured(settings),
    videoDetected: Boolean(videoState?.meta),
    libraryCount: getActiveEntries(kbEntries).length,
    dismissed: setupCardDismissed || !kbLoaded,
  });
  card.classList.toggle('hidden', !state.visible);
  const connect = document.getElementById('setup-oauth-btn');
  connect?.classList.toggle('hidden', state.engineDone);
  const disclosure = document.getElementById('setup-disclosure');
  if (disclosure && !disclosure.textContent) disclosure.textContent = DATA_DISCLOSURE;
}

async function dismissSetupCard() {
  setupCardDismissed = true;
  renderSetupCard();
  try {
    await chrome.storage.local.set({ [SETUP_CARD_DISMISSED_KEY]: true });
  } catch {
    // Not persisted; the card stays hidden for this panel session.
  }
  // Keep keyboard users in the Now tab rather than losing focus to <body>.
  document.getElementById('tabbtn-watching')?.focus();
}

/** Settings, Advanced: "Show welcome screen again". */
export async function resetSetupCard() {
  setupCardDismissed = false;
  try {
    await chrome.storage.local.remove(SETUP_CARD_DISMISSED_KEY);
  } catch {
    // ignore
  }
  renderSetupCard();
}

export async function loadSetupCardDismissed() {
  try {
    const res = await chrome.storage.local.get(SETUP_CARD_DISMISSED_KEY);
    setupCardDismissed = res?.[SETUP_CARD_DISMISSED_KEY] === true;
  } catch {
    setupCardDismissed = false;
  }
}

export function bindSetupCardEvents() {
  document.getElementById('setup-oauth-btn')?.addEventListener('click', () => {
    void connectOpenRouterOAuth();
  });
  document.getElementById('setup-own-key-btn')?.addEventListener('click', () => {
    openAiEngineSettings();
  });
  document.getElementById('setup-dismiss-btn')?.addEventListener('click', () => {
    void dismissSetupCard();
  });
}
