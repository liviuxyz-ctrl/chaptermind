/**
 * F3 Weekly digest view, mounted on demand in the Library's digest panel (#digest-mount).
 * Plain DOM; saved text is only ever set via textContent. Buttons and inputs use the panel's
 * design-system classes; layout lives in src/sidepanel/features-library.css (`.cm-digest*`).
 */
import type { Digest, DigestPreset } from '../../shared/digest';
import { formatTimestampLabel } from '../../shared/youtube-url';
import { S } from '../strings';
import { button } from './button';

export interface DigestViewDeps {
  sendMessage: (msg: { type: 'DIGEST_BUILD'; preset: DigestPreset; weekStartsOn?: number }) => Promise<unknown>;
  download: (filename: string, content: string) => void;
  copy: (text: string) => Promise<void> | void;
  openVideoAt: (videoId: string, sec: number) => void;
  weekStartsOn?: number;
  /** Preset selected when the view opens (default: this week). */
  initialPreset?: DigestPreset;
}

export const DIGEST_PRESET_OPTIONS: ReadonlyArray<{ value: DigestPreset; label: string }> = [
  { value: 'this_week', label: S.digestPresets.this_week! },
  { value: 'last_week', label: S.digestPresets.last_week! },
  { value: 'last_30_days', label: S.digestPresets.last_30_days! },
];

export interface DigestBuildReply {
  ok: true;
  digest: Digest;
  markdown: string;
  filename: string;
}

/** Narrow an untyped worker reply. */
export function parseDigestReply(r: unknown): DigestBuildReply | { ok: false; error: string } {
  const x = r as (Partial<DigestBuildReply> & { error?: unknown }) | null | undefined;
  if (x && x.ok === true && x.digest && typeof x.markdown === 'string' && typeof x.filename === 'string') {
    return x as DigestBuildReply;
  }
  return { ok: false, error: typeof x?.error === 'string' ? x.error : S.digestFailed };
}

