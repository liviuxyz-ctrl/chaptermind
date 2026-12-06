/** Content-script fixes: transcript status (no captions vs capture failed), skip toast kinds, "+ CM" reply. */
import { describe, expect, it } from 'vitest';
import { NO_CAPTIONS_MESSAGE, transcriptOutcome } from '../src/content/capture/transcript-status';
import { applySkipToastKind, queueAddOutcome } from '../src/content/strip-ui';
// @ts-ignore -- node:fs exists at runtime under vitest (see sidepanel-ui-logic.test.ts)
import { readFileSync } from 'node:fs';

const read = (rel: string) => readFileSync(new URL(`../src/content/${rel}`, import.meta.url), 'utf8') as string;

describe('transcript status: no captions vs capture failed', () => {
  it('cues -> ready', () => {
    expect(transcriptOutcome(3, undefined)).toEqual({ status: 'ready', error: undefined });
  });

  it('no cues and no error -> unavailable, "no captions" message', () => {
    expect(transcriptOutcome(0, undefined)).toEqual({ status: 'unavailable', error: NO_CAPTIONS_MESSAGE });
  });

  it('no cues with an error -> error, with the reason', () => {
    expect(transcriptOutcome(0, 'Transcript capture failed: boom')).toEqual({
      status: 'error',
      error: 'Transcript capture failed: boom',
    });
    expect(transcriptOutcome(0, 'x').status).not.toBe(transcriptOutcome(0, undefined).status);
  });

  it('the MAIN world sends no error when there is no caption track, and reports a thrown capture', () => {
    const mw = read('main-world/transcript.ts');
    expect(mw).toContain('if (!track) return { videoId: requestedVideoId, cues: [] };');
    expect(mw).not.toContain("'No captions/transcript available for this video.'");
    expect(read('main-world.ts')).toMatch(/Transcript capture failed: /);
    expect(read('capture/main-world-messages.ts')).toMatch(/transcriptOutcome\(state\.transcript\.length, payload\.error\)/);
  });
});

describe('shared #chaptermind-skip-toast gets its kind styling on every show', () => {
  it('switching kinds on one element switches the border', () => {
    const el = { style: { border: '' }, dataset: {} as Record<string, string | undefined> };
    applySkipToastKind(el, 'segment');
    const segmentBorder = el.style.border;
    applySkipToastKind(el, 'chapter');
    expect(el.style.border).not.toBe(segmentBorder);
    expect(el.dataset.kind).toBe('chapter');
    applySkipToastKind(el, 'segment');
    expect(el.style.border).toBe(segmentBorder);
  });

  it('both show functions apply it outside the create-once block', () => {
    const src = read('hud/toasts.ts');
    for (const [fn, kind] of [
      ['showSkipToast', 'segment'],
      ['showChapterSkipToast', 'chapter'],
    ] as const) {
      const body = src.slice(src.indexOf(`export function ${fn}(`));
      const createEnd = body.indexOf('getToastStack(player).appendChild(toast);');
      // The call sits right before the toast is (re)attached, i.e. after `if (!toast) { ... }`.
      expect(body.slice(0, createEnd)).toMatch(new RegExp(`\\}\\n  applySkipToastKind\\(toast, '${kind}'\\);\\n\\s*$`));
    }
    expect(src).not.toMatch(/border: '1px solid rgba\(249, 115, 22, 0\.5\)'/);
  });
});

describe('thumbnail "+ CM" follows the QUEUE_ADD reply', () => {
  const job = { videoId: 'abcdefghijk', url: 'u', title: 't', status: 'queued', addedAt: 1, updatedAt: 1 };

  it('a successful reply gives the queued job', () => {
    expect(queueAddOutcome({ ok: true, job, jobs: [job] })).toEqual({ ok: true, job, jobs: [job] });
  });

  it('ok:false, a sender-policy refusal, or no reply is a failure with a reason', () => {
    expect(queueAddOutcome({ ok: false, job: null, jobs: [] })).toEqual({
      ok: false,
      error: 'Could not queue this video.',
    });
    expect(queueAddOutcome({ ok: false, error: 'Message "QUEUE_ADD" is not allowed from this sender.' })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/not allowed/),
    });
    expect(queueAddOutcome(undefined).ok).toBe(false);
  });

  it('the click handler no longer marks the job queued before the reply', () => {
    const src = read('hud/thumbnails.ts');
    const click = src.slice(src.indexOf("btn.addEventListener('click'"), src.indexOf('// Our own wrapper'));
    expect(click).not.toMatch(/status: 'queued'/);
    expect(click).toMatch(/queueAddOutcome\(reply\)/);
    expect(click).not.toMatch(/\.catch\(\(\) => \{\}\)/);
  });
});
