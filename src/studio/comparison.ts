import { activeFeedback, buildBrief, type Feedback, type Story } from '../shared/discovery/brief';
import { loadComparison, sourceFailures, withoutLecture, type MorningDay, type Scenario } from '../shared/discovery/comparison';
import { inspectJournal, openJournal, updateJournal, type Journal } from '../shared/discovery/journal';
import { latestAction, type Change } from '../shared/discovery/reviews';

const watchId = 'lecture-memory';
const channelName = 'cm-comparison-v1';
const feedNames: Record<string, string> = { lab: 'Video lab', rel: 'Release notes', bench: 'Benchmarks' };
const sourceName = (id: string) => feedNames[id] ?? id;
type Order = 'newest' | 'priority';

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text = '', className = '', selector = '') {
  const node = document.createElement(tag);
  node.textContent = text;
  node.className = className;
  if (selector) node.dataset.compare = selector;
  return node;
}

function button(label: string, key: string, click: () => void, disabled = false) {
  const node = el('button', label, 'btn btn-sm', key);
  node.type = 'button';
  node.disabled = disabled;
  node.onclick = click;
  return node;
}

function attribution(story: Story) {
  const details = el('details', '', '', 'attribution');
  details.append(el('summary', `Inspect listings (${story.members.length})`));
  const links = new Set<string>();
  const videos = new Set<string>();
  for (const member of story.members) {
    const mirror = links.has(member.canonicalUrl) || (member.kind === 'video' && videos.has(member.itemId));
    links.add(member.canonicalUrl);
    if (member.kind === 'video') videos.add(member.itemId);
    const kind = mirror ? 'Mirror' : member.kind === 'benchmark' ? 'Independent benchmark' : member.kind;
    details.append(el('strong', `${kind} · ${sourceName(member.publisherId)}`), el('p', member.title));
    if (member.description) details.append(el('p', member.description));
    details.append(el('p', `${member.publishedAt?.slice(0, 10) ?? 'Date unknown'} · ${member.canonicalUrl}`),
      el('code', `${member.feedId} · event ${member.seq} · revision ${member.revision.slice(0, 12)}`));
  }
  return details;
}

