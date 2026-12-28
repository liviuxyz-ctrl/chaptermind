/** Repeats a scroll, click or typed text from one panel in the others, so versions stay comparable. */

/** A path to `el` from its nearest ancestor with an id. */
function pathTo(el: Element): string {
  const parts: string[] = [];
  let node: Element | null = el;
  while (node && !node.id && node.parentElement) {
    const { localName } = node;
    const same = [...node.parentElement.children].filter((child) => child.localName === localName);
    parts.unshift(`${localName}:nth-of-type(${same.indexOf(node) + 1})`);
    node = node.parentElement;
  }
  parts.unshift(node?.id ? `#${CSS.escape(node.id)}` : ':root');
  return parts.join(' > ');
}

/** `frames` returns the current panels; `enabled` is read on every event. Call once per loaded frame. */
export function syncPanel(frame: HTMLIFrameElement, frames: () => HTMLIFrameElement[], enabled: () => boolean) {
  const win = frame.contentWindow!;
  const doc = frame.contentDocument!;
  const others = () => (enabled() ? frames().filter((f) => f !== frame && f.contentDocument) : []);

  // Only the panel under the pointer or with keyboard focus leads. The others' scrolls are echoes.
  let leading = false;
  const lead = () => {
    for (const f of frames()) f.dispatchEvent(new Event('mock-follow'));
    leading = true;
  };
  frame.addEventListener('mock-follow', () => (leading = false));
  for (const type of ['pointerenter', 'pointerdown', 'wheel', 'touchstart', 'keydown']) {
    doc.documentElement.addEventListener(type, (e) => e.isTrusted && lead(), { capture: true, passive: true });
  }

  win.addEventListener(
    'scroll',
    (e) => {
      if (!leading) return;
      const page = e.target === doc;
      const from = page ? doc.scrollingElement! : (e.target as Element);
      const path = pathTo(from);
      for (const other of others()) {
        const to = page ? other.contentDocument!.scrollingElement : other.contentDocument!.querySelector(path);
        to?.scrollTo({ top: from.scrollTop, left: from.scrollLeft, behavior: 'instant' });
      }
    },
    { capture: true, passive: true }
  );

  doc.addEventListener(
    'click',
    (e) => {
      // Scripted clicks are repeats from another panel; repeating them again would never end.
      const from = e.isTrusted && (e.target as Element).closest?.('button, a, summary, label, input, select, [role]');
      if (!from) return;
      const path = pathTo(from);
      for (const other of others()) {
        const to = other.contentDocument!.querySelector<HTMLElement>(path);
        // A version may not have this control; never press a different one that took its place.
        if (to?.localName === from.localName && to.textContent === from.textContent) to.click();
      }
    },
    { capture: true }
  );

  doc.addEventListener(
    'input',
    (e) => {
      const from = e.target as HTMLInputElement;
      if (!e.isTrusted || ['checkbox', 'radio'].includes(from.type)) return;
      for (const other of others()) {
        const to = other.contentDocument!.querySelector<HTMLInputElement>(pathTo(from));
        if (!to || !('value' in to)) continue;
        to.value = from.value;
        to.dispatchEvent(new Event('input', { bubbles: true }));
      }
    },
    { capture: true }
  );
}
