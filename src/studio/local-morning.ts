/** Development preview only. The extension and the bundled replay never import this module. */
import { buildBrief, type BriefInput } from '../shared/discovery/brief';
import { DiscoveryInbox } from '../shared/discovery/inbox';
import { lastLocalReview, openJournal, updateJournal, type Journal } from '../shared/discovery/journal';
import { latestAction, type Change } from '../shared/discovery/reviews';
import { runSweep } from '../shared/discovery/sweep';
import type { PageRequest } from '../shared/discovery/protocol';

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text = '', cls = '', key = '') {
  const node = document.createElement(tag);
  node.className = cls;
  node.textContent = text;
  if (key) node.dataset.local = key;
  return node;
}

function button(label: string, key: string, click: () => void, disabled = false) {
  const node = el('button', label, 'btn btn-sm', key);
  node.type = 'button';
  node.disabled = disabled;
  node.onclick = click;
  return node;
}

async function readPage(run: string, request: PageRequest, max: number, signal: AbortSignal) {
  const { feedId, ...cursor } = request;
  if (feedId !== 'lab') throw new Error('Unapproved source');
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(cursor)) params.set(key, String(value));
  const response = await fetch('/v1/feeds/lab/events?' + params, {
    headers: { 'X-CM-Run': run }, credentials: 'omit', cache: 'no-store', redirect: 'error', mode: 'same-origin', signal,
  });
  if (!response.ok) throw Object.assign(new Error('Local feed unavailable'), { status: response.status });
  const length = Number(response.headers.get('Content-Length'));
  if (!Number.isSafeInteger(length) || length < 1 || length > max) {
    await response.body?.cancel();
    return null;
  }
  return new Uint8Array(await response.arrayBuffer());
}

