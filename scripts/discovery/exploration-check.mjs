import assert from 'node:assert/strict';

export async function checkExploration(page, url) {
  const find = name => page.locator(`[data-explore="${name}"]`);
  const press = name => page.locator(`[data-explore="${name}"]:enabled`).press('Enter');
  const titles = () => find('card').locator('h3').allTextContents();
  const feed = async () => {
    await find('card').nth(4).waitFor();
    assert.equal(await find('candidate').count(), 0);
    return titles();
  };
  await page.goto(url);
  await page.locator('[data-morning="explore"]').press('Enter');
  const baseline = await feed();
  assert.equal(baseline.length, 5);
  assert.match(await find('query').innerText(), /12 GB/i);
  await press('enable');
  await press('run');
  await find('candidate').waitFor();
  await find('origins').locator('summary').click();
  assert.match(await find('origins').innerText(), /clip \+ repost/);
  assert.equal(await find('origins').locator('a, b').count(), 0, 'Metadata stays plain text');
  const expanded = await titles();
  assert.equal(expanded.length, 5);
  assert.deepEqual(expanded.slice(0, 4), baseline.slice(0, 4));
  assert.ok(!baseline.includes(expanded[4]));
  assert.ok((await find('displaced').innerText()).includes(baseline[4]));
  await press('dismiss');
  await find('undo').waitFor();
  assert.deepEqual(await feed(), baseline);
  await page.reload();
  await page.locator('[data-explore="undo"]:enabled').waitFor();
  assert.deepEqual(await feed(), baseline);
  await page.selectOption('#space', 'finance');
  assert.deepEqual(await feed(), baseline);
  assert.equal(await page.locator('[data-explore="undo"]:enabled').count(), 0);
  await page.selectOption('#space', 'dev');
  await press('undo');
  await find('candidate').waitFor();
  assert.deepEqual(await titles(), expanded);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.locator('.page-scroll').evaluate(el => el.scrollWidth <= el.clientWidth));
  await press('pause');
  await find('candidate').waitFor({ state: 'detached' });
  assert.deepEqual(await feed(), baseline);
  await press('enable');
  await press('fail');
  // Reservation disables Run before dispatch spends the slot. Only finish records the failure.
  const failedSlot = async () => {
    await find('status').filter({ hasText: 'The failed slot was spent.' }).waitFor();
    await page.locator('[data-explore="run"]:disabled').waitFor();
    assert.deepEqual(await feed(), baseline);
    assert.match(await find('budget').innerText(), /2\s*\/\s*2/);
  };
  await failedSlot();
  await page.reload();
  await failedSlot();
  // Hold a response after dispatch. Pause from a second tab before accepting it.
  await page.selectOption('#space', 'finance');
  await press('enable');
  await find('run').waitFor();
  const other = await page.context().newPage();
  other.setDefaultTimeout(5000);
  await other.goto(url);
  await other.selectOption('#space', 'finance');
  await other.locator('[data-morning="explore"]').click();
  await other.locator('[data-explore="pause"]').waitFor();
  await page.evaluate(() => {
    const original = crypto.subtle.digest.bind(crypto.subtle);
    const gate = new Promise(resolve => { window.release = resolve; });
    crypto.subtle.digest = async (...args) => { await gate; return original(...args); };
  });
  await press('run');
  await page.waitForFunction(() => document.querySelector('[data-explore="budget"]')?.textContent.includes('1 / 2'));
  await other.locator('[data-explore="pause"]').click();
  await find('enable').waitFor();
  await page.evaluate(() => window.release());
  await page.waitForFunction(() => document.querySelector('[data-explore="status"]')?.textContent.includes('changed'));
  await other.close();
  await page.reload();
  await page.selectOption('#space', 'finance');
  await find('enable').waitFor();
  assert.deepEqual(await feed(), baseline);
  assert.match(await find('origins').innerText(), /0 saved responses/);
  assert.match(await find('budget').innerText(), /1\s*\/\s*2/);
  console.log('PASS optional creator, displacement, dismissal, reload, Space isolation, undo, pause and exhausted allowance.');
}
