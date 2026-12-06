/**
 * F1 "Ask this video" panel component. Self-contained: the integrator calls mountAskVideo() with
 * a container and the panel's own helpers. Plain DOM; model output only ever goes into textContent.
 */
import {
  ASK_MAX_QUESTION_CHARS,
  splitAnswerSegments,
  type AnswerSegment,
  type AskVideoAnswer,
} from '../../shared/ask-video';
import type { ActiveVideoState, RuntimeMessage } from '../../shared/types';
import { icon } from '../icons';

export interface AskVideoResponse {
  ok: boolean;
  answer?: AskVideoAnswer;
  droppedCitations?: number;
  error?: string;
  code?: string;
}

export interface AskVideoDeps {
  getVideoState: () => ActiveVideoState | null | undefined;
  sendMessage: (msg: RuntimeMessage) => Promise<unknown>;
  seekVideo: (sec: number) => void;
  showError: (err: unknown, fallback: string) => void;
  /** Opens the panel's "Set up AI" path (Settings, AI engine). Shown when no engine is set up. */
  onSetupAi?: () => void;
  /** Renders a close button in the header when given. */
  onClose?: () => void;
}

export interface AskVideoHandle {
  /** Clears the question and answer (call on video change). */
  reset: () => void;
  /** Moves focus to the question field. */
  focus: () => void;
  destroy: () => void;
}

/** Pure: the ASK_VIDEO message for the current state, or a user-facing reason it cannot be sent. */
export function buildAskVideoMessage(
  state: ActiveVideoState | null | undefined,
  question: string
): { ok: true; msg: Extract<RuntimeMessage, { type: 'ASK_VIDEO' }> } | { ok: false; error: string } {
  const q = question.trim();
  if (!q) return { ok: false, error: 'Type a question about this video first.' };
  if (q.length > ASK_MAX_QUESTION_CHARS) {
    return { ok: false, error: `Keep the question under ${ASK_MAX_QUESTION_CHARS} characters.` };
  }
  if (!state?.meta) return { ok: false, error: 'Open a YouTube video first.' };
  if (!state.transcript?.length) return { ok: false, error: 'The transcript for this video is not loaded yet.' };
  return { ok: true, msg: { type: 'ASK_VIDEO', meta: state.meta, transcript: state.transcript, question: q } };
}

/** Plain guidance shown instead of an error when no AI engine is set up (NO_AI_ENGINE). */
export const ASK_NO_ENGINE_TEXT =
  'Ask this video needs an AI engine. Set one up in Settings (OpenRouter has free models), then ask again.';

/** Pure: how the panel should treat an ASK_VIDEO reply. */
export function classifyAskVideoResponse(
  res: AskVideoResponse | null | undefined
): 'answer' | 'no-engine' | 'error' {
  if (res?.ok && res.answer) return 'answer';
  if (res?.code === 'NO_AI_ENGINE') return 'no-engine';
  return 'error';
}

let idSeq = 0;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function renderAnswerSegments(target: HTMLElement, segments: AnswerSegment[], seekVideo: (sec: number) => void) {
  target.textContent = '';
  for (const seg of segments) {
    if (seg.kind === 'text') {
      target.append(document.createTextNode(seg.text));
      continue;
    }
    const btn = el('button', 'ask-video-cite', seg.label);
    btn.type = 'button';
    btn.setAttribute('aria-label', `Jump to ${seg.label}`);
    btn.addEventListener('click', () => seekVideo(seg.sec));
    target.append(btn);
  }
}