export function mountComparison(root: HTMLElement, spaceId: string): () => void {
  let day: MorningDay = 1;
  let scenario: Scenario = 'normal';
  let order: Order = 'newest';
  let withdrawn = false;
  let live = true;
  let busy = false;
  let refreshNeeded = false;
  const changes = new BroadcastChannel(channelName);
  const status = el('p', 'Opening the local comparison…', 'morning-status', 'status');
  status.setAttribute('role', 'status');
  const content = el('div', '', 'morning-body');
  root.replaceChildren(status, content);

  function focus(selector: string) {
    root.querySelector<HTMLElement>(`[data-compare="${selector}"]:not(:disabled)`)?.focus();
  }

  async function run(work: () => Promise<Journal>, target: MorningDay, message: string, restore?: string) {
    if (!live || busy) return;
    busy = true;
    content.inert = true;
    content.setAttribute('aria-busy', 'true');
    try {
      const journal = await work();
      if (!live) return;
      if (journal.input.spaceId !== spaceId || journal.input.watchId !== watchId) throw new Error('Wrong scope');
      draw(journal, target);
      day = target;
      const missing = sourceFailures(journal.input);
      const prefix = missing.length === 3 ? 'Coverage unavailable' : 'Partial coverage';
      status.textContent = missing.length ? prefix + ' · Missing ' + missing.map(sourceName).join(', ') : message;
    } catch {
      if (!live) return;
      status.textContent = 'Local data changed or could not be read. The last view may be stale. ';
      content.querySelectorAll('button').forEach(node => { node.disabled = true; });
      status.append(button('Reload saved state', 'retry', () => load(target, `day-${target}`)));
      restore = 'retry';
    } finally {
      busy = false;
      content.inert = false;
      content.removeAttribute('aria-busy');
      if (live && refreshNeeded) {
        refreshNeeded = false;
        load(day);
      } else if (live && restore) focus(restore);
    }
  }

  function load(target: MorningDay, focusKey?: string, reload = false) {
    void run(async () => {
      const input = await loadComparison(target, spaceId, scenario);
      const degraded = scenario !== 'normal' || sourceFailures(input).length > 0;
      const reading = withdrawn && target === 2 && !reload;
      const journal = degraded || reading ? await inspectJournal(input) : await openJournal(input);
      if (reload && !degraded) withdrawn = false;
      return journal;
    }, target,
      `Morning ${target} · Fictional sources · No live feeds or model calls`, focusKey);
  }

  changes.onmessage = ({ data }) => {
    if (!live || data?.spaceId !== spaceId || data.watchId !== watchId) return;
    if (busy) refreshNeeded = true;
    else load(day);
  };

  function draw(saved: Journal, selectedDay: MorningDay) {
    const withholding = selectedDay === 2 && withdrawn && scenario !== 'empty';
    const journal: Journal = withholding ? {
      input: withoutLecture(saved.input), feedback: saved.feedback, version: saved.version,
      readOnly: saved.readOnly ?? { previouslyReviewed: !!saved.reviewed, reviewedAt: saved.reviewed?.reviewedAt },
    } : saved;
    const { input, feedback, reviewed, readOnly } = journal;
    const data = buildBrief({ ...input, feedback });
    const stories = order === 'priority' ? data.ranked : data.newest;
    const last = latestAction(feedback);
    const counts = data.exclusions;
    const decide = (change: Change, message: string, restore = 'undo') => {
      void run(async () => {
        const updated = await updateJournal(journal, change);
        // A write may commit after the user switches Spaces and closes this channel.
        const channel = live ? changes : new BroadcastChannel(channelName);
        channel.postMessage({ spaceId, watchId });
        if (!live) channel.close();
        return updated;
      }, selectedDay, message, restore);
    };

    const hero = el('section', '', 'morning-hero');
    const heading = el('div', '', 'morning-line');
    const days = el('div', '', 'morning-actions');
    for (const d of [1, 2] as const) {
      const choice = button(`Morning ${d}`, `day-${d}`, () => load(d, `day-${d}`));
      choice.setAttribute('aria-pressed', String(selectedDay === d));
      days.append(choice);
    }
    heading.append(days, el('span', new Date(input.now).toISOString().slice(0, 16).replace('T', ' ') + ' UTC', 'morning-kicker'));
    hero.append(heading, el('h2', 'Can a 12 GB GPU transcribe a whole lecture?'),
      el('p', 'Compare the listings by workload and duration. Metadata alone cannot establish the memory limit.'));

    const coverage = el('section', '', '', 'coverage');
    coverage.append(el('strong', `${data.coverage} · ${data.statuses.length} sources · ${data.pending} pending`));
    for (const s of data.statuses) {
      const row = el('div', '', 'morning-line', 'source');
      const cutoff = s.cursor < s.floor ? 'No retained events' :
        withholding && s.feedId === 'lab' ? 'Events 1–3 · Event 4 withdrawn' : `Events ${s.floor}–${s.cursor}`;
      row.append(el('span', `${sourceName(s.feedId ?? 'Unknown')} · ${s.coverage}`), el('span',
        [cutoff, s.floor > 1 && `missing 1–${s.floor - 1}`, s.pending && `${s.pending} pending`,
          s.retryAt && `retry ${s.retryAt}`].filter(Boolean).join(' · ')));
      coverage.append(row);
    }
    const drills = el('div', '', 'morning-actions', 'scenarios');
    drills.setAttribute('role', 'group');
    drills.setAttribute('aria-label', 'Simulate feed coverage');
    drills.append(el('strong', 'Test coverage'));
    for (const [mode, label] of [['normal', 'Reload feeds'], ['missing-benchmarks', 'Lose benchmarks'],
      ['outage', 'Lose all feeds'], ['empty', 'Successful empty poll']] as const) {
      const control = button(label, mode, () => {
        scenario = mode;
        load(selectedDay, mode, mode === 'normal');
      });
      control.setAttribute('aria-pressed', String(mode === scenario));
      drills.append(control);
    }
    hero.append(coverage, drills);

    // Link the two eligible listings for inspection only. Neither scored order
    // receives an extra story or a synthetic ranking signal.
    if (selectedDay === 2 && scenario !== 'empty') {
      const videos = data.ranked.map(s => s.lead).filter(e => e.feedId === 'lab' && e.kind === 'video');
      const clip = videos.find(e => e.itemId === 'cmPilot0001');
      const lecture = videos.find(e => e.itemId === 'cmPilot0002');
      const evidence = el('details', '', '', 'duration');
      const count = Number(!!clip) + Number(!!lecture);
      const summary = el('summary', `Compare clip lengths · ${count} eligible ${count === 1 ? 'listing' : 'listings'}`, '', 'inspect-duration');
      evidence.append(summary);
      const supported = clip && lecture;
      evidence.append(el('strong', supported ?
        'Supported by the listings · The short clip finished and the lecture reportedly ran out of memory.' :
        'Unresolved · Both listings are needed to compare durations.', '', 'answer'));
      for (const event of [clip, lecture]) {
        if (!event) continue;
        const source = el('div', '', '', 'duration-source');
        source.append(el('strong', event === clip ? 'Short clip' : 'Full lecture'),
          el('p', event.description ?? 'Description unavailable'),
          el('code', `Video lab · ${event.publishedAt?.slice(0, 10)} · Event ${event.seq} · Revision ${event.revision.slice(0, 12)}`));
        evidence.append(source);
      }
      evidence.append(el('p', 'Actual GPU requirements remain unverified. Compare peak memory for both durations with identical settings.'));
      const actions = el('div', '', 'morning-actions');
      if (supported) actions.append(button('Withdraw lecture evidence', 'withdraw', () => {
        withdrawn = true;
        draw(journal, selectedDay);
        status.textContent = 'Lecture evidence withdrawn. The duration comparison is unresolved.';
        focus('inspect-duration');
      }));
      actions.append(button('Close comparison', 'close-duration', () => { evidence.open = false; summary.focus(); }));
      evidence.append(actions);
      evidence.open = withholding;
      hero.append(evidence);
    }
    if (readOnly) {
      const lastReview = readOnly.reviewedAt ? 'Last reviewed ' + readOnly.reviewedAt :
        readOnly.previouslyReviewed ? 'Prior review saved without a timestamp' : 'No review saved for this morning';
      const reason = scenario === 'empty' ? 'Successful empty poll · No matching leads.' :
        withholding ? 'Lecture evidence withdrawn · Read-only comparison.' :
        'Missing evidence · The conclusion remains unresolved.';
      hero.append(el('p', reason + ' ' + lastReview + '. Reload feeds to resume decisions.', 'morning-note', 'readonly'));
    }

    const tools = el('div', '', 'morning-actions');
    for (const value of ['newest', 'priority'] as const) {
      const choice = button(value === 'newest' ? 'Newest first' : 'Priority order', value, () => {
        order = value;
        draw(journal, selectedDay);
        focus(value);
      });
      choice.setAttribute('aria-pressed', String(value === order));
      tools.append(choice);
    }
    const reviewedNow = reviewed?.order === order && reviewed.actionCount === feedback.length;
    if (!readOnly) tools.append(button('Undo last action', 'undo', () => {
      if (last) decide({ ...last, action: 'undo', targetId: last.id, id: crypto.randomUUID() },
        'Last decision undone across both mornings.', order);
    }, !last), button(reviewedNow ? 'Reviewed' : 'Mark reviewed', 'review', () => {
      decide({ action: 'seen', order, ids: stories.map(s => s.id) }, 'Review saved for this morning.', order);
    }, reviewedNow));

    const useful = activeFeedback({ spaceId, watchId, feedback }).filter(f => f.action === 'useful');
    const list = el('div', '', 'morning-list', 'list');
    for (const [index, story] of stories.entries()) {
      const item = story.lead;
      const card = el('article', '', 'morning-story', 'card');
      card.setAttribute('aria-label', item.title);
      const rank = el('div', '', 'morning-line');
      rank.append(el('span', `0${index + 1} / ${sourceName(item.publisherId)}`, 'morning-kicker'),
        el('span', `Latest · ${story.latestDay ?? 'Unknown'}`));
      card.append(rank, el('h3', item.title), el('p', item.description ?? 'No description supplied.'));
      if (story.copies) card.append(el('small', `${story.copies} ${story.copies === 1 ? 'mirror' : 'mirrors'} · No additional confirmation`));
      const benchmark = story.members.find(m => m.kind === 'benchmark');
      if (benchmark && story.members.length > story.copies + 1) {
        card.append(el('strong', 'Independent benchmark · Compare the reported limits'),
          el('p', benchmark.title + (benchmark.description ? ' · ' + benchmark.description : '')));
      }
      const alternate = order === 'newest' ? data.ranked : data.newest;
      const position = alternate.findIndex(s => s.id === story.id);
      if (position !== index) {
        const secondOrder = order === 'newest' ? 'priority order' : 'newest first';
        card.append(el('p', `With ${secondOrder} · ${position < 0 ? 'outside the top five' : '#' + (position + 1)}`, 'morning-reason'));
      }
      card.append(el('p', story.reason + (story.mayUpdate ? ' · Possible update, unverified' : ''), 'morning-reason'),
        attribution(story));
      const actions = el('div', '', 'morning-actions');
      function action(kind: 'useful' | 'known' | 'mute'): Feedback {
        return { action: kind, id: crypto.randomUUID(), spaceId, watchId, feedId: item.feedId,
          itemId: item.itemId, revision: item.revision };
      }
      const mute = button('Mute source', 'mute', () => {
        content.querySelector('[data-compare="preview"]')?.remove();
        const change = action('mute');
        const after = buildBrief({ ...input, feedback: [...feedback, change] });
        const projected = order === 'priority' ? after.ranked : after.newest;
        const affected = after.exclusions.muted - counts.muted;
        const preview = el('div', '', 'morning-actions', 'preview');
        const cancel = button('Cancel', 'cancel', () => { preview.remove(); mute.focus(); });
        preview.append(el('strong', `Mute ${sourceName(item.feedId)} in this Space across both mornings and future revisions?`),
          el('p', `${affected} more ${affected === 1 ? 'listing' : 'listings'} muted this morning. ` +
            `Visible leads after muting (${projected.length}) · ${projected.map(s => s.lead.title).join(' → ') || 'None'}`),
          cancel, button('Confirm mute', 'confirm', () => decide(change, 'Source muted in this Space.')));
        card.append(preview);
        cancel.focus();
      });
      // A grouped mirror may be useful while the lead revision is still unreviewed.
      const flagged = useful.some(f => f.feedId === item.feedId && f.itemId === item.itemId && f.revision === item.revision);
      actions.append(button(flagged ? 'Flagged useful' : 'Useful', 'useful',
        () => decide(action('useful'), 'Flagged for review without changing the order.'), flagged),
        button('Already known', 'known', () => decide(action('known'), 'Hidden this revision and matching mirrors in this Space.')), mute);
      if (!readOnly) card.append(actions);
      list.append(card);
    }
    if (!stories.length && !readOnly) list.append(el('p', data.coverage === 'Current' ? 'No matching leads.' :
      'No visible leads. Coverage is incomplete.'));
    const summary = el('section', '', 'morning-replay');
    summary.append(el('p', data.next ? `Next in priority · ${data.next.lead.title} · ${data.next.reason}` :
      data.coverage === 'Current' ? 'No further priority lead.' : 'Further leads may be missing.', '', 'next'),
      el('p', `${stories.length} shown · ${counts.belowCut} below cut · ${counts.copies} copies · ${counts.hidden} hidden · ` +
        `${counts.muted} muted · ${counts.noSignal} without a match · ${counts.invalid} invalid`, 'morning-reason', 'counts'));
    if (reviewed && !readOnly) {
      const prior = el('details', '', '', 'reviewed');
      prior.append(el('summary', `Morning ${selectedDay} · Last reviewed order · ${reviewed.order}`),
        el('p', reviewed.titles.join(' → ') || 'No visible leads'));
      summary.append(prior);
    }
    content.replaceChildren(hero, tools,
      el('p', order === 'newest' ? 'Newest first uses the most recent publication in each group.' :
        'Priority puts stronger matches first, then possible updates and publication date.'),
      el('p', readOnly ? 'Read-only preview. Your saved morning is unchanged.' : 'Feedback applies to both mornings in this Space on this device. Reviews are saved separately by day.', 'morning-reason'),
      list, summary);
  }

  load(day);
  return () => {
    live = false;
    changes.close();
    root.replaceChildren();
  };
}