/** "3 videos · 12 min skipped · 4 new entities". */
export function digestSummaryText(d: Digest): string {
  const t = d.totals;
  const parts = [`${t.videos} video${t.videos === 1 ? '' : 's'}`];
  if (t.minutesSaved > 0) parts.push(`${t.minutesSaved} min skipped`);
  parts.push(`${t.newEntities} new entit${t.newEntities === 1 ? 'y' : 'ies'}`);
  return parts.join(' · ');
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function mountDigest(container: HTMLElement, deps: DigestViewDeps): { refresh: () => Promise<void>; destroy: () => void } {
  const root = el('div', 'cm-digest');

  const toolbar = el('div', 'cm-digest__toolbar');
  const pickerId = `cm-digest-period-${Math.random().toString(36).slice(2, 8)}`;
  const label = el('label', 'field-label cm-digest__label', S.digestPeriod);
  label.htmlFor = pickerId;
  const picker = el('select', 'input input-sm cm-digest__period');
  picker.id = pickerId;
  for (const o of DIGEST_PRESET_OPTIONS) {
    const opt = el('option', undefined, o.label);
    opt.value = o.value;
    picker.append(opt);
  }
  if (deps.initialPreset) picker.value = deps.initialPreset;
  const copyBtn = button({ label: S.digestCopy, icon: 'copy', variant: 'ghost', className: 'cm-digest__copy' });
  const dlBtn = button({ label: S.digestExport, icon: 'download', variant: 'ghost', className: 'cm-digest__export' });
  toolbar.append(label, picker, copyBtn, dlBtn);

  const status = el('p', 'muted-small cm-digest__status');
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  const body = el('div', 'cm-digest__body');
  root.append(toolbar, status, body);
  container.append(root);

  let current: DigestBuildReply | null = null;
  let seq = 0;

  const setBusy = (busy: boolean) => {
    copyBtn.disabled = busy || !current;
    dlBtn.disabled = busy || !current;
    root.setAttribute('aria-busy', String(busy));
  };

  function section(title: string): { sec: HTMLElement; head: HTMLElement } {
    const sec = el('section', 'cm-digest__group');
    const head = el('h4', 'cm-digest__category', title);
    sec.append(head);
    return { sec, head };
  }

  function render(reply: DigestBuildReply) {
    body.replaceChildren();
    const d = reply.digest;
    body.append(el('p', 'cm-digest__summary', `${d.period.label}: ${digestSummaryText(d)}`));
    if (d.groups.length === 0) {
      body.append(el('p', 'muted-small cm-digest__empty', S.digestEmpty));
    }
    for (const g of d.groups) {
      const { sec } = section(`${g.category} (${g.entries.length})`);
      const list = el('ul', 'cm-digest__entries');
      for (const e of g.entries) {
        const li = el('li', 'cm-digest__entry');
        const title = el('button', 'cm-digest__title', e.title);
        title.type = 'button';
        title.setAttribute('aria-label', S.digestOpenVideo(e.title));
        title.addEventListener('click', () => deps.openVideoAt(e.videoId, 0));
        li.append(title);
        if (e.channel) li.append(el('span', 'item-sub cm-digest__channel', e.channel));
        if (e.tldr) li.append(el('p', 'cm-digest__tldr', e.tldr));
        if (e.topTakeaways.length) {
          const tl = el('div', 'takeaways cm-digest__takeaways');
          for (const t of e.topTakeaways) {
            const ts = formatTimestampLabel(t.sec);
            const row = el('button', 'takeaway-link');
            row.type = 'button';
            row.setAttribute('aria-label', `${S.digestPlayAt(e.title, ts)}: ${t.text}`);
            row.addEventListener('click', () => deps.openVideoAt(e.videoId, t.sec));
            row.append(el('span', 'ts-badge', ts), el('span', undefined, t.text));
            tl.append(row);
          }
          li.append(tl);
        }
        list.append(li);
      }
      sec.append(list);
      body.append(sec);
    }
    if (d.newEntities.length) {
      const { sec } = section(S.digestNewEntities);
      const ul = el('ul', 'cm-digest__entities');
      for (const n of d.newEntities) ul.append(el('li', undefined, S.digestFirstSeen(n.name, n.type, n.firstSeenIn)));
      sec.append(ul);
      body.append(sec);
    }
    if (d.possibleUpdates.length) {
      const { sec } = section(S.digestUpdates);
      const ul = el('ul', 'cm-digest__updates');
      for (const u of d.possibleUpdates) {
        ul.append(el('li', undefined, S.digestUpdateLine(u.entity, u.earlier.title, u.earlier.date, u.later.title, u.later.date)));
      }
      sec.append(ul);
      body.append(sec);
    }
  }

  async function refresh() {
    const my = ++seq;
    setBusy(true);
    status.textContent = S.digestBuilding;
    try {
      const reply = parseDigestReply(
        await deps.sendMessage({ type: 'DIGEST_BUILD', preset: picker.value as DigestPreset, weekStartsOn: deps.weekStartsOn })
      );
      if (my !== seq) return;
      if (!reply.ok) {
        current = null;
        body.replaceChildren();
        status.textContent = reply.error;
      } else {
        current = reply;
        status.textContent = '';
        render(reply);
      }
    } catch (err) {
      if (my !== seq) return;
      current = null;
      body.replaceChildren();
      status.textContent = err instanceof Error && err.message ? err.message : S.digestFailed;
    } finally {
      if (my === seq) setBusy(false);
    }
  }

  const onChange = () => void refresh();
  const onCopy = async () => {
    if (!current) return;
    try {
      await deps.copy(current.markdown);
      status.textContent = S.markdownCopied;
    } catch {
      status.textContent = S.copyFailed;
    }
  };
  const onDownload = () => {
    if (current) deps.download(current.filename, current.markdown);
  };
  picker.addEventListener('change', onChange);
  copyBtn.addEventListener('click', onCopy);
  dlBtn.addEventListener('click', onDownload);
  setBusy(false);
  void refresh();

  return {
    refresh,
    destroy: () => {
      seq += 1;
      picker.removeEventListener('change', onChange);
      copyBtn.removeEventListener('click', onCopy);
      dlBtn.removeEventListener('click', onDownload);
      root.remove();
    },
  };
}