export function mountAskVideo(container: HTMLElement, deps: AskVideoDeps): AskVideoHandle {
  const uid = `ask-video-${++idSeq}`;
  const root = el('section', 'ask-video');
  root.setAttribute('aria-labelledby', `${uid}-title`);

  const head = el('div', 'ask-video-head');
  const title = el('h3', 'ask-video-title section-title', 'Ask this video');
  title.id = `${uid}-title`;
  head.append(title);
  if (deps.onClose) {
    const close = el('button', 'icon-btn icon-btn-sm ask-video-close');
    close.type = 'button';
    close.setAttribute('aria-label', 'Close Ask this video');
    close.title = 'Close';
    close.append(icon('close', 16));
    close.addEventListener('click', () => deps.onClose?.());
    head.append(close);
  }

  const form = el('form', 'ask-video-form');
  form.noValidate = true;
  const label = el('label', 'ask-video-label sr-only', 'Question about this video');
  label.htmlFor = `${uid}-input`;
  const input = el('input', 'input ask-video-input');
  input.id = `${uid}-input`;
  input.type = 'text';
  input.maxLength = ASK_MAX_QUESTION_CHARS;
  input.placeholder = 'e.g. Which model did they benchmark?';
  input.autocomplete = 'off';
  const submit = el('button', 'btn btn-secondary btn-md ask-video-submit', 'Ask');
  submit.type = 'submit';
  form.append(label, input, submit);

  const status = el('p', 'ask-video-status');
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');

  const setup = el('div', 'ask-video-setup');
  setup.hidden = true;
  const setupText = el('p', 'ask-video-setup-text', ASK_NO_ENGINE_TEXT);
  setup.append(setupText);
  if (deps.onSetupAi) {
    const setupBtn = el('button', 'btn btn-primary btn-sm ask-video-setup-btn', 'Set up AI');
    setupBtn.type = 'button';
    setupBtn.addEventListener('click', () => deps.onSetupAi?.());
    setup.append(setupBtn);
  }

  const answer = el('div', 'ask-video-answer');
  answer.setAttribute('aria-live', 'polite');
  answer.hidden = true;
  const answerText = el('p', 'ask-video-answer-text');
  const citeList = el('div', 'ask-video-cites');
  citeList.setAttribute('aria-label', 'Cited moments');
  answer.append(answerText, citeList);

  root.append(head, form, status, setup, answer);
  container.append(root);

  let pending = false;
  let generation = 0;

  // The field stays enabled (read-only while waiting) so it keeps keyboard focus; only the
  // button is disabled. If the button had focus, focus moves back to the field afterwards.
  const setPending = (on: boolean) => {
    const focusWasOnSubmit = document.activeElement === submit;
    pending = on;
    submit.disabled = on;
    input.readOnly = on;
    root.classList.toggle('is-pending', on);
    root.setAttribute('aria-busy', on ? 'true' : 'false');
    status.textContent = on ? 'Reading the transcript…' : '';
    if (focusWasOnSubmit) input.focus();
  };

  const onSubmit = async (e: Event) => {
    e.preventDefault();
    if (pending) return;
    setup.hidden = true;
    const built = buildAskVideoMessage(deps.getVideoState(), input.value);
    if (!built.ok) {
      status.textContent = built.error;
      return;
    }
    const gen = ++generation;
    setPending(true);
    answer.hidden = true;
    try {
      const res = (await deps.sendMessage(built.msg)) as AskVideoResponse | undefined;
      if (gen !== generation) return;
      setPending(false);
      const kind = classifyAskVideoResponse(res);
      if (kind === 'no-engine') {
        setup.hidden = false;
        return;
      }
      if (kind === 'error' || !res?.answer) {
        deps.showError(res?.error ?? 'No answer', 'Could not answer this question.');
        return;
      }
      renderAnswerSegments(answerText, splitAnswerSegments(res.answer), deps.seekVideo);
      citeList.textContent = '';
      for (const c of res.answer.citations) {
        const btn = el('button', 'ask-video-cite', c.label);
        btn.type = 'button';
        btn.setAttribute('aria-label', `Jump to ${c.label}`);
        btn.addEventListener('click', () => deps.seekVideo(c.sec));
        citeList.append(btn);
      }
      citeList.hidden = res.answer.citations.length === 0;
      answer.hidden = false;
      status.textContent = res.answer.citations.length ? '' : 'No timestamps could be verified for this answer.';
    } catch (err) {
      if (gen !== generation) return;
      setPending(false);
      deps.showError(err, 'Could not answer this question.');
    }
  };
  form.addEventListener('submit', onSubmit);

  return {
    reset() {
      generation++;
      setPending(false);
      input.value = '';
      status.textContent = '';
      setup.hidden = true;
      answer.hidden = true;
      answerText.textContent = '';
      citeList.textContent = '';
    },
    focus() {
      input.focus();
    },
    destroy() {
      generation++;
      form.removeEventListener('submit', onSubmit);
      root.remove();
    },
  };
}
