import { formatTimestamp } from '../../shared/chapters';
import { syncOwnerKey } from '../../shared/account-trash';
import { ACTIVE_SPACE_STORAGE_KEY, SPACES_STORAGE_KEY } from '../../shared/spaces';
import type { SemanticSegment } from '../../shared/semantic-search';
import { MAX_REVIEWED_PASSAGES, MeaningError } from '../../shared/semantic-transport';
import {
  CHANGED, openMeaningLibrary, SearchApiChoice, type MeaningLibrary, type MeaningReview, type SearchConsent,
} from '../semantic-library';
import { openOrSeekVideo } from '../messaging';
import { kbEntries, subscribe } from '../store';

const PAGE = 6;
const BILLING = 'A request already sent to OpenAI may still be billed.';

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text = '', cls = '') {
  const node = document.createElement(tag);
  node.className = cls;
  node.textContent = text;
  return node;
}

function button(label: string, run: () => void, primary = false) {
  const b = el('button', label, primary ? 'btn btn-primary meaning-action' : 'btn btn-secondary btn-sm');
  b.type = 'button';
  b.addEventListener('click', run);
  return b;
}

function actions(...items: HTMLElement[]) {
  const group = el('div', '', 'meaning-actions');
  group.append(...items);
  return group;
}

function detail(text: string) { return el('p', text, 'meaning-detail'); }

export function estimate(microUsd: number) { return 'US$' + (microUsd / 1_000_000).toFixed(6); }

export function cueTime(seconds: number) {
  const fraction = Math.floor((seconds - Math.floor(seconds)) * 1000 + 1e-7);
  return formatTimestamp(seconds) + (fraction ? '.' + String(fraction).padStart(3, '0').replace(/0+$/, '') : '');
}

type Screen = {
  root: HTMLElement;
  current: () => boolean;
  status: (text: string, warning?: boolean) => void;
  stop: (reason: string) => void;
  sending: (sent: boolean) => void;
};

