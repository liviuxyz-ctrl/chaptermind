/** Idea: what the AI analysis of the current video cost. Every number here is an invented example. */
import type { Idea } from './index';

const COST = '4¢';
const DETAIL = `
  <div class="mock-cost-row"><span>Model</span><span>gpt-6.1-terra</span></div>
  <div class="mock-cost-row"><span>Read</span><span class="mono">13.5k tokens</span></div>
  <div class="mock-cost-row"><span>Wrote</span><span class="mono">5.1k tokens</span></div>
  <div class="mock-cost-row"><span>Estimated cost</span><span class="mono">${COST}</span></div>`;

function style() {
  const el = document.createElement('style');
  el.textContent = `
    .mock-cost { border: 0; background: none; padding: 2px; min-height: 24px; color: var(--subtle); font-size: var(--fs-sm); cursor: pointer; }
    .mock-cost:hover, .mock-cost[aria-expanded="true"] { color: var(--text); }
    .mock-cost-card { display: grid; gap: 6px; padding: var(--sp-3); border: 1px solid var(--border); border-radius: var(--r-md); background: var(--surface); font-size: var(--fs-sm); }
    .mock-cost-card[hidden] { display: none; }
    .mock-cost-row { display: flex; justify-content: space-between; gap: var(--sp-3); }
    .mock-cost-row > :first-child { color: var(--subtle); }
    .mock-cost-card .btn { justify-self: start; margin-top: 4px; }
    .mock-cost-line { margin: 0; color: var(--subtle); font-size: var(--fs-xs); }`;
  document.head.append(el);
}

/** No analysis, no cost. */
const analyzed = () => !document.getElementById('kb-saved-badge')!.classList.contains('hidden');

function metaLine(redo: boolean) {
  if (!analyzed()) return;
  style();
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'mock-cost mono';
  button.textContent = COST;
  button.title = 'Estimated AI cost for this video';
  button.setAttribute('aria-label', `Estimated AI cost for this video: ${COST}`);
  button.setAttribute('aria-expanded', 'false');
  const dot = document.createElement('span');
  dot.className = 'meta-sep';
  dot.setAttribute('aria-hidden', 'true');
  dot.textContent = '·';
  document.getElementById('video-duration')!.after(dot, button);

  const card = document.createElement('div');
  card.className = 'mock-cost-card';
  card.hidden = true;
  card.innerHTML =
    DETAIL + (redo ? '<button type="button" class="btn btn-secondary btn-sm">Redo with gpt-6.1-sol, about 8¢</button>' : '');
  document.querySelector('.video-meta')!.after(card);
  button.addEventListener('click', () => {
    card.hidden = !card.hidden;
    button.setAttribute('aria-expanded', String(!card.hidden));
  });
}

export const analysisCost: Idea = {
  id: 'analysis-cost',
  title: 'Cost of this video',
  variants: [
    { id: 'meta', title: 'A. Next to the duration', note: 'A quiet number. Click it for details.', mount: () => metaLine(false) },
    { id: 'redo', title: 'B. A, plus redo', note: 'Same number. The details also offer a smarter model and its price.', mount: () => metaLine(true) },
    {
      id: 'summary',
      title: 'C. Under the summary',
      note: 'Hidden until you press More on the summary.',
      mount: () => {
        if (!analyzed()) return;
        style();
        const line = document.createElement('p');
        line.className = 'mock-cost-line';
        line.textContent = `Analyzed with gpt-6.1-terra, about ${COST}`;
        line.hidden = true;
        document.getElementById('tldr-wrap')!.after(line);
        const toggle = document.getElementById('tldr-toggle-btn')!;
        toggle.addEventListener('click', () => {
          line.hidden = document.getElementById('video-tldr')!.classList.contains('clamped');
        });
      },
    },
  ],
};
