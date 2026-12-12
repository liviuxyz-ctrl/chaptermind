import { investigation, limits, model, type Job } from '../shared/discovery/investigation';
import { fixtureAdapter, lectureSelection, pilotLedger, type Format } from '../shared/discovery/investigation-pilot';

function el<K extends keyof HTMLElementTagNameMap>(tag: K, value = '', key = '', style = '') {
  const node = document.createElement(tag);
  node.className = style;
  node.textContent = value;
  if (key) node.dataset.investigate = key;
  return node;
}

function button(label: string, key: string, fn: () => void) {
  const node = el('button', label, key, 'btn btn-sm');
  node.type = 'button';
  node.onclick = fn;
  return node;
}

// Keep the synthetic attempt visible long enough to exercise Stop in the browser.
function pause(signal: AbortSignal) {
  return new Promise<void>(resolve => {
    const timer = setTimeout(resolve, 600);
    signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
  });
}

export function mountInvestigation(root: HTMLElement, spaceId: string): () => void {
  let live = true;
  let revision = 0;
  let running: (() => Promise<boolean>) | undefined;
  const selection = lectureSelection(spaceId);
  const channel = new BroadcastChannel('cm-investigation-pilot-v1');
  const panel = el('div', '', '', 'morning-body');
  const status = el('p', 'Checking local approvals…', 'status', 'morning-status');
  status.setAttribute('role', 'status');
  const preview = el('section', '', 'preview', 'morning-hero');
  const budget = el('p', '', 'budget');
  const controls = el('div', '', '', 'morning-actions');
  const result = el('div', '', '', 'morning-body');
  const adapter = el('select', '', 'adapter');
  adapter.setAttribute('aria-label', 'Local fixture format');
  for (const [id, label] of [['json', 'Local JSON'], ['rows', 'Local rows'], ['offline', 'Simulate unavailable']] as const) {
    const opt = el('option', label);
    opt.value = id;
    adapter.append(opt);
  }
  const critique = el('input', '', 'critique');
  critique.type = 'checkbox';
  const label = el('label');
  label.append(critique, ' Repeat the citation check');
  const run = button('Approve one local run', 'run', () => {});
  const stop = button('Stop', 'stop', () => {});
  const retry = button('Refresh preview', 'retry', () => void refresh());
  controls.append(adapter, label, run, stop, retry);
  panel.append(status, preview, budget, controls, result);
  root.replaceChildren(panel);

  const engine = () => investigation({
    now: Date.now, read: () => ({ ...selection, allowed: live }), ledger: pilotLedger,
    adapter: fixtureAdapter(adapter.value as Format, pause),
  });

  function lock(busy: boolean) {
    adapter.disabled = critique.disabled = run.disabled = retry.disabled = busy;
    stop.disabled = !running;
  }

  function failed() {
    if (!live) return;
    lock(false);
    run.disabled = true;
    result.querySelectorAll('button').forEach(b => { b.disabled = true; });
    status.textContent = 'Local state changed or is unavailable. Refresh the preview before deciding.';
  }

  function showDraft(job: Job) {
    const saved = job.decision === 'retained';
    const card = el('article', '', saved ? 'reviewed' : 'draft', 'morning-story');
    card.append(el('h3', saved ? 'Retained draft' : 'Draft for human review'));
    for (const [i, excerpt] of (job.draft ?? []).entries()) {
      const row = el('div', '', 'claim');
      row.append(el('strong', i === 0 ? 'Short clip · Listing reports' : 'Contrary evidence · Lecture listing reports'),
        el('p', excerpt.text), el('code', `${excerpt.id} · ${excerpt.locator} · ${excerpt.revision}`));
      card.append(row);
    }
    card.append(el('p', 'Unknown · Full-lecture performance remains unverified. The listings do not establish comparable settings.', 'unknown'),
      el('p', 'Next check · Measure peak memory including startup for both durations with identical settings.'),
      el('small', 'Human assessment pending. Retaining a draft does not verify its claims.'));
    if (!saved) {
      const actions = el('div', '', '', 'morning-actions');
      for (const decision of ['retained', 'discarded'] as const) {
        const keep = decision === 'retained';
        actions.append(button(keep ? 'Retain draft' : 'Discard draft', keep ? 'retain' : 'discard', () => {
          actions.inert = true;
          void engine().decide(spaceId, job.id, decision).then(notify, failed);
        }));
      }
      card.append(actions);
    }
    return card;
  }

  function notify() {
    // All Spaces share one daily cap. Invalidate without broadcasting evidence or Space IDs.
    if (!live) {
      const late = new BroadcastChannel('cm-investigation-pilot-v1');
      late.postMessage('changed');
      late.close();
      return;
    }
    channel.postMessage('changed');
    if (!running) void refresh();
  }

  async function refresh() {
    if (!live || running) return;
    const generation = ++revision;
    lock(true);
    const runner = engine();
    try {
      const { grant, request } = await runner.preview(critique.checked);
      const { latest, retained, drafts, used } = await runner.history(spaceId);
      if (!live || generation !== revision) return;
      preview.replaceChildren(el('span', `Space ${spaceId} · Morning 2 · Synthetic only`, '', 'morning-kicker'),
        el('h2', request.question),
        el('p', 'Two fictional listing descriptions. No transcript, Library data or external requests.'),
        el('p', `Local fixture · ${grant.destination} · ${model} · No fields leave this device.`));
      for (const excerpt of request.excerpts) {
        const row = el('div', '', 'evidence');
        row.append(el('strong', excerpt.id), el('p', excerpt.text),
          el('code', `${excerpt.locator} · ${excerpt.revision}`));
        preview.append(row);
      }
      preview.append(el('p', `Approval expires ${new Date(grant.expires).toISOString().slice(11, 19)} UTC · ` +
        `${grant.critique ? '2 requests' : '1 request'} · up to 8,000 input and 1,000 output fixture tokens · 90 seconds · $0`),
      el('code', `Snapshot · ${grant.hash}`));
      budget.textContent = `${used} of ${limits.daily} jobs used today on this installation · resets at midnight UTC`;
      if (latest) budget.append(` · Last job here · ${latest.attempt} requests · ${latest.input} in / ${latest.output} out · ` +
        (latest.reserved ? 'Spend unknown' : '$0 spent'));
      result.replaceChildren(...drafts.map(showDraft));
      if (retained.length) result.append(showDraft(retained.at(-1)!));
      status.textContent = latest ? `${latest.state} · ${latest.decision ?? latest.reason}` : 'Review both listings before approving.';
      lock(false);
      run.disabled = drafts.length > 0 || used >= limits.daily;
      stop.disabled = true;
      run.onclick = () => {
        if (generation !== revision || !live || running) return;
        running = () => runner.cancel(spaceId, grant.id);
        lock(true);
        status.textContent = 'Checking evidence and local limits…';
        stop.onclick = () => {
          stop.disabled = true;
          void runner.cancel(spaceId, grant.id).catch(failed);
        };
        void runner.run(grant).then(() => {
          running = undefined;
          notify();
        }, () => {
          running = undefined;
          failed();
        });
      };
    } catch { if (generation === revision) failed(); }
  }

  channel.onmessage = () => void refresh();
  adapter.onchange = critique.onchange = () => void refresh();
  void refresh();
  return () => {
    live = false;
    channel.close();
    if (running) void running().catch(() => {});
    root.replaceChildren();
  };
}
