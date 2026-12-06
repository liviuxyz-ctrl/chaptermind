/**
 * "+ CM" thumbnail slots on recycled YouTube cards. YouTube reuses card elements (feed refresh,
 * infinite scroll), so a card that already has a slot may now show another video. The scanner
 * must rebuild the slot (button id, click handler, watchlist badge) for the new video.
 * Runs on a minimal fake DOM (no jsdom in this repo).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ sent: [] as any[], attached: [] as any[] }));
vi.mock('../src/content/state', () => ({ IS_HEADLESS_TAB: false }));
vi.mock('../src/content/runtime', () => ({
  sendRuntimeMessage: async (m: any) => {
    h.sent.push(m);
    return { ok: true, job: { videoId: m.urlOrId, status: 'queued' }, jobs: [] };
  },
}));
vi.mock('../src/content/hud/watchlist-badge', () => ({
  attachWatchlistBadge: (slot: unknown, vid: string, title: string, channel?: string) => h.attached.push({ slot, vid, title, channel }),
}));

import { reattachWatchlistBadges, scanThumbnailQueueButtons } from '../src/content/hud/thumbnails';

// ---- minimal DOM -------------------------------------------------------------------------------
type Compound = { tag?: string; id?: string; classes: string[]; attrs: Array<{ name: string; contains?: string }> };

function parseCompound(s: string): Compound {
  const out: Compound = { classes: [], attrs: [] };
  const re = /^[a-z][\w-]*|#[\w-]+|\.[\w-]+|\[([\w-]+)(?:\*="([^"]*)")?\]/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) {
    const t = m[0];
    if (t.startsWith('#')) out.id = t.slice(1);
    else if (t.startsWith('.')) out.classes.push(t.slice(1));
    else if (t.startsWith('[')) out.attrs.push({ name: m[1]!, contains: m[2] });
    else out.tag = t.toLowerCase();
  }
  return out;
}

class FakeNode {
  children: FakeNode[] = [];
  parentElement: FakeNode | null = null;
  id = '';
  className = '';
  title = '';
  type = '';
  href = '';
  dataset: Record<string, string | undefined> = {};
  private ownText = '';
  listeners: Record<string, Array<(e: unknown) => void>> = {};
  constructor(public tagName: string) {}
  get classList() {
    const self = this;
    const list = () => self.className.split(/\s+/).filter(Boolean);
    return {
      add: (...c: string[]) => (self.className = [...new Set([...list(), ...c])].join(' ')),
      remove: (...c: string[]) => (self.className = list().filter((x) => !c.includes(x)).join(' ')),
      contains: (c: string) => list().includes(c),
    };
  }
  get textContent(): string {
    return this.ownText + this.children.map((c) => c.textContent).join('');
  }
  set textContent(v: string) {
    this.ownText = v;
    this.children = [];
  }
  get isConnected(): boolean {
    let n: FakeNode | null = this;
    while (n.parentElement) n = n.parentElement;
    return n === root;
  }
  appendChild(c: FakeNode) {
    c.remove();
    c.parentElement = this;
    this.children.push(c);
    return c;
  }
  insertBefore(c: FakeNode, ref: FakeNode) {
    c.remove();
    c.parentElement = this;
    this.children.splice(this.children.indexOf(ref), 0, c);
    return c;
  }
  remove() {
    if (this.parentElement) this.parentElement.children = this.parentElement.children.filter((x) => x !== this);
    this.parentElement = null;
  }
  addEventListener(type: string, fn: (e: unknown) => void) {
    (this.listeners[type] ??= []).push(fn);
  }
  click() {
    const e = { preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {} };
    for (const fn of this.listeners.click ?? []) fn(e);
  }
  private matchesCompound(c: Compound): boolean {
    if (c.tag && this.tagName !== c.tag) return false;
    if (c.id && this.id !== c.id) return false;
    if (!c.classes.every((x) => this.classList.contains(x))) return false;
    return c.attrs.every(({ name, contains }) => {
      const v = name === 'href' ? this.href : name.startsWith('data-') ? this.dataset[name.slice(5).replace(/-(\w)/g, (_, x) => x.toUpperCase())] : undefined;
      return v !== undefined && v !== '' && (contains === undefined || v.includes(contains));
    });
  }
  matches(selector: string): boolean {
    return selector.split(',').some((part) => {
      const chain = part.trim().split(/\s+/).map(parseCompound);
      if (!this.matchesCompound(chain[chain.length - 1]!)) return false;
      let anc = this.parentElement;
      for (let i = chain.length - 2; i >= 0; i--) {
        while (anc && !anc.matchesCompound(chain[i]!)) anc = anc.parentElement;
        if (!anc) return false;
        anc = anc.parentElement;
      }
      return true;
    });
  }
  querySelectorAll(selector: string): FakeNode[] {
    const out: FakeNode[] = [];
    const walk = (n: FakeNode) => {
      for (const c of n.children) {
        if (c.matches(selector)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector: string): FakeNode | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  closest(selector: string): FakeNode | null {
    let n: FakeNode | null = this;
    while (n && !n.matches(selector)) n = n.parentElement;
    return n;
  }
}

let root: FakeNode;
function el(tag: string, props: Partial<Pick<FakeNode, 'id' | 'className' | 'href'>> & { text?: string } = {}, ...kids: FakeNode[]) {
  const n = new FakeNode(tag);
  if (props.id) n.id = props.id;
  if (props.className) n.className = props.className;
  if (props.href) n.href = props.href;
  if (props.text) n.textContent = props.text;
  for (const k of kids) n.appendChild(k);
  return n;
}

const A = 'AAAAAAAAAAA';
const B = 'BBBBBBBBBBB';

function makeCard(vid: string, title: string) {
  const thumb = el('a', { id: 'thumbnail', href: `https://www.youtube.com/watch?v=${vid}` });
  const titleLink = el('a', { id: 'video-title', href: `https://www.youtube.com/watch?v=${vid}`, text: title });
  const menu = el('div', { id: 'menu' });
  const card = el('ytd-rich-item-renderer', {}, thumb, el('div', { id: 'details' }, el('h3', {}, titleLink), el('div', { className: 'menu-row' }, menu)));
  return { card, thumb, titleLink, menu };
}
function recycle(c: ReturnType<typeof makeCard>, vid: string, title: string) {
  c.thumb.href = `https://www.youtube.com/watch?v=${vid}`;
  c.titleLink.href = `https://www.youtube.com/watch?v=${vid}`;
  c.titleLink.textContent = title;
}

beforeEach(() => {
  h.sent.length = 0;
  h.attached.length = 0;
  root = new FakeNode('html');
  const head = new FakeNode('head');
  const body = new FakeNode('body');
  root.appendChild(head);
  root.appendChild(body);
  vi.stubGlobal('document', {
    head,
    body,
    documentElement: root,
    createElement: (t: string) => new FakeNode(t),
    getElementById: (id: string) => root.querySelector(`#${id}`),
    querySelectorAll: (s: string) => root.querySelectorAll(s),
  });
  vi.stubGlobal('window', { setTimeout, clearTimeout });
});
afterEach(() => vi.unstubAllGlobals());

describe('thumbnail "+ CM" slots on recycled cards', () => {
  it('rebuilds the slot when the card now shows another video (button id, click, watchlist badge)', async () => {
    const c = makeCard(A, 'Title A');
    (document as any).body.appendChild(c.card);
    scanThumbnailQueueButtons();
    const btnA = c.card.querySelector('.cm-thumb-queue-btn')!;
    expect(btnA.dataset.cmVid).toBe(A);
    expect(h.attached.map((x) => x.vid)).toEqual([A]);

    // Same video on the next scan: nothing is rebuilt.
    scanThumbnailQueueButtons();
    expect(c.card.querySelector('.cm-thumb-queue-btn')).toBe(btnA);
    expect(h.attached).toHaveLength(1);

    // YouTube reuses the card for video B.
    recycle(c, B, 'Title B');
    scanThumbnailQueueButtons();
    const btns = c.card.querySelectorAll('.cm-thumb-queue-btn');
    expect(btns).toHaveLength(1);
    expect(c.card.querySelectorAll('.cm-thumb-slot')).toHaveLength(1);
    const btnB = btns[0]!;
    expect(btnB).not.toBe(btnA);
    expect(btnB.dataset.cmVid).toBe(B);
    expect(btnA.isConnected).toBe(false);
    expect(h.attached.at(-1)).toMatchObject({ vid: B, title: 'Title B' });
    expect(h.attached.at(-1)!.slot).toBe(btnB.parentElement);

    // Clicking queues B, not the previous video.
    btnB.click();
    await Promise.resolve();
    expect(h.sent).toEqual([{ type: 'QUEUE_ADD', urlOrId: B, title: 'Title B', channelName: undefined }]);
  });

  it('keeps the slot while the card has no readable video link (mid re-render)', () => {
    const c = makeCard(A, 'Title A');
    (document as any).body.appendChild(c.card);
    scanThumbnailQueueButtons();
    const btn = c.card.querySelector('.cm-thumb-queue-btn');
    c.thumb.href = 'https://www.youtube.com/watch';
    c.titleLink.href = 'https://www.youtube.com/watch';
    scanThumbnailQueueButtons();
    expect(c.card.querySelector('.cm-thumb-queue-btn')).toBe(btn);
  });

  it('reattachWatchlistBadges re-attaches every existing slot with its stored video and title', () => {
    const c1 = makeCard(A, 'Title A');
    const c2 = makeCard(B, 'Title B');
    (document as any).body.appendChild(c1.card);
    (document as any).body.appendChild(c2.card);
    scanThumbnailQueueButtons();
    h.attached.length = 0;
    reattachWatchlistBadges();
    expect(h.attached.map((x) => [x.vid, x.title])).toEqual([
      [A, 'Title A'],
      [B, 'Title B'],
    ]);
  });
});
