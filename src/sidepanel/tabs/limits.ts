/**
 * Limits tab: one row per quota ChapterMind depends on (AI engine, GitHub, Cloudflare Worker,
 * browser storage), from LIMITS_GET. Rows the services do not report say so instead of showing a
 * number. Opening the tab checks once; Refresh checks again.
 */
import {
  STATE_LABELS,
  formatAge,
  formatRelativeFuture,
  formatUsage,
  worstState,
  type LimitGroup,
  type LimitRow,
  type LimitState,
  type LimitsReport,
} from '../../shared/limits';
import { pill, setPill, type Tone } from '../components/chip';
import { sendMessage } from '../messaging';

const GROUP_TITLES: Record<LimitGroup, string> = {
  ai: 'AI engine',
  github: 'GitHub',
  cloudflare: 'Cloudflare Worker',
  browser: 'Browser storage',
};
const GROUP_ORDER: LimitGroup[] = ['ai', 'github', 'cloudflare', 'browser'];

const STATE_TONES: Record<LimitState, Tone> = {
  ok: 'ok',
  close: 'warn',
  'nearly-out': 'danger',
  info: 'info',
  'not-measured': 'neutral',
  off: 'neutral',
  error: 'danger',
};

/** Re-check automatically when the tab is opened and the last check is older than this. */
const STALE_AFTER_MS = 60_000;

let report: LimitsReport | null = null;
let loading: Promise<void> | null = null;
let lastError = '';
let ageTimer: number | null = null;

