import assert from 'node:assert/strict';

/** Called from studio-check with a fresh browser profile and requests intercepted. */
export async function checkComparison(page, url) {
  const button = (key, p = page) => p.locator(`[data-compare="${key}"]`).first();
  const enter = (key, p) => button(key, p).press('Enter');
  const select = async (p = page) => {
    await p.goto(url);
    await p.locator('[data-morning="compare"]').press('Enter');
    await p.locator('[data-compare="card"]').nth(4).waitFor();
  };
  const names = async (p = page) => p.locator('[data-compare="card"] h3').allTextContents();
  async function shown(first, p = page) {
    await p.waitForFunction(prefix =>
      document.querySelector('[data-compare="card"] h3')?.textContent?.startsWith(prefix), first, { timeout: 5000 });
  }
  const neighbor = await page.context().newPage();
  neighbor.setDefaultTimeout(5000);
  // Race the same three empty inboxes in two pages.
  await Promise.all([select(), select(neighbor)]);
  const original = await names();
  assert.deepEqual(original, await names(neighbor));
  assert.equal(original.length, 5);
  assert.match(original[0], /^Short clip/);
  assert.equal(await page.locator('[data-compare="source"]').count(), 3);
  assert.doesNotMatch((await names()).join(' '), /correction|Full lecture/);
  await enter('priority');
  assert.match((await names())[1], /Batch size/);
  await enter('review');
  await button('reviewed').waitFor();
  await enter('known');
  await shown('Batch size');
  await shown('Configuration', neighbor);
  await neighbor.close();
  assert.equal((await names()).length, 5, 'Hidden first pick must be replaced');
  await enter('day-2');
  await shown('Engine 1 memory cap correction');
  assert.doesNotMatch((await names()).join(' '), /Short clip/);
  assert.match(await button('answer').textContent(), /Unresolved/);
  assert.equal(await button('withdraw').count(), 0);
  assert.equal(await page.locator('[data-compare="reviewed"]').count(), 0);
  await enter('undo');
  await page.getByRole('heading', { name: /^Short clip/ }).waitFor();
  await enter('newest');
  assert.match((await names())[1], /Full lecture/);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.locator('.page-scroll').evaluate(el => el.scrollWidth <= el.clientWidth));
  await page.reload();
  await shown('Short clip');
  assert.deepEqual(await names(), original);
  assert.match(await button('reviewed').textContent(), /Short clip/);
  await enter('mute');
  await button('preview').waitFor();
  await enter('cancel');
  assert.deepEqual(await names(), original);
  await enter('mute');
  await enter('confirm');
  await shown('Configuration');
  await enter('day-2');
  await shown('Engine 1 memory cap correction');
  assert.doesNotMatch((await names()).join(' '), /Short clip|Full lecture/);
  await page.selectOption('#space', 'finance');
  await shown('Short clip');
  assert.ok(await button('undo').isDisabled());
  await page.selectOption('#space', 'dev');
  await shown('Configuration');
  await enter('undo');
  await shown('Short clip');

  // A suspended tab misses invalidation. Its older write must not erase the new decision.
  const stale = await page.context().newPage();
  stale.setDefaultTimeout(5000);
  await stale.addInitScript(() => { window.BroadcastChannel = class { postMessage() {} close() {} }; });
  await select(stale);
  await enter('known');
  await shown('Configuration');
  await enter('useful', stale);
  await button('retry', stale).waitFor();
  await stale.close();
  await page.reload();
  await shown('Configuration');
  await enter('undo');
  await shown('Short clip');
  // A known revision hides its mirror. The independent measurement can still be useful.
  await enter('priority');
  const engine = page.getByRole('article', { name: 'Engine 1 memory cap', exact: true });
  const independent = page.getByRole('article', { name: 'Engine 1 startup test', exact: true });
  const corrected = page.getByRole('article', { name: 'Engine 1 memory cap correction' });
  await engine.locator('[data-compare="known"]').click();
  await page.getByText('Hidden this revision and matching mirrors in this Space.', { exact: true }).waitFor();
  await independent.waitFor();
  assert.equal(await engine.count(), 0, 'Matching mirror must not reappear after Known');
  await independent.locator('[data-compare="useful"]').click();
  await independent.locator('[data-compare="useful"]:disabled').waitFor();
  await enter('day-2');
  await corrected.waitFor();
  const flag = corrected.locator('[data-compare="useful"]');
  assert.ok(await flag.isEnabled(), 'An independent report must not flag the correction');
  await flag.click();
  await corrected.locator('[data-compare="useful"]:disabled').waitFor();
  await enter('undo');
  await corrected.locator('[data-compare="useful"]:enabled').waitFor();
  await enter('day-1');
  await independent.locator('[data-compare="useful"]:disabled').waitFor();
  await enter('undo');
  await independent.locator('[data-compare="useful"]:enabled').waitFor();
  await enter('undo');
  await engine.waitFor();
  await page.locator('[data-compare="undo"]:disabled').waitFor();

  await enter('newest');
  // A failed IndexedDB write must not move any card or silently accept feedback.
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...args) {
      if (this.name !== 'timelines') return put.apply(this, args);
      IDBObjectStore.prototype.put = put;
      throw new DOMException('Injected storage failure', 'QuotaExceededError');
    };
  });
  await enter('known');
  await button('retry').waitFor();
  assert.deepEqual(await names(), original);
  assert.ok(await button('known').isDisabled());
  await enter('retry');
  await page.locator('[data-compare="known"]:enabled').first().waitFor();
  assert.deepEqual(await names(), original);
  // A real failed open, not just a label change. Leave the other inboxes untouched.
  await enter('review');
  await page.locator('[data-compare="review"]:disabled').waitFor();
  await page.evaluate(() => {
    const open = indexedDB.open.bind(indexedDB);
    indexedDB.open = (name, ...args) => {
      if (name.includes('"bench"')) {
        indexedDB.open = open;
        throw new DOMException('Injected inbox failure', 'UnknownError');
      }
      return open(name, ...args);
    };
  });
  await enter('normal');
  await button('readonly').waitFor();
  assert.match(await button('readonly').innerText(), /Last reviewed \d{4}-/);
  assert.match(await button('status').innerText(), /Partial coverage · Missing Benchmarks/);
  assert.equal(await button('review').count(), 0);
  assert.equal(await button('known').count(), 0);
  assert.equal(await button('reviewed').count(), 0);
  assert.ok((await names()).length > 0);
  assert.doesNotMatch(await button('list').innerText(), /Batch size|Measured 13 GB/);
  await enter('outage');
  await page.getByText(/^Coverage unavailable/).waitFor();
  assert.deepEqual(await names(), []);
  assert.doesNotMatch(await page.locator('#morning-root').innerText(), /No matching leads/);
  await enter('empty');
  await page.getByText(/^Successful empty poll · No matching leads/).waitFor();
  assert.deepEqual(await names(), []);
  await enter('missing-benchmarks');
  await page.getByText(/^Partial coverage/).waitFor();
  assert.ok(await page.locator('.page-scroll').evaluate(el => el.scrollWidth <= el.clientWidth));
  assert.equal(await page.evaluate(() => document.activeElement.dataset.compare), 'missing-benchmarks');
  await enter('normal');
  await page.locator('[data-compare="review"]:disabled').waitFor();
  assert.deepEqual(await names(), original);
  assert.match(await button('reviewed').textContent(), /Short clip/);
  console.log('PASS partial inbox, complete outage, empty success, keyboard focus and recovery of frozen review.');
  await enter('day-2');
  await shown('Engine 1 memory cap correction');
  const second = await names();
  await enter('review');
  await button('reviewed').waitFor();
  const saved = await button('reviewed').textContent();
  await enter('inspect-duration');
  assert.match(await button('answer').innerText(), /Supported by the listings/);
  const evidence = await page.locator('[data-compare="duration-source"]').allInnerTexts();
  assert.equal(evidence.length, 2);
  assert.match(evidence[0], /short clip finished/);
  assert.match(evidence[0], /Event 3 · Revision 3a028326b6e9/);
  assert.match(evidence[1], /ran out of memory/);
  assert.match(evidence[1], /Event 4 · Revision 65db4846b8c5/);
  assert.deepEqual(await names(), second);
  await page.setViewportSize({ width: 780, height: 844 });
  await page.evaluate(() => { document.body.style.zoom = '2'; });
  assert.ok(await page.locator('.page-scroll').evaluate(el => el.scrollWidth <= el.clientWidth));
  await page.evaluate(() => { document.body.style.zoom = ''; });
  await page.setViewportSize({ width: 390, height: 844 });
  await enter('withdraw');
  assert.match(await button('answer').innerText(), /Unresolved/);
  assert.equal(await page.locator('[data-compare="duration-source"]').count(), 1);
  assert.equal(await page.evaluate(() => document.activeElement.dataset.compare), 'inspect-duration');
  assert.equal(await button('review').count(), 0);
  assert.equal(await button('reviewed').count(), 0);
  assert.doesNotMatch(await page.locator('#morning-root').textContent(), /ran out of memory|Full lecture transcription|65db4846b8c5/);
  assert.ok(await page.locator('.page-scroll').evaluate(el => el.scrollWidth <= el.clientWidth));
  await enter('close-duration');
  assert.equal(await page.evaluate(() => document.activeElement.dataset.compare), 'inspect-duration');
  await enter('priority');
  assert.doesNotMatch((await names()).join(' '), /Full lecture/);
  await enter('newest');
  await enter('normal');
  await button('reviewed').waitFor();
  assert.deepEqual(await names(), second);
  assert.equal(await button('reviewed').textContent(), saved);
  await enter('inspect-duration');
  await enter('withdraw');
  await page.selectOption('#space', 'finance');
  await shown('Short clip');
  assert.equal(await button('duration').count(), 0);
  await enter('day-2');
  await shown('Engine 1 memory cap correction');
  assert.equal(await button('reviewed').count(), 0);
  assert.equal(await page.locator('[data-compare="duration-source"]').count(), 2);
  console.log('PASS duration evidence withdrawal, keyboard focus, preserved review and Space isolation.');
  await page.locator('[data-morning="pilot"]').press('Enter');
  await page.locator('[data-morning="sort"]').waitFor();
  assert.equal(await page.locator('.morning-story').count(), 2);
  console.log('PASS three feeds, two mornings, simultaneous imports, cross-day decisions, stale write, undo and Space isolation.');
}