function mount(screen: Screen, library: MeaningLibrary) {
  const { root, status, current } = screen;
  const videos = new Map(library.videos.map(v => [v.id, v]));
  const first = library.videos[0];
  const scope = 'Space · ' + library.spaceName;
  if (!first) {
    status(scope);
    root.replaceChildren(el('p', 'No synced videos with saved captions here. Refresh the Library or save captions in this Space.'));
    return;
  }
  const picked = new Map<string, Set<number>>();
  let video = first.id, page = 0, loading = 0, question = '';
  let passages: readonly SemanticSegment[] = [];
  const count = () => [...picked.values()].reduce((sum, indexes) => sum + indexes.size, 0);
  const title = (id: string) => {
    const source = videos.get(id)!;
    return [source.title, source.channel].filter(Boolean).join(' · ');
  };
  const cancel = () => button('Stop', () => screen.stop('Search stopped.'));
  const wait = (text: string) => {
    status(text);
    root.replaceChildren(cancel());
  };
  const fail = (error: unknown) => {
    if (current()) screen.stop(error instanceof MeaningError ? error.message : 'Could not verify this search. Refresh your Library.');
  };
  function source(segment: SemanticSegment, context: string) {
    const block = el('article', '', 'meaning-passage');
    const when = el('time', cueTime(segment.startSec));
    const label = el('strong', title(segment.video));
    const excerpt = el('p', segment.text);
    excerpt.dir = label.dir = 'auto';
    block.append(label, actions(when, detail(context)), excerpt);
    return block;
  }

  async function search(review: MeaningReview) {
    if (!current()) return;
    wait('Checking the saved captions and OpenAI connection…');
    try {
      const result = await review.send(true, review.preview.estimatedMicroUsd, () => {
        screen.sending(true);
        status('Sending one OpenAI request…');
      });
      if (!current() || !result.current()) return;
      screen.sending(false);
      status('OpenAI · 1 request · ' + result.inputTokens.toLocaleString() + ' input tokens');
      const list = el('div', '', 'meaning-list');
      for (const { segment, similarity } of result.hits) {
        const card = source(segment, 'Similarity ' + similarity.toFixed(3));
        const seek = button('Open at ' + cueTime(segment.startSec), async () => {
          if (seek.disabled || !current()) return;
          seek.disabled = true;
          try {
            await review.verifyJump(segment.video);
            if (current() && result.current()) await openOrSeekVideo(segment.video, segment.startSec);
          } catch (error) { fail(error); }
          finally { seek.disabled = false; }
        });
        seek.setAttribute('aria-label', 'Open ' + title(segment.video) + ' at ' + cueTime(segment.startSec));
        card.append(seek);
        list.append(card);
      }
      root.replaceChildren(el('p', review.preview.question, 'meaning-title'),
        detail(scope + ' · ' + count() + ' passages searched · Estimated maximum ' + estimate(review.preview.estimatedMicroUsd)),
        el('p', result.hits.length ? 'Closest saved passages' : 'No related passage found.', 'meaning-title'),
        detail('Ordered by embedding similarity. Check the original captions for relevance.'),
        button('Edit search', () => { review.cancel(); picker(); }), list);
    } catch (error) { fail(error); }
  }

  async function preview() {
    if (!current()) return;
    wait('Checking selected passages against your account…');
    try {
      const review = await library.review(question, [...picked].map(([video, indexes]) => ({ video, segments: [...indexes] })));
      if (!current()) { review.cancel(); return; }
      const v = review.preview;
      const price = estimate(v.estimatedMicroUsd);
      const list = el('div', '', 'meaning-list meaning-scroll');
      list.tabIndex = 0;
      list.setAttribute('role', 'region');
      list.setAttribute('aria-label', 'Reviewed passages');
      for (const segment of v.segments)
        list.append(source(segment, segment.cached ? 'Reused in this panel' : 'Included in request'));
      status('Review before sending');
      const confirm = button('Send one paid request', () => {
        if (confirm.disabled) return;
        confirm.disabled = true;
        void search(review);
      }, true);
      root.replaceChildren(el('p', 'Estimated maximum ' + price + ' · 1 OpenAI request', 'meaning-cost'),
        detail('text-embedding-3-small · 512 dimensions · ' + v.maxInputBytes.toLocaleString()
          + ' input bytes. Estimate assumes US$0.02 per million input tokens. Actual charges depend on OpenAI.'),
        el('p', 'Your question', 'meaning-title'), el('p', v.question),
        detail('OpenAI receives this question and ' + v.uncached + ' new passages. Titles, notes and translations stay out of the request.'),
        detail(v.notice), list, actions(button('Edit', () => { review.cancel(); picker(); }), confirm));
    } catch (error) { fail(error); }
  }

  function picker() {
    status(scope + ' · ' + videos.size + (videos.size === 1 ? ' synced video' : ' synced videos'));
    const field = el('input', '', 'input');
    field.type = 'search';
    field.autocomplete = 'off';
    field.maxLength = 500;
    field.placeholder = 'Describe an idea in your own words';
    field.value = question;
    const label = el('label', 'What are you looking for?');
    label.append(field);
    const select = el('select', '', 'input');
    for (const id of videos.keys()) select.append(new Option(title(id), id));
    select.value = video;
    const choose = el('label', 'Saved video');
    choose.append(select);
    const total = detail('');
    total.setAttribute('role', 'status');
    const list = el('div', '', 'meaning-list');
    const controls = actions();
    const next = button('Review passages and cost', () => void preview(), true);
    const clear = button('Clear selection', () => { picked.clear(); showPage(); });

    function update() {
      const n = count();
      total.textContent = n + ' / ' + MAX_REVIEWED_PASSAGES + ' passages · ' + picked.size + ' / 12 videos selected';
      for (const option of select.options) {
        const size = picked.get(option.value)?.size;
        option.textContent = (size ? '(' + size + ') ' : '') + title(option.value);
      }
      clear.disabled = !n;
      next.disabled = !n || !question.trim();
      for (const input of list.querySelectorAll('input')) {
        input.disabled = !input.checked && (n >= MAX_REVIEWED_PASSAGES || !picked.has(video) && picked.size >= 12);
      }
    }

    function showPage() {
      list.replaceChildren();
      controls.replaceChildren();
      const start = page * PAGE;
      const slice = passages.slice(start, start + PAGE);
      const previous = button('Previous', () => { page--; showPage(); });
      previous.disabled = !page;
      const more = button('Next', () => { page++; showPage(); });
      more.disabled = start + PAGE >= passages.length;
      const toggle = button('', () => {
        const part = picked.get(video) ?? new Set<number>();
        const all = slice.every(s => part.has(s.index));
        for (const s of slice) {
          if (all) part.delete(s.index);
          else part.add(s.index);
        }
        if (part.size) picked.set(video, part);
        else picked.delete(video);
        showPage();
      });
      function updatePage() {
        update();
        const extra = slice.filter(s => !picked.get(video)?.has(s.index)).length;
        toggle.textContent = extra ? 'Select page' : 'Clear page';
        toggle.disabled = count() + extra > MAX_REVIEWED_PASSAGES || !picked.has(video) && picked.size >= 12;
      }
      for (const s of slice) {
        const choice = el('label', '', 'meaning-choice');
        const text = el('span');
        text.dir = 'auto';
        text.append(el('time', cueTime(s.startSec)), document.createTextNode('  ' +
          (s.text.length > 150 ? s.text.slice(0, 149) + '…' : s.text)));
        const box = el('input');
        box.type = 'checkbox';
        box.checked = !!picked.get(video)?.has(s.index);
        box.onchange = () => {
          const selected = picked.get(video) ?? new Set<number>();
          if (box.checked) selected.add(s.index);
          else selected.delete(s.index);
          if (selected.size) picked.set(video, selected);
          else picked.delete(video);
          updatePage();
        };
        choice.append(box, text);
        list.append(choice);
      }
      if (passages.length > 0) {
        controls.append(detail((start + 1) + '–' + (start + slice.length) + ' of ' + passages.length));
        if (passages.length > PAGE) controls.append(previous, more);
        controls.append(toggle);
      }
      updatePage();
    }

    async function load() {
      const request = ++loading;
      const id = video;
      controls.replaceChildren();
      list.replaceChildren(detail('Reading saved captions…'));
      update();
      try {
        const result = await library.passages(id);
        if (!current() || request !== loading || !list.isConnected) return;
        passages = result;
        showPage();
      } catch (error) {
        if (current() && request === loading && list.isConnected) fail(error);
      }
    }
    field.oninput = () => { question = field.value; update(); };
    select.onchange = () => { video = select.value; page = 0; passages = []; void load(); };
    root.replaceChildren(detail('Choose original caption passages. Only the reviewed selection is searched. '
      + 'OpenAI charges for each question. Vectors are reused until this panel closes.'),
      label, choose, controls, list, total, actions(clear, next));
    void load();
  }

  picker();
}

