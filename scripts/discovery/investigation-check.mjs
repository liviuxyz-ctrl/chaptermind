import assert from 'node:assert/strict';

export async function checkInvestigation(page, url, profile) {
  const find = name => page.locator(`[data-investigate="${name}"]`);
  const press = name => page.locator(`[data-investigate="${name}"]:enabled`).press('Enter');
  await page.goto(url);
  await page.locator('[data-morning="investigate"]').press('Enter');
  await find('evidence').nth(1).waitFor();
  assert.equal(await find('draft').count(), 0);
  assert.equal(await find('evidence').count(), 2);
  await press('run');
  await find('draft').waitFor();
  const claims = await find('claim').allTextContents();
  assert.equal(claims.length, 2);
  assert.match(await find('unknown').innerText(), /lecture/i);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.locator('.page-scroll').evaluate(el => el.scrollWidth <= el.clientWidth));
  await page.reload();
  await find('draft').waitFor();
  assert.deepEqual(await find('claim').allTextContents(), claims);
  await page.selectOption('#space', 'finance');
  await find('evidence').nth(1).waitFor();
  assert.equal(await find('draft').count(), 0);
  await page.selectOption('#space', 'dev');
  await find('draft').waitFor();
  await press('discard');
  await find('draft').waitFor({ state: 'detached' });
  await find('adapter').selectOption('rows');
  await find('critique').check();
  await press('run');
  await find('draft').waitFor();
  assert.deepEqual(await find('claim').allTextContents(), claims);
  await press('retain');
  await find('reviewed').waitFor();
  await page.selectOption('#space', 'finance');
  await page.locator('[data-investigate="adapter"]:enabled').waitFor();
  await find('adapter').selectOption('offline');
  await press('run');
  await page.waitForFunction(() => /wait|unavailable/i.test(document.querySelector('[data-investigate="status"]')?.textContent));
  assert.equal(await find('draft').count(), 0);
  await page.locator('[data-investigate="run"]:disabled').waitFor();
  assert.match(await find('budget').innerText(), /3 of 3/);
  await page.locator('[data-morning="compare"]').press('Enter');
  await page.locator('[data-compare="card"]').nth(4).waitFor();
  // Stop before the async hash and database reservation can finish.
  const fresh = await profile();
  await fresh.goto(url);
  await fresh.locator('[data-morning="investigate"]').press('Enter');
  await fresh.locator('[data-investigate="run"]:enabled').waitFor();
  await fresh.evaluate(() => {
    document.querySelector('[data-investigate="run"]').click();
    document.querySelector('[data-investigate="stop"]').click();
  });
  await fresh.waitForFunction(() => /cancelled/i.test(document.querySelector('[data-investigate="status"]')?.textContent));
  assert.equal(await fresh.locator('[data-investigate="draft"]').count(), 0);
  assert.match(await fresh.locator('[data-investigate="budget"]').innerText(), /0 requests/);
  console.log('PASS two adapter formats, offline wait, surviving brief, draft reload, Space isolation, discard and retention.');
}
