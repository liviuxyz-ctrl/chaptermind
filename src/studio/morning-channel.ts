import { ChannelPolicyError, policyNotice } from '../shared/channel-policy';
import { coverageNotice, readChannelReview, saveDecision } from '../shared/channel';
import { watchFileIssue } from '../shared/channel-file-state';
import { CHANNEL_MESSAGES } from '../shared/channel-follow';
import { channelMorning } from '../shared/channel-morning';
import { getAllEntries } from '../shared/kb-storage';
import { loadSpaces, SPACES_STORAGE_KEY } from '../shared/spaces';
import { WATCHLIST_REVISION_KEY } from '../shared/watchlist-scope';
import { mountMorning } from './morning';

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text = '', cls = '') {
  const node = document.createElement(tag);
  node.className = cls;
  node.textContent = text;
  return node;
}
function button(label: string, click: () => void) {
  const node = el('button', label, 'btn btn-sm');
  node.type = 'button';
  node.onclick = click;
  return node;
}
const selection = 'cm.morning.sample.v1';

/** A normal extension visit always starts with the user's own verified file.
 * The fictional exercises are mounted only after an explicit selection in this tab. */
export function mountChannelMorning(root: HTMLElement, spaceId: string, openDiscovery: () => void) {
  const modes = el('div', '', 'morning-actions morning-modes');
  modes.setAttribute('role', 'group');
  modes.setAttribute('aria-label', 'Brief source');
  const real = button('My Discovery', () => select(false));
  const lab = button('Offline lab · Fictional sources', () => select(true));
  const panel = el('div');
  modes.append(real, lab);
  root.replaceChildren(modes, panel);
  let stop: (() => void) | undefined;
  function select(sample: boolean) {
    stop?.();
    try { sessionStorage.setItem(selection, sample ? 'lab' : 'discovery'); } catch { /* Per-tab preference only. */ }
    real.setAttribute('aria-pressed', String(!sample));
    lab.setAttribute('aria-pressed', String(sample));
    const host = el('div', '', 'morning-body');
    panel.replaceChildren(host);
    stop = sample ? mountMorning(host, spaceId) : mountVerified(host, spaceId, openDiscovery);
  }
  let sample = false;
  try { sample = sessionStorage.getItem(selection) === 'lab'; } catch { /* Use the verified view. */ }
  select(sample);
  return () => { stop?.(); root.replaceChildren(); };
}

