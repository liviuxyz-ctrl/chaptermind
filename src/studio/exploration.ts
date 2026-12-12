import { comparisonSample } from '../shared/discovery/comparison';
import type { BriefInput } from '../shared/discovery/brief';
import {
  approval, choose, collect, dispatch, feedback, finish, initial, nextSlot, query, reserve, setEnabled, watch,
  type Exploration,
} from '../shared/discovery/exploration';
import { offlineIndex } from '../shared/discovery/explorationFixture';

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text = '', cls = '', key = '') {
  const node = document.createElement(tag);
  node.textContent = text;
  node.className = cls;
  if (key) node.dataset.explore = key;
  return node;
}

export function mountExploration(root: HTMLElement, spaceId: string): () => void {
  const key = 'cm-exploration-v1:' + JSON.stringify([spaceId, watch]);
  const status = el('p', 'Loading fictional feeds…', 'morning-status', 'status');
  status.setAttribute('role', 'status');
  const body = el('div', '', 'morning-body');
  root.replaceChildren(status, body);
  let live = true;
  let input: BriefInput | undefined;
  let raw: string | null = null;
  let serial = 0;
  let state = initial(spaceId);

  function refresh(message = '') {
    if (!live || !input) return;
    try {
      raw = localStorage.getItem(key);
      const saved = raw === null ? { state: initial(spaceId), serial: 0, approval } : JSON.parse(raw);
      const current: Exploration = saved.state;
      if (current.spaceId !== spaceId || current.watchId !== watch ||
          JSON.stringify(saved.approval) !== JSON.stringify(approval) || !Number.isSafeInteger(saved.serial) ||
          !Number.isSafeInteger(current.version) || !Number.isSafeInteger(current.spent) ||
          current.spent < 0 || current.spent > approval.daily || !Array.isArray(current.history) ||
          current.history.length > current.spent || typeof current.enabled !== 'boolean' ||
          typeof current.restored !== 'boolean' || current.history.some(batch =>
            batch.spaceId !== spaceId || batch.watchId !== watch || batch.version > current.version ||
            batch.findings.length > query.limit)) throw new Error('Invalid local watch');
      serial = saved.serial;
      state = current;
      draw(input);
      if (message) status.textContent = message;
    } catch {
      body.replaceChildren();
      status.textContent = 'Local watch unavailable. Reload to try again. No search started.';
    }
  }

  // Serialise compare-and-write across tabs. A stale button cannot act on newer
  // watch settings or decisions. A failed write never triggers the adapter.
  async function commit(change: (current: Exploration) => Exploration, after?: () => void) {
    const expected = raw;
    await navigator.locks.request(key, () => {
      if (!live || raw !== expected || localStorage.getItem(key) !== expected) throw new Error('Stale view');
      const updated = change(state);
      const saved = JSON.stringify({ approval, serial: serial + 1, state: updated });
      localStorage.setItem(key, saved);
      try { after?.(); } finally { refresh(); }
    });
  }

  async function run(fail: boolean) {
    const ticket = nextSlot(state);
    if (!ticket) return;
    // Simulate each permitted time explicitly. No timer or background work.
    await commit(current => reserve(current, ticket, ticket.slot));
    let hits: ReturnType<typeof offlineIndex> | undefined;
    await commit(current => dispatch(current, ticket, ticket.slot), () => {
      try { if (!fail) hits = offlineIndex(query); } catch { hits = undefined; }
    });
    const batch = hits ? await collect(ticket, hits).catch(() => null) : null;
    await commit(current => finish(current, ticket, ticket.slot, batch));
  }

  function button(label: string, id: string, task: () => Promise<void>, disabled = false) {
    const node = el('button', label, 'btn btn-sm', id);
    node.type = 'button';
    node.disabled = disabled;
    node.onclick = async () => {
      if (!live || !body.contains(node)) return;
      try {
        await task();
        if (live) root.querySelector<HTMLButtonElement>('.morning-actions button:enabled')?.focus();
      } catch {
        refresh('The watch changed or storage failed. Check the saved state before continuing.');
      }
    };
    return node;
  }

  function draw(sample: BriefInput) {
    const { baseline, candidate, displaced } = choose(sample, state);
    const ticket = nextSlot(state);
    status.textContent = !state.enabled ? 'Feeds only · Exploration off' :
      state.pending ? 'Waiting for the local result. Pause to cancel interrupted work.' :
      state.coverage === 'missing' ? 'Feeds only · Search unavailable. The failed slot was spent.' :
      state.coverage === 'ready' ? 'Feeds only · No search coverage for this version.' :
      candidate ? 'Four feed leads and one unfamiliar creator.' : 'Feeds only · No eligible new creator.';
    const hero = el('section', '', 'morning-hero');
    hero.append(el('span', 'Offline exercise · 11 Dec 2026 UTC', 'morning-kicker'),
      el('h2', 'Can a 12 GB GPU transcribe a whole lecture?'),
      el('p', 'Inspect the exact search before enabling this Space. All results are fictional. No live search, playback or subscriptions.'),
      el('code', query.terms, '', 'query'),
      el('p', `${query.provider} · English · Last ${query.freshnessDays} days · Exclude “${approval.excluded}” · Up to ${query.limit} listings per search`),
      el('p', 'Advance the simulation one slot at a time. Searches at 08:00 and 14:00 UTC. Approval expires at 20:00 UTC.'),
      el('strong', `${state.spent} / ${approval.daily} spent · No paid calls · Watch v${state.version}` +
        (state.spent === approval.daily ? ' · No slots left today' : ''), '', 'budget'));
    if (state.restored) hero.append(el('p', 'Restored watch paused until independent reconciliation.'));
    const controls = el('div', '', 'morning-actions');
    const enabled = state.enabled;
    controls.append(button(enabled ? 'Pause exploration' : 'Enable exploration', enabled ? 'pause' : 'enable',
      () => commit(current => setEnabled(current, !enabled)), state.restored));
    if (enabled) {
      const hour = ticket ? new Date(ticket.slot).toISOString().slice(11, 16) : '';
      controls.append(button(ticket ? 'Run ' + hour + ' slot' : 'Run search', 'run', () => run(false), !ticket),
        button('Simulate unavailable search', 'fail', () => run(true), !ticket));
    }
    const dismissed = state.dismissed;
    if (dismissed) controls.append(button('Undo creator dismissal', 'undo',
      () => commit(current => feedback(sample, current, dismissed, true)), !!state.pending));
    hero.append(controls);
    const cards = el('div', '', 'morning-list');
    for (const story of baseline) {
      const card = el('article', '', 'morning-story', 'card');
      if (candidate && story === displaced) {
        const e = candidate.event;
        card.append(el('span', 'New creator · ' + e.publisherId, 'morning-kicker'),
          el('h3', e.title, '', 'candidate'), el('p', e.description ?? ''),
          el('p', 'A title match for “memory cap” from outside the feeds. This listing is an unverified counterexample.'),
          el('p', 'Replaces ' + story.lead.title + ' · ' + story.reason, 'morning-reason', 'displaced'),
          el('p', story.lead.description ?? ''),
          button('Dismiss creator in this Space', 'dismiss', () => commit(current => feedback(sample, current, e.publisherId, false))));
      } else {
        card.append(el('span', 'Feed · ' + story.lead.publisherId, 'morning-kicker'), el('h3', story.lead.title),
          el('p', story.lead.description ?? ''), el('p', story.reason, 'morning-reason'));
        for (const other of story.members.slice(1)) card.append(el('p', other.publisherId + ' · ' + other.description));
      }
      cards.append(card);
    }
    const evidence = el('details', '', 'morning-replay', 'origins');
    evidence.append(el('summary', 'Search evidence · ' + state.history.length + ' saved responses'));
    for (const batch of state.history) {
      evidence.append(el('strong', `${query.provider} · Watch v${batch.version} · ${new Date(batch.slot).toISOString().slice(11, 16)} UTC · ${batch.rejected} rejected`));
      for (const { event, origins } of batch.findings) {
        evidence.append(el('p', event.title + ' · ' + origins.join(' + ') + ' · ' + event.canonicalUrl +
          ' · Revision ' + event.revision.slice(0, 12)));
      }
    }
    if (!state.history.length) evidence.append(el('p', 'No results imported.'));
    body.replaceChildren(hero, cards, evidence);
  }

  const sync = (event: StorageEvent) => { if (!event.key || event.key === key) refresh(); };
  window.addEventListener('storage', sync);
  void comparisonSample(1, spaceId).then(sample => {
    input = { ...sample, watchId: watch };
    refresh();
  }).catch(() => { if (live) status.textContent = 'Offline feeds unavailable.'; });
  return () => {
    live = false;
    window.removeEventListener('storage', sync);
    root.replaceChildren();
  };
}
