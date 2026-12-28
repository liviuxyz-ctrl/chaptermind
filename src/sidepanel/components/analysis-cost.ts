/**
 * The quiet cost next to the video length, and its details: model, tokens, cost, and a redo with
 * another model. Hidden entirely when `showAnalysisCost` is off.
 */
import {
  AI_COST_KEY,
  formatUsd,
  guessUsage,
  loadAnalysisCosts,
  redoChoices,
  suggestedChoice,
  usageCostUsd,
  type AiModelChoice,
  type AnalysisCosts,
} from '../../shared/ai-cost';
import type { ExtensionSettings, KnowledgeEntry } from '../../shared/types';
import { S } from '../strings';
import { button } from './button';
import { bindDisclosure } from './disclosure';

export interface AnalysisCostView {
  entry: KnowledgeEntry | null;
  transcriptChars: number;
  settings: ExtensionSettings;
  busy: boolean;
}

export function mountAnalysisCost(o: {
  providerLabels: () => Record<string, string>;
  onRedo: (choice: AiModelChoice) => void;
  onHide: () => void;
}): { render: (view: AnalysisCostView) => void } {
  const trigger = document.getElementById('analysis-cost-btn') as HTMLButtonElement;
  const separator = document.getElementById('analysis-cost-sep')!;
  const card = document.getElementById('analysis-cost-card')!;
  const details = bindDisclosure(trigger, card);
  let costs: AnalysisCosts = {};
  let view: AnalysisCostView | null = null;
  let shownVideo = '';
  let signature = '';

  const row = (name: string, value: string) => {
    const el = document.createElement('div');
    el.className = 'cost-row';
    const label = document.createElement('span');
    label.textContent = name;
    const text = document.createElement('span');
    text.textContent = value;
    el.append(label, text);
    return el;
  };

  function render() {
    const entry = view?.entry;
    const visible = Boolean(view && entry && view.settings.showAnalysisCost !== false);
    trigger.hidden = separator.hidden = !visible;
    if (!visible || !view || !entry) {
      if (details.isOpen()) details.close();
      shownVideo = signature = '';
      return;
    }
    if (shownVideo !== entry.videoId) {
      if (details.isOpen()) details.close();
      shownVideo = entry.videoId;
    }
    const { settings, busy, transcriptChars } = view;
    const cost = costs[entry.videoId];
    const choices = redoChoices(settings);
    // Rebuild only on a real change, so an open picker keeps its selection during playback.
    const next = JSON.stringify([entry.videoId, entry.aiProviderUsed, cost, choices, busy, transcriptChars > 0]);
    if (next === signature) return;
    signature = next;

    const known = cost && cost.unpricedRuns < cost.runs;
    const total = known ? formatUsd(cost.usd) + (cost.unpricedRuns ? '+' : '') : '';
    trigger.textContent = total || S.costRedoShort;
    trigger.title = total ? S.costTitle : S.costRedoTitle;
    trigger.setAttribute('aria-label', total ? `${S.costTitle}: ${total}` : S.costRedoTitle);

    const rows: HTMLElement[] = [];
    // The saved analysis can come from a web tab or another device; its tokens are not known here.
    const last = cost?.last?.label === entry.aiProviderUsed ? cost.last : undefined;
    const model = entry.aiProviderUsed.slice(entry.aiProviderUsed.indexOf(':') + 1);
    if (model) rows.push(row(S.costModel, model));
    if (last) {
      rows.push(row(S.costRead, S.costTokens(last.usage.inputTokens)));
      rows.push(row(S.costWrote, S.costTokens(last.usage.outputTokens)));
    }
    rows.push(row(S.costThis, last && last.usd !== null ? formatUsd(last.usd) : S.costUnknown));
    if (cost && total && cost.runs > (last ? 1 : 0)) rows.push(row(S.costTotal(cost.runs), total));

    if (choices.length) {
      const previous = card.querySelector('select')?.value;
      const field = document.createElement('div');
      field.className = 'cost-redo';
      const select = document.createElement('select');
      select.className = 'input';
      select.id = 'analysis-redo-model';
      const label = document.createElement('label');
      label.className = 'field-label';
      label.htmlFor = select.id;
      label.textContent = S.costRedoWith;
      const labels = o.providerLabels();
      const usage = last ? { ...last.usage, cachedInputTokens: 0, costUsd: undefined } : guessUsage(transcriptChars);
      let group: HTMLOptGroupElement | null = null;
      choices.forEach((choice, i) => {
        if (choices[i - 1]?.provider !== choice.provider) {
          group = document.createElement('optgroup');
          group.label = labels[choice.provider] ?? choice.provider;
          select.append(group);
        }
        const usd = usageCostUsd(choice.provider, choice.model, usage);
        const option = document.createElement('option');
        option.value = `${choice.provider}:${choice.model}`;
        option.textContent = usd === null ? choice.model : S.costOption(choice.model, formatUsd(usd));
        group!.append(option);
      });
      const suggested = suggestedChoice(choices, entry.aiProviderUsed)!;
      select.value = `${suggested.provider}:${suggested.model}`;
      if (previous && [...select.options].some((option) => option.value === previous) && card.dataset.video === entry.videoId) {
        select.value = previous;
      }
      const redo = button({
        label: S.costRedo,
        variant: 'secondary',
        size: 'sm',
        onClick: () => {
          const choice = choices.find((c) => `${c.provider}:${c.model}` === select.value);
          if (choice) o.onRedo(choice);
        },
      });
      redo.id = 'analysis-redo-btn';
      select.disabled = redo.disabled = busy || !transcriptChars;
      field.append(label, select, redo);
      rows.push(field);
    }
    const foot = document.createElement('div');
    foot.className = 'cost-foot';
    const note = document.createElement('span');
    note.textContent = S.costNote;
    const hide = document.createElement('button');
    hide.type = 'button';
    hide.className = 'link-btn';
    hide.id = 'analysis-cost-hide';
    hide.textContent = S.costHide;
    hide.addEventListener('click', o.onHide);
    foot.append(note, hide);
    rows.push(foot);
    card.dataset.video = entry.videoId;
    card.replaceChildren(...rows);
  }

  const reload = () => void loadAnalysisCosts().then((next) => { costs = next; render(); }).catch(() => {});
  chrome.storage.onChanged?.addListener((changes, area) => {
    if (area === 'local' && changes[AI_COST_KEY]) reload();
  });
  reload();
  return { render: (next) => { view = next; render(); } };
}