function mountVerified(host: HTMLElement, spaceId: string, openDiscovery: () => void) {
  let closed = false, drawing = false, again = false, saving = false;
  let order: 'ranked' | 'newest' = 'ranked';
  const channel = new BroadcastChannel(CHANNEL_MESSAGES);
  const title = el('h2', 'Your morning brief');
  const source = el('p');
  const fileIssue = el('p');
  fileIssue.id = 'morning-file-issue';
  const stopFileIssue = watchFileIssue(fileIssue);
  const status = el('p');
  status.setAttribute('role', 'status');
  const summary = el('section', '', 'morning-hero');
  const controls = el('div', '', 'morning-actions morning-modes');
  const priority = button('Priority', () => sort('ranked'));
  const newest = button('Newest', () => sort('newest'));
  const undo = button('Undo last decision', () => {});
  undo.disabled = true;
  const undoHint = el('p', '', 'channel-undo-hint');
  undoHint.id = 'morning-undo-hint';
  function describeUndo(label = '', description = '') {
    undoHint.textContent = description;
    undo.setAttribute('aria-label', label || 'Undo last decision');
    undo.title = label;
    if (description) undo.setAttribute('aria-describedby', undoHint.id);
    else undo.removeAttribute('aria-describedby');
  }
  const open = button('Open Discovery', openDiscovery);
  controls.append(priority, newest, undo, open);
  summary.append(title, fileIssue, source, status, controls, undoHint);
  const list = el('div', '', 'morning-body');
  host.append(summary, list);

  function sort(value: typeof order) { order = value; void refresh(); }

  let message = '';
  // A refresh may be superseded by a newer storage notification. Move focus
  // only once the final render has installed the new controls.
  let pendingFocus: { itemId?: string } | undefined;
  async function act(write: () => Promise<void>, success: string, restoreItem?: string) {
    if (closed || saving) return;
    saving = true;
    controls.inert = list.inert = true;
    try {
      await write();
      channel.postMessage('refresh');
      if (!closed) {
        message = success;
      }
    } catch (error) {
      message = error instanceof ChannelPolicyError ? policyNotice : 'Decision not saved. Check the latest listing and try again.';
    } finally {
      saving = false;
      if (closed) channel.close();
      if (!closed) {
        controls.inert = list.inert = false;
        pendingFocus = {itemId: restoreItem};
        await refresh();
      }
    }
  }

  async function refresh() {
    if (closed) return;
    if (drawing || saving) { again = true; return; }
    drawing = true;
    again = false;
    try {
      const review = await readChannelReview(spaceId);
      if (closed) return;
      priority.setAttribute('aria-pressed', String(order === 'ranked'));
      newest.setAttribute('aria-pressed', String(order === 'newest'));
      if (!review) {
        title.textContent = 'Your morning brief';
        source.textContent = 'Import a trusted snapshot in Discovery to see your channel here.';
        status.textContent = 'No channel snapshot yet.';
        describeUndo();
        undo.disabled = priority.disabled = newest.disabled = true;
        list.replaceChildren();
        return;
      }
      const [spaces, entries, result] = await Promise.all([
        loadSpaces(), getAllEntries(), chrome.runtime.sendMessage({ type: 'SETTINGS_GET' }),
      ]);
      if (closed || again || saving) return;
      const {topicsCare, topicsIgnore} = result.settings;
      if (!Array.isArray(topicsCare) || !Array.isArray(topicsIgnore)) throw new Error('Unusable profile');
      const view = channelMorning(review, {
        spaces, entries, topicsCare, topicsIgnore, now: Date.now(),
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      });
      const stories = view[order];
      const count = stories.length;
      title.textContent = count ? count + (count === 1 ? ' topic match' : ' topic matches') : 'No new matches';
      const age = view.ageDays > 0 ? view.ageDays + (view.ageDays === 1 ? ' day ago' : ' days ago') :
        view.ageDays < 0 ? 'Check your clock' : 'Today';
      source.textContent = ['Local snapshot', age, new Date(view.observedAt).toLocaleString(), view.channelId].join(' · ');
      const { hidden, muted, noSignal } = view.exclusions;
      status.textContent = [message, coverageNotice(view.missedSlots), hidden + ' hidden', muted + ' muted',
        noSignal + ' without a match'].filter(Boolean).join(' · ');
      message = '';
      priority.disabled = newest.disabled = count < 2;
      const token = view.undoToken;
      undo.disabled = !token;
      describeUndo(view.undoLabel, view.undoDescription);
      undo.onclick = () => {
        if (token) void act(() => saveDecision(spaceId, '', '', 'undo', token), 'Decision undone.',
          review.feedback.at(-1)?.itemId);
      };
      const cards = document.createDocumentFragment();
      if (!count) {
        cards.append(el('p', 'Open Discovery to see all available listings and your review decisions.'));
        if (noSignal > 0) cards.append(el('p',
          'To match a topic, open the side panel and go to Settings → Skip topics and interests. ' +
          'Add a word from a video title to Priority topics.'));
      }
      for (const {lead, useful, reason} of stories) {
        const card = el('article', '', 'morning-story');
        card.dataset.briefVideo = lead.itemId;
        const heading = el('h3', lead.title);
        heading.dir = 'auto';
        const actions = el('div', '', 'channel-actions');
        const decide = (action: 'useful' | 'known') => void act(
          () => saveDecision(spaceId, lead.itemId, lead.revision, action, lead.seq),
          action === 'known' ? 'Hidden in this Space.' : 'Marked useful in this Space.',
        );
        const mark = button('Useful', () => decide('useful'));
        mark.disabled = useful;
        mark.setAttribute('aria-pressed', String(useful));
        const link = el('a', 'Watch on YouTube ↗');
        link.href = lead.canonicalUrl;
        link.rel = 'noopener noreferrer';
        link.target = '_blank';
        actions.append(mark, button('Already known', () => decide('known')), link);
        card.append(el('p', lead.publishedAt ? new Date(lead.publishedAt).toLocaleString() : 'Publication unknown'),
          heading, el('p', reason, 'morning-reason'), actions);
        cards.append(card);
      }
      // A file or settings change can also redraw the list while the user
      // is tabbing through it. Keep the same action on the same listing.
      const current = document.activeElement;
      const previous = current?.closest<HTMLElement>('[data-brief-video]');
      const hadFocus = previous && list.contains(previous);
      const oldAction = hadFocus ? Array.from(previous.querySelectorAll('button, a')).indexOf(current!) : -1;
      list.replaceChildren(cards);
      if (hadFocus && !pendingFocus) {
        const card = list.querySelector('[data-brief-video="' + CSS.escape(previous.dataset.briefVideo!) + '"]');
        const action = card?.querySelectorAll<HTMLElement>('button, a')[oldAction];
        (action && !action.matches(':disabled') ? action : open).focus();
      }
    } catch {
      if (closed) return;
      title.textContent = 'Brief unavailable';
      source.textContent = 'Check your local source and Space settings in Discovery.';
      status.textContent = 'Could not verify the saved snapshot or load this Space.';
      list.replaceChildren();
      describeUndo();
      undo.disabled = priority.disabled = newest.disabled = true;
    } finally {
      drawing = false;
      if (again && !closed) void refresh();
      else if (pendingFocus && !closed && !saving) {
        const { itemId } = pendingFocus;
        pendingFocus = undefined;
        // Do not steal focus if the user moved to a different control while saving.
        if (document.activeElement && document.activeElement !== document.body &&
            !host.contains(document.activeElement)) return;
        const restored = itemId && list.querySelector<HTMLElement>(
          '[data-brief-video="' + CSS.escape(itemId) + '"] button:enabled');
        const target = restored || (undo.disabled ? open : undo);
        target.focus();
        target.scrollIntoView({block: 'nearest'});
      }
    }
  }
  const wake = () => { if (document.visibilityState === 'visible') void refresh(); };
  const changed = (data: Record<string, chrome.storage.StorageChange>, area: string) => {
    if (area === 'local' && (data.chaptermind_settings || data[SPACES_STORAGE_KEY] ||
      data[WATCHLIST_REVISION_KEY] || Object.keys(data).some(k => k.startsWith('cm.discovery.')))) void refresh();
  };
  chrome.storage.onChanged.addListener(changed);
  document.addEventListener('visibilitychange', wake);
  void refresh();
  return () => {
    closed = true;
    stopFileIssue();
    if (!saving) channel.close();
    chrome.storage.onChanged.removeListener(changed);
    document.removeEventListener('visibilitychange', wake);
  };
}
