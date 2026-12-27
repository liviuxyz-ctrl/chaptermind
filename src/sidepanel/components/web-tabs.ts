import type { ExtensionSettings, RuntimeMessage } from '../../shared/types';
import { WEB_APPS, WEB_TAB_ACCESS } from '../../shared/web-tabs';
import { sendMessage } from '../messaging';
import { settings, setSettings, subscribe } from '../store';
import { S } from '../strings';
import { showBanner, showErrorBanner } from './banner';
import { closeOpenMenu } from './menu';
import { bindDisclosure } from './disclosure';

let session: AbortController | null = null;
export const webTabSignal = () => session?.signal;

/** Grant access from this click only. Saving a provider, importing a backup or opening Advanced never opts in. */
export function bindWebTabs() {
  const toggle = document.querySelector<HTMLInputElement>('#set-web-tabs')!;
  const notice = document.getElementById('web-tabs-notice')!;
  const advanced = bindDisclosure(document.querySelector('#ai-advanced > button')!, document.getElementById('web-tabs')!);
  let searchOpened = false;
  document.getElementById('settings-search')?.addEventListener('input', event => {
    const query = (event.target as HTMLInputElement).value.trim();
    if (/\b(web|chatgpt|capture reply)\b/i.test(query) && !advanced.isOpen()) {
      advanced.open();
      searchOpened = true;
    } else if (searchOpened && !query) {
      advanced.close();
      searchOpened = false;
    }
  });
  let busy = false;

  function render() {
    const enabled = settings.webTabsEnabled === true;
    if (enabled) session ??= new AbortController();
    else {
      session?.abort();
      session = null;
      const active = document.activeElement;
      const manual = document.getElementById('manual-paste-box');
      if (active?.closest('[data-web-tab]') || manual?.contains(active)) {
        const inLibrary = active?.closest('#lib-organize-menu');
        closeOpenMenu();
        document.getElementById(inLibrary ? 'lib-organize-btn' : 'now-more-btn')?.focus();
      }
      manual?.classList.add('hidden');
    }
    toggle.checked = enabled;
    toggle.disabled = busy;
    document.getElementById('web-tabs-hint')!.textContent = enabled
      ? 'Send prompts to a browser tab and capture replies. Your API settings stay separate.'
      : 'Off by default. Only direct API actions appear.';
    document.getElementById('web-tab-options')!.hidden = !enabled;
    document.querySelectorAll<HTMLInputElement>('[name="web-app"]').forEach(input => {
      input.checked = input.value === settings.subscriptionProvider;
    });
    document.querySelector<HTMLInputElement>('#set-bridge-pill')!.checked = settings.bridgePillEnabled === true;
    document.querySelector<HTMLInputElement>('#set-autoreturn-bridge')!.checked = settings.autoReturnAfterBridgeCapture === true;
    document.querySelectorAll<HTMLElement>('[data-web-tab]').forEach(item => {
      item.hidden = !enabled;
      if (item instanceof HTMLButtonElement) item.disabled = !enabled;
    });
    // Keep every provider available and put the preferred one first in both keyboard and visual order.
    if (enabled) for (const selector of ['[data-bridge-provider]', '[data-ask-sub]']) {
      const items = Array.from(document.querySelectorAll<HTMLElement>(selector));
      const preferred = items.find(item => (item.dataset.bridgeProvider ?? item.dataset.askSub) === settings.subscriptionProvider);
      if (preferred && preferred !== items[0]) items[0]?.before(preferred);
    }
  }

  subscribe(key => { if (key === 'settings') render(); });
  toggle.addEventListener('change', async () => {
    const enabled = toggle.checked;
    busy = true;
    toggle.disabled = true;
    if (!enabled) {
      session?.abort();
      session = null;
    }
    notice.textContent = '';
    try {
      if (enabled && !(await chrome.permissions.request(WEB_TAB_ACCESS))) {
        notice.textContent = 'Site access was declined. Web tabs are still off.';
        return;
      }
      const result = await sendMessage<{ settings: ExtensionSettings }>({ type: 'SET_WEB_TABS_ENABLED', enabled });
      setSettings(result.settings);
    } catch {
      notice.textContent = 'Could not change web tabs. Check site access and try again.';
    } finally {
      busy = false;
      render();
      toggle.focus({ preventScroll: true });
    }
  });
}

export async function sendToWebTab(message: Extract<RuntimeMessage, { type: 'START_SUBSCRIPTION_BRIDGE' }>) {
  const signal = webTabSignal();
  if (!signal) return;
  try {
    const res = await sendMessage<{ prompt: string; ragUsed?: boolean }>(message);
    if (signal.aborted) return;
    const copied = await navigator.clipboard.writeText(res.prompt).then(() => true, () => false);
    if (signal.aborted) return;
    const name = WEB_APPS[message.provider].name;
    if (settings.bridgePillEnabled) {
      showBanner(message.kind === 'ask_kb' ? S.askBridgeOpened(name, Boolean(res.ragUsed)) : S.bridgeOpened(name), 'success');
    } else {
      showBanner(copied ? `Prompt copied. Paste it in ${name} to review and send it.` : 'Could not copy the prompt.', copied ? 'success' : 'error');
    }
  } catch (err) {
    if (!signal.aborted) showErrorBanner(err, S.bridgeFailed);
  }
}