export function mountLocalMorning(root: HTMLElement, spaceId: string, run: string) {
  if (!['dev', 'finance'].includes(spaceId) || !/^[a-zA-Z0-9]{6}$/.test(run)) throw new Error('Invalid exercise');
  const watchId = 'local-lab-' + run;
  const controller = new AbortController();
  const { signal } = controller;
  const changes = new BroadcastChannel(watchId);
  let busy = false;
  let refreshNeeded = false;
  const status = el('p', '', 'morning-status', 'status');
  status.setAttribute('role', 'status');
  const saved = el('div', '', '', 'saved');
  const body = el('div', '', 'morning-body');
  const refresh = button('Check for updates', 'refresh', () => void wake());
  const hero = el('section', '', 'morning-hero');
  hero.append(el('span', 'Local collector · Fictional video metadata', 'morning-kicker'),
    el('h2', 'Can a 12 GB GPU transcribe a whole lecture?'),
    el('p', 'Only Video lab events travel from the local collector. Reviews and feedback stay in this browser, separately for each Space.'),
    status, refresh, saved);
  const panel = el('div', '', 'morning-body');
  panel.append(hero, body);
  root.replaceChildren(panel);

  async function history() {
    const receipt = await lastLocalReview(spaceId, watchId);
    if (!signal.aborted) saved.replaceChildren(...(receipt ? [
      el('strong', 'Last reviewed · ' + receipt.reviewedAt),
      el('p', receipt.titles.join(' → ') || 'No visible leads'),
    ] : []));
  }

  function draw(journal: Journal) {
    const { input, feedback, reviewed } = journal;
    const brief = buildBrief({ ...input, feedback });
    const leads = brief.ranked;
    const last = latestAction(feedback);
    const second = input.cursor === 4;
    const info = el('section', '', 'morning-replay', 'cutoff');
    info.append(el('strong', `Morning ${second ? 2 : 1} · ${brief.localDate} at 07:15 UTC`),
      el('p', `Video lab · ${brief.coverage} · Events ${input.floor}–${input.cursor} · ${brief.pending} pending · ${brief.exclusions.hidden} hidden`),
      el('p', second ? 'Collection complete. Compare the reported outcomes before drawing a conclusion.' :
        'Mark the clip reviewed, then choose Already known. Check again after the terminal reports Morning 2.'));
    const controls = el('div', '', 'morning-actions');
    const seen = reviewed?.actionCount === feedback.length;
    controls.append(button(seen ? 'Reviewed' : 'Mark reviewed', 'review', () => {
      void wake({ journal, change: { action: 'seen', order: 'priority', ids: leads.map(s => s.id) } });
    }, seen), button('Undo last decision', 'undo', () => {
      if (last) void wake({ journal, change: { ...last, action: 'undo', targetId: last.id, id: crypto.randomUUID() } });
    }, !last));
    info.append(controls);
    const cards = el('div', '', 'morning-list');
    for (const { lead: item, reason, useful } of leads) {
      const card = el('article', '', 'morning-story', 'card');
      const actions = el('div', '', 'morning-actions');
      const decide = (action: 'known' | 'useful') => void wake({ journal, change: {
        id: crypto.randomUUID(), spaceId, watchId, action, feedId: item.feedId, itemId: item.itemId, revision: item.revision,
      } });
      actions.append(button('Already known', 'known', () => decide('known')),
        button(useful ? 'Flagged useful' : 'Useful', 'useful', () => decide('useful'), useful));
      card.append(el('span', `Listing · Event ${item.seq} · ${item.publishedAt?.slice(0, 10)}`, 'morning-kicker'),
        el('h3', item.title), el('p', item.description ?? 'No description supplied.'),
        el('p', reason, 'morning-reason'), el('code', 'Revision ' + item.revision.slice(0, 12)), actions);
      cards.append(card);
    }
    if (!leads.length) cards.append(el('p', 'No matching leads after your decisions.'));
    body.replaceChildren(info, cards);
  }

  async function wake(edit?: { journal: Journal; change: Change }) {
    if (busy || signal.aborted) return;
    busy = true;
    refresh.disabled = body.inert = true;
    status.textContent = edit ? 'Saving locally…' : 'Checking the local inbox…';
    try {
      await history();
      await navigator.locks.request(watchId, { signal }, async () => {
        const inbox = new DiscoveryInbox(watchId, 'lab');
        try {
          if (edit) {
            const current = await inbox.snapshot();
            if (current.cursor !== edit.journal.input.cursor || !current.enabled || signal.aborted) throw new Error('Stale view');
            const updated = await updateJournal(edit.journal, edit.change);
            const channel = signal.aborted ? new BroadcastChannel(watchId) : changes;
            channel.postMessage(spaceId);
            if (signal.aborted) { channel.close(); return; }
            draw(updated);
            status.textContent = 'Saved in this Space.';
            await history();
            return;
          }
          const sweep = await runSweep([{ feedId: 'lab', inbox, read: (request, max, timeout) =>
            readPage(run, request, max, AbortSignal.any([signal, timeout])) }]);
          if (signal.aborted) return;
          const progress = sweep.progress[0]!;
          if (progress.state !== 'caught-up') {
            body.replaceChildren();
            if (progress.state === 'denied') saved.replaceChildren();
            status.textContent = `Coverage unavailable · ${progress.state}. Check again before deciding.`;
            return;
          }
          const snapshot = await inbox.snapshot();
          const poll = snapshot.page?.lastSuccessAt;
          if (!poll || ![1, 4].includes(snapshot.cursor)) throw new Error('Incomplete morning');
          const input: BriefInput = {
            ...snapshot, feedId: 'lab', spaceId, watchId, requestedStart: 1, feedback: [],
            now: Date.parse(poll) + 75 * 60000, topicsCare: ['short clip', 'ran out of memory'], topicsIgnore: [],
          };
          const journal = await openJournal(input);
          if (signal.aborted) return;
          if (journal.input.cursor !== snapshot.cursor) throw new Error('Wrong cutoff');
          draw(journal);
          const { items, pages } = sweep.used;
          status.textContent = `Imported ${items} new ${items === 1 ? 'event' : 'events'} from SQLite · ${pages} ${pages === 1 ? 'page' : 'pages'} · No model calls`;
        } finally { await inbox.close(); }
      });
    } catch {
      if (!signal.aborted) {
        body.replaceChildren();
        status.textContent = 'Local state changed or is unavailable. Check for updates before deciding.';
      }
    } finally {
      busy = false;
      refresh.disabled = body.inert = false;
      if (!signal.aborted && refreshNeeded) { refreshNeeded = false; void wake(); }
      else if (!signal.aborted && edit) (body.querySelector<HTMLButtonElement>('[data-local=undo]:enabled') ?? refresh).focus();
    }
  }

  changes.onmessage = ({ data }) => {
    if (data !== spaceId) return;
    if (busy) refreshNeeded = true;
    else void wake();
  };
  void wake();
  return () => { controller.abort(); changes.close(); root.replaceChildren(); };
}
