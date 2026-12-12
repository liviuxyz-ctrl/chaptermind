import { buildBrief, type Feedback, type Story } from '../shared/discovery/brief';
import { DiscoveryInbox, type InboxSnapshot } from '../shared/discovery/inbox';
import { pilotFeed, pilotTime, readPilotPage } from '../shared/discovery/pilot';
import { latestAction, storeReview, type Review, type Change } from '../shared/discovery/reviews';
import { mountComparison } from './comparison';
import { mountInvestigation } from './investigation';
import { mountExploration } from './exploration';

const watchId = 'lecture-lab-v1';

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text = '', className = '') {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

function button(label: string, key: string, click: () => void, disabled = false) {
  const node = el('button', label, 'btn btn-sm');
  node.type = 'button';
  node.dataset.morning = key;
  node.disabled = disabled;
  node.onclick = click;
  return node;
}

function rank(spaceId: string, inbox: InboxSnapshot, feedback: Feedback[]) {
  return buildBrief({
    spaceId, watchId, now: pilotTime, topicsCare: ['short clip', 'ran out of memory'], topicsIgnore: [],
    feedId: pilotFeed, events: inbox.events, cursor: inbox.cursor, floor: inbox.floor,
    page: inbox.page, latestSeq: inbox.latestSeq, requestedStart: 1, feedback,
  });
}

/** Each offline exercise owns its storage and releases its listeners when hidden. */
export function mountMorning(root: HTMLElement, spaceId: string) {
  const modes = [
    { key: 'pilot', label: 'Two-video replay', mount: mountPilot },
    { key: 'compare', label: 'Compare sources', mount: mountComparison },
    { key: 'investigate', label: 'Investigate a claim', mount: mountInvestigation },
    { key: 'explore', label: 'Find new creators', mount: mountExploration },
  ];
  const selector = el('div', '', 'morning-actions morning-modes');
  selector.setAttribute('role', 'group');
  selector.setAttribute('aria-label', 'Offline exercise');
  const controls = modes.map(mode => button(mode.label, mode.key, () => show(mode)));
  selector.append(...controls);
  const panel = el('div');
  root.replaceChildren(selector, panel);
  const preference = 'cm-morning-mode';
  let saved: string | null = null;
  try { saved = sessionStorage.getItem(preference); } catch { /* Optional tab preference. */ }
  let selected: typeof modes[number] | undefined;
  let dispose: (() => void) | undefined;

  function show(mode: typeof modes[number]) {
    if (selected === mode) return;
    dispose?.();
    selected = mode;
    controls.forEach(control => control.setAttribute('aria-pressed', String(control.dataset.morning === mode.key)));
    try { sessionStorage.setItem(preference, mode.key); } catch { /* Browsing still works. */ }
    // A previous view may still be closing IndexedDB requests. Give each view its own DOM.
    const host = el('div');
    panel.replaceChildren(host);
    dispose = mode.mount(host, spaceId);
  }
  show(modes.find(mode => mode.key === saved) ?? modes[0]!);
  return () => {
    dispose?.();
    root.replaceChildren();
  };
}

/** PC shows a frozen morning. The independent rehearsal reader is safe to reset. */
function mountPilot(root: HTMLElement, spaceId: string) {
  const pc = new DiscoveryInbox('morning-pc', pilotFeed);
  const peer = new DiscoveryInbox('morning-vps', pilotFeed);
  let live = true;
  let busy = false;
  let newest = false;
  let review: Review | undefined;
  let other: InboxSnapshot | undefined;
  let confirmMute = false;
  const changes = new BroadcastChannel('cm-offline-morning-v1');
  let refreshNeeded = false;
  changes.onmessage = ({ data }) => {
    if (!live || data?.spaceId !== spaceId || data.watchId !== watchId) return;
    if (busy) refreshNeeded = true;
    else void run(load);
  };
  const status = el('p', 'Checking the local inbox…', 'morning-status');
  const messageBelow = el('p', '', 'morning-note');
  status.setAttribute('role', 'status');
  const content = el('div', '', 'morning-body');
  root.replaceChildren(status, content);

  async function run(work: () => Promise<string>, focus?: string) {
    if (busy || !live) return;
    busy = true;
    root.setAttribute('aria-busy', 'true');
    content.inert = true;
    try {
      const message = await work();
      if (!live) return;
      draw();
      status.textContent = message;
      messageBelow.textContent = message.includes('VPS') ? message : '';
    } catch {
      if (!live) return;
      status.textContent = 'Local state unavailable or changed in another tab. The last view may be stale.';
      const retry = button('Reload saved state', 'retry', () => void run(load));
      status.append(' ', retry);
      content.querySelectorAll('button').forEach(b => { b.disabled = true; });
      focus = 'retry';
    } finally {
      busy = false;
      content.inert = false;
      root.removeAttribute('aria-busy');
      if (live && refreshNeeded) {
        refreshNeeded = false;
        void run(load);
      } else if (live && focus) root.querySelector<HTMLButtonElement>(`[data-morning="${focus}"]:not(:disabled)`)?.focus();
    }
  }

  async function load() {
    confirmMute = false;
    const saved = await pc.snapshot();
    const input = saved.page && saved.cursor === saved.latestSeq ? saved : await pc.pull(readPilotPage);
    if (!live) return '';
    const initial = rank(spaceId, input, []);
    if (!initial.due || !input.page || input.cursor !== input.latestSeq) throw new Error('Pending sample');
    review = await storeReview({ spaceId, watchId, snapshotKey: initial.snapshotKey, input,
      feedback: [], seenAt: null, version: 0 });
    other = await peer.snapshot();
    return 'Offline lab · Two fictional videos · No model calls or live feeds';
  }

  function decide(change: Change, message: string, focus: string) {
    void run(async () => {
      if (!review) throw new Error('Missing morning');
      review = await storeReview(review, change);
      // A late local commit must still invalidate other tabs after a Space switch.
      const channel = live ? changes : new BroadcastChannel('cm-offline-morning-v1');
      channel.postMessage({ spaceId, watchId });
      if (!live) channel.close();
      confirmMute = false;
      return message;
    }, focus);
  }

  function storyCard(story: Story, i: number) {
    const item = story.lead;
    const card = el('article', '', 'morning-story');
    const info = el('div', '', 'morning-line');
    info.append(el('span', `0${i + 1}  /  ${item.publisherId}`, 'morning-kicker'),
      el('span', story.useful ? 'Saved for review' : item.publishedAt?.slice(0, 10) ?? 'Date unknown'));
    card.append(info, el('h3', item.title), el('p', item.description ?? 'No description supplied.'),
      el('p', story.reason, 'morning-reason'));
    const controls = el('div', '', 'morning-actions');
    const copy = {
      known: 'Hidden for this revision only.',
      useful: 'Flagged for review in this Space.',
      save: 'Saved for later in this sample.',
      misleading: 'Marked as disputed in this Space.',
      wrongTopic: 'Hidden for this revision. Use Mute source to filter future listings.',
    };
    const action = (kind: keyof typeof copy) => () => decide({
      id: crypto.randomUUID(), spaceId, watchId, action: kind, itemId: item.itemId,
      feedId: item.feedId, revision: item.revision,
    }, copy[kind], 'undo');
    controls.append(button('Useful', 'useful', action('useful'), story.useful),
      button('Already known', 'known', action('known')));
    const detail = el('details');
    detail.append(el('summary', 'Inspect source metadata'));
    for (const source of story.members) {
      detail.append(el('p', `${source.publisherId} · ${source.canonicalUrl}`),
        el('code', `Event ${source.seq} · revision ${source.revision.slice(0, 12)}`));
    }
    const more = el('details');
    more.append(el('summary', 'More decisions'));
    const extra = el('div', '', 'morning-actions');
    extra.append(button('Save for later', 'save', action('save'), story.saved),
      button('Wrong topic', 'wrongTopic', action('wrongTopic')),
      button('Misleading', 'misleading', action('misleading'), story.disputed));
    more.append(extra);
    if (story.saved || story.disputed) card.append(el('small',
      [story.saved && 'Saved for later', story.disputed && 'Disputed'].filter(Boolean).join(' · ')));
    card.append(controls, detail, more);
    return card;
  }

  function replayPanel(snapshot: InboxSnapshot, end: number) {
    const box = el('section', '', 'morning-replay');
    const remaining = end - snapshot.cursor;
    const line = el('div', '', 'morning-line');
    line.append(el('h3', 'Replay on a second device'), el('span',
      remaining ? `Incomplete · ${remaining} pending` : 'Current', 'morning-kicker'));
    box.append(line, el('p', 'Two local inboxes read the same feed. Try a crash before saving the next page, then retry.'));
    for (const [label, cursor] of [['PC', end], ['VPS simulation', snapshot.cursor]] as const) {
      const row = el('div', '', 'morning-track');
      row.append(el('strong', label));
      for (let i = 1; i <= end; i++) {
        const cell = el('span', `#${i}`, i <= cursor ? 'committed' : '');
        row.append(cell);
      }
      row.append(el('code', `${cursor} / ${end}`));
      box.append(row);
    }
    const step = (fail: boolean, all = false) => () => void run(async () => {
      try {
        other = await peer.pull(readPilotPage, { limit: 1, maxPages: all ? 4 : 1, failBeforeCommit: fail });
      } catch (e) {
        if (!fail || !(e instanceof Error) || e.message !== 'Injected failure before commit') throw e;
        other = await peer.snapshot();
        if (other.cursor !== snapshot.cursor) throw new Error('Cursor changed');
        return `Rolled back. The VPS cursor stayed at ${other.cursor}. Retry the next event.`;
      }
      return `VPS simulation committed through event ${other.cursor}. The PC is unchanged.`;
    }, fail ? 'step' : all || remaining === 1 ? 'reset' : 'step');
    const controls = el('div', '', 'morning-actions');
    controls.append(button('Import one', 'step', step(false), !remaining),
      button('Simulate crash', 'crash', step(true), !remaining),
      button('Catch up', 'catchup', step(false, true), !remaining),
      button('Reset VPS sample', 'reset', () => void run(async () => {
        await peer.resetDemo();
        other = await peer.snapshot();
        return 'Reset only the second sample inbox. Your PC review is unchanged.';
      }, 'step'), snapshot.cursor === 0));
    const details = el('details');
    details.append(el('summary', 'See the event history'));
    for (const event of snapshot.events) {
      details.append(el('p', `#${event.seq} · ${event.revision.slice(0, 8)} · ${event.title}`));
    }
    details.append(el('p', 'The first listing changed, then reverted. Events 1 and 3 share a revision. The identical poll added no event.'));
    box.append(controls, messageBelow, details);
    return box;
  }

  function draw() {
    if (!review || !other) return;
    const { input, feedback } = review;
    const data = rank(spaceId, input, feedback);
    const stories = newest ? data.newest : data.ranked;
    const hero = el('section', '', 'morning-hero');
    const top = el('div', '', 'morning-line');
    top.append(el('span', '12 DEC 2026   /   07:15 UTC', 'morning-kicker'),
      el('span', `${data.coverage} · ${input.cursor} events · ${data.pending} pending`));
    hero.append(top, el('h2', 'Can a 12 GB GPU transcribe a whole lecture?'),
      el('p', 'Two listings, different workloads. Neither establishes a verified memory limit.'),
      el('p', 'Next check: compare clip length and peak memory under the same settings.'));
    const tools = el('div', '', 'morning-actions');
    const last = latestAction(feedback);
    const reviewed = review.reviewed;
    const unchanged = reviewed?.actionCount === feedback.length;
    if (reviewed && !unchanged) hero.append(el('p', 'Decisions changed since the last review. Mark this version when ready.'));
    tools.append(button(newest ? 'Show priority order' : 'Show newest first', 'sort', () => {
      newest = !newest;
      draw();
      content.querySelector<HTMLButtonElement>('[data-morning="sort"]')?.focus();
    }), button('Undo last action', 'undo', () => {
      if (last) decide({ ...last, id: crypto.randomUUID(), action: 'undo', targetId: last.id },
        'Last decision undone.', 'sort');
    }, !last), button(unchanged ? 'Reviewed' : 'Mark reviewed', 'review',
      () => decide({ action: 'seen', order: newest ? 'newest' : 'priority', ids: stories.map(s => s.id) },
        'Saved the reviewed cutoff on this PC.', 'sort'), unchanged));
    const explanation = el('p', newest ? 'Newest first · The lecture was published a day later.' :
      'Priority order · “Short clip” matches a title. “Ran out of memory” appears in a description.');
    const list = el('div', '', 'morning-list');
    list.append(...stories.map(storyCard));
    if (!stories.length) list.append(el('p', 'No visible leads. Undo a decision to bring a listing back.'));
    const footer = el('div', '', 'morning-line');
    footer.append(el('span', `${newest ? 'Newest first' : 'Priority order'} · ${data.exclusions.hidden} hidden · ${data.exclusions.muted} muted · Feedback stays in this Space on this device.`));
    const item = stories[0]?.lead;
    if (item) footer.append(button('Mute source', 'mute', () => {
      confirmMute = true;
      draw();
      content.querySelector<HTMLButtonElement>('[data-morning="cancel"]')?.focus();
    }));
    content.replaceChildren(hero, tools);
    if (stories.length > 1) content.append(explanation);
    content.append(list, footer);
    if (reviewed) {
      const prior = el('details');
      prior.append(el('summary', 'Last reviewed order · ' + reviewed.order));
      const frozen = rank(spaceId, input, feedback.slice(0, reviewed.actionCount));
      const leads = new Map([...frozen.ranked, ...frozen.newest].map(s => [s.id, s.lead.title]));
      prior.append(el('p', reviewed.ids.map(id => leads.get(id) ?? 'Unavailable').join(' → ') || 'No visible leads'));
      content.append(prior);
    }
    if (confirmMute && item) {
      const preview = el('div', '', 'morning-actions');
      preview.append(el('strong', `Mute this sample feed? Hides ${stories.length} visible leads and future revisions here.`),
        button('Cancel', 'cancel', () => {
          confirmMute = false;
          draw();
          content.querySelector<HTMLButtonElement>('[data-morning="mute"]')?.focus();
        }),
        button('Confirm mute', 'confirm', () => decide({ id: crypto.randomUUID(), spaceId, watchId,
          itemId: item.itemId, feedId: item.feedId, revision: item.revision, action: 'mute' }, 'Feed muted in this Space.', 'undo')));
      content.append(preview);
    }
    content.append(replayPanel(other, input.cursor));
  }

  void run(load);
  return () => {
    live = false;
    changes.close();
    root.replaceChildren();
    void Promise.allSettled([pc.close(), peer.close()]);
  };
}