/** Incoming writes, account switches and CM-102 Space revisions invalidate all in-memory results. */
export function invalidatesMeaning(changes: Record<string, chrome.storage.StorageChange>, area: string) {
  return Object.keys(changes).some(key => {
    if (area === 'session') {
      if (key !== 'cm.sync.verified-session') return key.startsWith('chaptermind.account.v1:');
      const { oldValue, newValue } = changes[key]!;
      return !!oldValue && (oldValue.owner !== newValue?.owner || oldValue.version !== newValue?.version);
    }
    if (area !== 'local') return false;
    if (key.startsWith('cm.sync.1.')) {
      const relevant = (state: Record<string, unknown> | undefined) => state && [state.enabled, state.accountLibrary,
        state.shareAI, state.enrollingAI, state.ai, state.items];
      return JSON.stringify(relevant(changes[key]?.oldValue)) !== JSON.stringify(relevant(changes[key]?.newValue));
    }
    return [syncOwnerKey, ACTIVE_SPACE_STORAGE_KEY, SPACES_STORAGE_KEY, 'chaptermind_settings',
      'chaptermind_watchlist_revision_v1'].includes(key);
  });
}

export function bindMeaningSearch() {
  const panel = document.querySelector<HTMLDetailsElement>('#kb-semantic');
  const account = document.getElementById('account-moments');
  const tab = document.getElementById('tab-kb');
  const root = document.getElementById('meaning-content');
  const notice = document.getElementById('meaning-status');
  if (!panel || !account || !root || !notice || !tab) return;
  let controller: AbortController | undefined;
  let expiry: ReturnType<typeof setTimeout>;
  let attempted = false;
  const visible = () => panel.open && !account.hidden && tab.classList.contains('active') && !document.hidden;
  const status = (text: string, warning = false) => {
    notice.textContent = text;
    notice.toggleAttribute('data-warning', warning);
  };
  const stop = (reason: string) => {
    controller?.abort();
    controller = undefined;
    clearTimeout(expiry);
    root.replaceChildren();
    status([reason, attempted ? BILLING : ''].filter(Boolean).join(' '), true);
    if (visible()) root.append(button('Start again', () => void start()));
  };
  const start = async (consent?: SearchConsent) => {
    if (!visible()) return;
    controller?.abort();
    clearTimeout(expiry);
    controller = new AbortController();
    const signal = controller.signal;
    const current = () => visible() && !signal.aborted;
    status('Checking your account Library…' + (attempted ? ' ' + BILLING : ''));
    root.replaceChildren(button('Stop', () => stop('Search stopped.')));
    try {
      const library = await openMeaningLibrary(kbEntries, signal, visible, consent);
      if (!current()) return;
      expiry = setTimeout(() => stop(CHANGED), Math.min(2_147_483_647, Math.max(0, library.expires - Date.now())));
      attempted = false;
      mount({ root, status, stop, current, sending: flag => { attempted = flag; } }, library);
    } catch (error) {
      if (!current()) return;
      if (error instanceof SearchApiChoice) {
        status(error.message);
        const choose = button('Use OpenAI for search', () => {
          if (current() && !choose.disabled) {
            choose.disabled = true;
            void start('openai-for-this-panel');
          }
        }, true);
        root.replaceChildren(
          detail('OpenAI bills searches separately from chat subscriptions. You’ll review the passages and cost before sending.'),
          choose, detail('Only while this search is open. Your settings stay the same.'),
        );
        return;
      }
      stop(error instanceof MeaningError ? error.message : 'Refresh the account Library and check your connection.');
    }
  };
  const invalidate = () => { if (controller) stop(CHANGED); };
  const close = () => {
    stop('');
    panel.open = false;
  };
  panel.addEventListener('toggle', () => { if (panel.open) void start(); else stop(''); });
  panel.addEventListener('keydown', e => {
    if (e.key === 'Escape' && panel.open) { e.preventDefault(); close(); panel.querySelector('summary')?.focus(); }
  });
  document.addEventListener('visibilitychange', () => { if (document.hidden && panel.open) close(); });
  window.addEventListener('pagehide', close);
  const observer = new MutationObserver(() => { if (panel.open && !visible()) close(); });
  observer.observe(tab, { attributes: true, attributeFilter: ['class'] });
  observer.observe(account, { attributes: true, attributeFilter: ['hidden'] });
  subscribe(key => { if (key === 'kbEntries' || key === 'settings') invalidate(); });
  chrome.storage.onChanged.addListener((changes, area) => { if (invalidatesMeaning(changes, area)) invalidate(); });
}
