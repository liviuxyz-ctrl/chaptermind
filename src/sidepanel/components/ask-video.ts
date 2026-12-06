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
}

export interface AskVideoHandle {
  /** Clears the question and answer (call on video change). */
  reset: () => void;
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

  const title = el('h3', 'ask-video-title', 'Ask this video');
  title.id = `${uid}-title`;

  const form = el('form', 'ask-video-form');
  form.noValidate = true;
  const label = el('label', 'ask-video-label', 'Question about this video');
  label.htmlFor = `${uid}-input`;
  const input = el('input', 'ask-video-input');
  input.id = `${uid}-input`;
  input.type = 'text';
  input.maxLength = ASK_MAX_QUESTION_CHARS;
  input.placeholder = 'e.g. Which model did they benchmark?';
  input.autocomplete = 'off';
  const submit = el('button', 'btn btn-sm ask-video-submit', 'Ask');
  submit.type = 'submit';
  form.append(label, input, submit);

  const status = el('p', 'ask-video-status');
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');

  const answer = el('div', 'ask-video-answer');
  answer.setAttribute('aria-live', 'polite');
  answer.hidden = true;
  const answerText = el('p', 'ask-video-answer-text');
  const citeList = el('div', 'ask-video-cites');
  citeList.setAttribute('aria-label', 'Cited moments');
  answer.append(answerText, citeList);

  root.append(title, form, status, answer);
  container.append(root);

  let pending = false;
  let generation = 0;

  const setPending = (on: boolean) => {
    pending = on;
    submit.disabled = on;
    input.disabled = on;
    root.classList.toggle('is-pending', on);
    root.setAttribute('aria-busy', on ? 'true' : 'false');
    status.textContent = on ? 'Reading the transcript…' : '';
  };

  const onSubmit = async (e: Event) => {
    e.preventDefault();
    if (pending) return;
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
      if (!res?.ok || !res.answer) {
        if (res?.code === 'NO_AI_ENGINE') {
          status.textContent = res.error ?? 'No AI engine configured.';
        } else {
          deps.showError(res?.error ?? 'No answer', 'Could not answer this question.');
        }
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
      answer.hidden = true;
      answerText.textContent = '';
      citeList.textContent = '';
    },
    destroy() {
      generation++;
      form.removeEventListener('submit', onSubmit);
      root.remove();
    },
  };
}
