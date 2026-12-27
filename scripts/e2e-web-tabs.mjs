import assert from 'node:assert/strict';

// Headless Chromium cannot answer the native optional-permission prompt. Simulate only that
// decision in this disposable profile. No host access is granted and no chat site is contacted.
export async function enableWebTabFixture(panel, sw) {
  await panel.click('#tabbtn-settings');
  if (!(await panel.locator('#ai-config-card').evaluate(el => el.open))) await panel.click('#ai-config-card > summary');
  const advanced = panel.locator('#ai-advanced > button');
  assert.equal(await advanced.getAttribute('aria-expanded'), 'false');
  await advanced.click();
  const toggle = panel.locator('#set-web-tabs');
  assert.equal(await toggle.isChecked(), false);
  assert.equal(await panel.locator('#web-tab-options').isVisible(), false);
  const access = {
    origins: ['https://gemini.google.com/*', 'https://chatgpt.com/*', 'https://claude.ai/*'],
    permissions: ['scripting'],
  };
  await panel.evaluate(() => {
    self.originalWebRequest = chrome.permissions.request;
    chrome.permissions.request = async permission => {
      self.requestedWebAccess = permission;
      return false;
    };
  });
  await toggle.click();
  await panel.locator('#web-tabs-notice').filter({ hasText: 'declined' }).waitFor({ timeout: 3000 });
  assert.deepEqual(await panel.evaluate(() => self.requestedWebAccess), access);
  assert.equal(await toggle.isChecked(), false);
  await sw.evaluate(expected => {
    self.originalWebContains = chrome.permissions.contains;
    chrome.permissions.contains = (perm, ...rest) => {
      if (perm.permissions?.includes('scripting')) {
        return Promise.resolve(perm.permissions.length === 1 && perm.origins.length === expected.origins.length &&
          expected.origins.every(host => perm.origins.includes(host)));
      }
      return self.originalWebContains.call(chrome.permissions, perm, ...rest);
    };
  }, access);
  await panel.evaluate(() => { chrome.permissions.request = async () => true; });
  await toggle.click();
  await panel.locator('#web-tab-options').waitFor({ timeout: 3000 });
  await panel.evaluate(() => { chrome.permissions.request = self.originalWebRequest; });
  await panel.check('[name="web-app"][value="claude"]');
  await panel.waitForFunction(() => document.querySelector('#now-more-menu [data-bridge-provider]').dataset.bridgeProvider === 'claude');
  await panel.click('#tabbtn-watching');
  await panel.click('#now-more-btn');
  assert.equal(await panel.locator('[data-bridge-provider]:visible').count(), 3);
  await panel.click('#toggle-manual-paste-btn');
  assert.equal(await panel.locator('#manual-paste-input').isVisible(), true);
}

export async function disableWebTabFixture(panel, sw) {
  const reply = await panel.evaluate(() => chrome.runtime.sendMessage({ type: 'SET_WEB_TABS_ENABLED', enabled: false }));
  assert.equal(reply.settings.webTabsEnabled, false);
  await sw.evaluate(() => {
    if (self.originalWebContains) chrome.permissions.contains = self.originalWebContains;
  });
  await panel.waitForFunction(() => document.querySelector('#manual-paste-box').classList.contains('hidden'));
  assert.equal(await panel.locator('[data-web-tab]:not([hidden])').count(), 0);
}