function clockTime(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function resetText(row: LimitRow, now: number): string {
  if (row.resetsAt) {
    const when = formatRelativeFuture(row.resetsAt, now);
    return row.resetText ? `${row.resetText}, resets ${when}` : `Resets ${when}`;
  }
  return row.resetText ?? '';
}

function isSafeDocUrl(url: string | undefined): url is string {
  return Boolean(url && /^https:\/\/[a-z0-9.-]+\//i.test(url));
}

function renderRow(row: LimitRow, now: number): HTMLElement {
  const card = document.createElement('article');
  card.className = 'usage-card limit-row';
  card.dataset.limitId = row.id;
  card.dataset.state = row.state;

  const top = document.createElement('div');
  top.className = 'usage-top';
  const title = document.createElement('span');
  title.className = 'usage-title';
  title.textContent = row.name;
  top.append(title, pill({ label: row.label ?? STATE_LABELS[row.state], tone: STATE_TONES[row.state], className: 'limit-state' }));
  card.appendChild(top);

  const usage = formatUsage(row);
  if (usage) {
    const line = document.createElement('div');
    line.className = 'usage-top';
    const count = document.createElement('span');
    count.className = 'usage-count mono limit-usage';
    count.textContent = usage;
    line.appendChild(count);
    if (row.percent !== null) {
      const pct = document.createElement('span');
      pct.className = 'limit-percent';
      pct.textContent = `${row.percent} %`;
      line.appendChild(pct);
    }
    card.appendChild(line);
  }

  if (row.percent !== null) {
    const meter = document.createElement('div');
    meter.className = 'meter';
    meter.setAttribute('role', 'meter');
    meter.setAttribute('aria-label', `${row.name}: ${row.percent} percent used`);
    meter.setAttribute('aria-valuemin', '0');
    meter.setAttribute('aria-valuemax', '100');
    meter.setAttribute('aria-valuenow', String(row.percent));
    const fill = document.createElement('div');
    fill.className = `meter-fill${row.state === 'nearly-out' ? ' danger' : row.state === 'close' ? ' warn' : ''}`;
    fill.style.width = `${Math.max(row.percent, row.percent > 0 ? 2 : 0)}%`;
    meter.appendChild(fill);
    card.appendChild(meter);
  }

  const reset = resetText(row, now);
  const measured = row.measuredAt ? `Measured ${formatAge(row.measuredAt, now)}` : '';
  if (reset || measured) {
    const bottom = document.createElement('div');
    bottom.className = 'usage-bottom';
    const r = document.createElement('span');
    r.className = 'limit-reset';
    r.textContent = reset;
    const m = document.createElement('span');
    m.className = 'limit-age';
    m.textContent = measured;
    bottom.append(r, m);
    card.appendChild(bottom);
  }

  if (row.note || isSafeDocUrl(row.docUrl)) {
    const note = document.createElement('p');
    note.className = 'limit-note';
    if (row.note) note.appendChild(document.createTextNode(row.note));
    if (isSafeDocUrl(row.docUrl)) {
      if (row.note) note.appendChild(document.createTextNode(' '));
      const a = document.createElement('a');
      a.className = 'link';
      a.href = row.docUrl;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = 'Published limits';
      note.appendChild(a);
    }
    card.appendChild(note);
  }
  return card;
}

function summaryText(rows: LimitRow[]): { label: string; tone: Tone } {
  const count = (s: LimitState) => rows.filter((r) => r.state === s).length;
  const worst = worstState(rows);
  if (worst === 'nearly-out') return { label: `${count('nearly-out')} nearly out`, tone: 'danger' };
  if (worst === 'close') return { label: `${count('close')} getting close`, tone: 'warn' };
  if (worst === 'error') return { label: `${count('error')} could not be checked`, tone: 'danger' };
  return { label: 'Everything measured is within limits', tone: 'ok' };
}

export function renderLimitsTab() {
  const list = document.getElementById('limits-list');
  const checked = document.getElementById('limits-checked');
  const summary = document.getElementById('limits-summary');
  const refresh = document.getElementById('limits-refresh-btn');
  if (!list || !checked || !summary) return;
  const now = Date.now();
  // Not `disabled`: that would drop keyboard focus mid-check. A second click joins the running check.
  refresh?.setAttribute('aria-busy', String(Boolean(loading)));

  if (loading && !report) {
    checked.textContent = 'Checking…';
  } else if (report) {
    checked.textContent = `${loading ? 'Checking… ' : ''}Last checked ${clockTime(report.checkedAt)} (${formatAge(report.checkedAt, now)})`;
  } else {
    checked.textContent = 'Not checked yet';
  }

  if (lastError) {
    summary.classList.remove('hidden');
    setPill(summary, { label: `Check failed: ${lastError}`, tone: 'danger' });
  } else if (report) {
    summary.classList.remove('hidden');
    setPill(summary, summaryText(report.rows));
  } else {
    summary.classList.add('hidden');
  }

  list.replaceChildren();
  if (!report) return;
  for (const group of GROUP_ORDER) {
    const rows = report.rows.filter((r) => r.group === group);
    if (rows.length === 0) continue;
    const section = document.createElement('section');
    section.className = 'limits-group';
    section.dataset.group = group;
    const head = document.createElement('h3');
    head.className = 'sub-head';
    head.id = `limits-group-${group}`;
    head.textContent = GROUP_TITLES[group];
    section.setAttribute('aria-labelledby', head.id);
    section.appendChild(head);
    for (const row of rows) section.appendChild(renderRow(row, now));
    list.appendChild(section);
  }
}

/** Fetches the report (one check at a time) and renders it. */
export function loadLimits(): Promise<void> {
  if (loading) return loading;
  loading = (async () => {
    renderLimitsTab();
    try {
      const res = await sendMessage<LimitsReport>({ type: 'LIMITS_GET' });
      if (!res?.ok || !Array.isArray(res.rows)) throw new Error('The service worker sent no limits.');
      report = res;
      lastError = '';
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  })().finally(() => {
    loading = null;
    renderLimitsTab();
  });
  return loading;
}

/** Called when the Limits tab is shown: checks if never checked or stale, and keeps ages fresh. */
export function onLimitsTabShown() {
  if (!report || Date.now() - report.checkedAt > STALE_AFTER_MS) void loadLimits();
  else renderLimitsTab();
  if (ageTimer === null) {
    ageTimer = window.setInterval(() => {
      if (document.getElementById('tab-limits')?.classList.contains('active')) renderLimitsTab();
    }, 30_000);
  }
}

export function bindLimitsEvents() {
  document.getElementById('limits-refresh-btn')?.addEventListener('click', () => void loadLimits());
}
