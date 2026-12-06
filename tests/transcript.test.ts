// @ts-ignore -- node:fs exists at runtime under vitest (see sidepanel-ui-logic.test.ts)
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  captionTrackBoundToVideo,
  computeTranscriptFingerprint,
  formatTranscriptForPrompt,
  isTranscriptFingerprintFromOtherVideo,
  mergeTranscriptCues,
  parseJson3Transcript,
  parseXmlTranscript,
  transcriptCoverageMisfit,
  transcriptExceedsDuration,
  verifyTranscriptBelongsToVideo,
  verifyTranscriptOwnership,
} from '../src/shared/transcript';

describe('Transcript parsing and formatting', () => {
  it('parses json3 events and decodes HTML entities', () => {
    const cues = parseJson3Transcript({
      events: [
        { tStartMs: 1200, dDurationMs: 2500, segs: [{ utf8: 'Hello &amp; welcome ' }, { utf8: 'to AI' }] },
        { tStartMs: 4000, dDurationMs: 1000, segs: [] },
      ],
    });

    expect(cues).toHaveLength(1);
    expect(cues[0]).toEqual({
      startSec: 1.2,
      durationSec: 2.5,
      text: 'Hello & welcome to AI',
    });
  });

  it('parses XML timedtext cues and decodes numeric entities', () => {
    const xml = `<transcript><text start="10.5" dur="3.2">It&#39;s &quot;Gemini 5&quot;</text></transcript>`;
    const cues = parseXmlTranscript(xml);
    expect(cues).toHaveLength(1);
    expect(cues[0]?.text).toBe(`It's "Gemini 5"`);
    expect(cues[0]?.startSec).toBe(10.5);
  });

  it('merges short caption cues into readable blocks', () => {
    const merged = mergeTranscriptCues(
      [
        { startSec: 1, durationSec: 2, text: 'First fragment' },
        { startSec: 3, durationSec: 2, text: 'second fragment.' },
        { startSec: 25, durationSec: 3, text: 'Later topic' },
      ],
      15
    );
    expect(merged).toHaveLength(2);
    expect(merged[0]?.text).toBe('First fragment second fragment.');
    expect(merged[1]?.text).toBe('Later topic');
  });

  it('downsamples ultra-long transcripts across full duration', () => {
    const many = Array.from({ length: 200 }, (_, i) => ({
      startSec: i * 25,
      durationSec: 20,
      text: `Line number ${i} discussing benchmark results and architecture details.`,
    }));
    const { text, truncated } = formatTranscriptForPrompt(many, 1200);
    expect(truncated).toBe(true);
    expect(text.length).toBeLessThanOrEqual(1200);
    expect(text).toContain('Line number 0');
  });

  it('rejects stale DOM transcripts from previous videos across SPA navigation', () => {
    const videoACues = [
      { startSec: 0, durationSec: 4, text: 'Welcome to Omachi 4.5 update overview' },
      { startSec: 4, durationSec: 4, text: 'Floating and tiled workspaces with a dock' },
      { startSec: 8, durationSec: 4, text: 'Apple Silicon and language support' },
      { startSec: 300, durationSec: 5, text: 'Coding-agent dashboard and quick console' },
    ];
    const videoBCues = [
      { startSec: 0, durationSec: 4, text: 'I switched to an open source code reviewer' },
      { startSec: 4, durationSec: 4, text: 'Automated PR comments and static checks' },
      { startSec: 8, durationSec: 4, text: 'Self-hosting setup in Docker' },
      { startSec: 420, durationSec: 5, text: 'Benchmark results across ten repositories' },
    ];

    const fpA = computeTranscriptFingerprint(videoACues);
    const fpB = computeTranscriptFingerprint(videoBCues);
    expect(fpA).not.toBe('');
    expect(fpB).not.toBe('');
    expect(fpA).not.toBe(fpB);

    const seen = new Map<string, string>([[fpA, 'video-a']]);
    // While navigating to video-b, stale video-a DOM must be rejected
    expect(isTranscriptFingerprintFromOtherVideo(fpA, 'video-b', seen, fpA)).toBe(true);
    // Same-video refresh without force must accept video-a when staleDomFingerprint isn't excluding it
    expect(isTranscriptFingerprintFromOtherVideo(fpA, 'video-a', seen)).toBe(false);
    // Fresh transcript for video-b is accepted
    expect(isTranscriptFingerprintFromOtherVideo(fpB, 'video-b', seen, fpA)).toBe(false);
    // Empty fingerprint is always rejected
    expect(isTranscriptFingerprintFromOtherVideo('', 'video-b', seen, fpA)).toBe(true);
  });

  it('catches the Yegge/Dex transcript mix-up via ownership, duration, and lexical checks', () => {
    const yeggeMeta = {
      videoId: 'yegge-vid',
      title: 'Steve Yegge on AI Coding Agents and Gas Town',
      channelName: 'Sourcegraph',
      durationSec: 3600,
    };
    const dexMeta = {
      videoId: 'dex-vid',
      title: 'Dex Horthy on Context Engineering and 12-Factor Agents',
      channelName: 'HumanLayer',
      durationSec: 900,
    };

    const yeggeCues = Array.from({ length: 15 }, (_, i) => ({
      startSec: i * 200, // extends to 2800s (> Dex's 900s duration!)
      durationSec: 12,
      text: `Steve Yegge explaining Gas Town orchestration and Sourcegraph coding agents part ${i}`,
    }));
    const dexCues = Array.from({ length: 12 }, (_, i) => ({
      startSec: i * 60,
      durationSec: 10,
      text: `Dex Horthy from HumanLayer walking through context engineering and 12-factor agents step ${i}`,
    }));

    const seen = new Map<string, string>([
      [computeTranscriptFingerprint(yeggeCues), yeggeMeta.videoId],
    ]);

    // 1. Yegge transcript on Yegge video -> verified!
    expect(verifyTranscriptBelongsToVideo(yeggeMeta, yeggeCues, seen).ok).toBe(true);

    // 2. Yegge transcript leaked onto Dex video -> rejected by fingerprint ownership!
    const leakByFp = verifyTranscriptBelongsToVideo(dexMeta, yeggeCues, seen);
    expect(leakByFp.ok).toBe(false);
    expect(leakByFp.confidence).toBe('mismatch');

    // 3. Even without prior fingerprint map, Yegge transcript on Dex video -> rejected by duration overflow!
    const leakByDur = verifyTranscriptBelongsToVideo(dexMeta, yeggeCues);
    expect(leakByDur.ok).toBe(false);
    expect(leakByDur.reason).toContain('exceeding video duration');

    // 4. Truncated to fit the duration, zero title overlap alone is only a soft signal: accepted
    //    with low confidence (titles are often never spoken).
    const shortYegge = yeggeCues.map((c, i) => ({ ...c, startSec: i * 30 }));
    const softOnly = verifyTranscriptBelongsToVideo(dexMeta, shortYegge);
    expect(softOnly.ok).toBe(true);
    expect(softOnly.confidence).toBe('low');
    //    From a panel that held other cues, and ending at 3:42 of a 15:00 video -> rejected.
    const staleShape = yeggeCues.map((c, i) => ({ ...c, startSec: i * 15 }));
    const leakByLex = verifyTranscriptBelongsToVideo(dexMeta, staleShape, undefined, undefined, 'dom-panel-replaced');
    expect(leakByLex.ok).toBe(false);
    expect(leakByLex.confidence).toBe('low');

    // 5. Real Dex transcript on Dex video -> verified!
    const goodDex = verifyTranscriptBelongsToVideo(dexMeta, dexCues, seen);
    expect(goodDex.ok).toBe(true);
    expect(goodDex.confidence).toBe('verified');
  });

  it('G-15: rejects a 48:34 transcript presented for a 6:44 video (duration guard)', () => {
    const shortMeta = {
      videoId: 'short-vid',
      title: 'Quick Tip Rust Borrow Checker',
      channelName: 'Rustacean',
      durationSec: 6 * 60 + 44, // 6:44
    };
    const longEnd = 48 * 60 + 34; // 48:34
    // Text deliberately shares the short video's title words so only the duration guard can catch it.
    const longCues = Array.from({ length: 30 }, (_, i) => ({
      startSec: Math.round((longEnd * i) / 29),
      durationSec: 6,
      text: `quick tip rust borrow checker rustacean segment ${i}`,
    }));
    expect(longCues[longCues.length - 1]?.startSec).toBe(longEnd);

    const res = verifyTranscriptBelongsToVideo(shortMeta, longCues);
    expect(res.ok).toBe(false);
    expect(res.confidence).toBe('mismatch');
    expect(res.reason).toContain('48:34');
    expect(res.reason).toContain('6:44');

    // The same guard used by the main-world panel scraper (MW:496-505).
    expect(transcriptExceedsDuration(longEnd, shortMeta.durationSec)).toBe(true);
    expect(transcriptExceedsDuration(6 * 60 + 40, shortMeta.durationSec)).toBe(false);
    // Unknown / very short durations never trip the guard.
    expect(transcriptExceedsDuration(longEnd, 0)).toBe(false);
    expect(transcriptExceedsDuration(longEnd, 30)).toBe(false);
  });

  it('G-4: runtime ownership check rejects a transcript already accepted for another video', () => {
    const metaA = { videoId: 'vid-aaaa', title: 'Kubernetes Operators Deep Dive', channelName: 'CloudTalks', durationSec: 900 };
    const metaB = { videoId: 'vid-bbbb', title: 'Kubernetes Operators Explained', channelName: 'CloudTalks', durationSec: 900 };
    // Plausible for both videos: fits B's duration and overlaps B's title, so only the
    // fingerprint branch can reject it.
    const cues = Array.from({ length: 12 }, (_, i) => ({
      startSec: i * 60,
      durationSec: 8,
      text: `kubernetes operators cloudtalks explained deep dive part ${i}`,
    }));

    // Without the fingerprint map (the old content-script call) the stale transcript passes.
    expect(verifyTranscriptBelongsToVideo(metaB, cues).ok).toBe(true);

    const seen = new Map<string, string>();
    expect(verifyTranscriptOwnership(metaA, cues, seen).ok).toBe(true);
    expect(seen.get(computeTranscriptFingerprint(cues))).toBe('vid-aaaa');

    // Same transcript later presented for video B -> rejected, and ownership is not reassigned.
    const leaked = verifyTranscriptOwnership(metaB, cues, seen);
    expect(leaked.ok).toBe(false);
    expect(leaked.confidence).toBe('mismatch');
    expect(leaked.reason).toContain('vid-aaaa');
    expect(seen.get(computeTranscriptFingerprint(cues))).toBe('vid-aaaa');

    // Re-verifying on the owning video (e.g. a metadata refresh) still passes.
    expect(verifyTranscriptOwnership(metaA, cues, seen).ok).toBe(true);
  });

  it('G-4: rejected transcripts are not remembered as owned', () => {
    const meta = { videoId: 'vid-cccc', title: 'Tiny', channelName: 'X', durationSec: 404 };
    const tooLong = Array.from({ length: 12 }, (_, i) => ({ startSec: i * 265, durationSec: 5, text: `line ${i}` }));
    const seen = new Map<string, string>();
    expect(verifyTranscriptOwnership(meta, tooLong, seen).ok).toBe(false);
    expect(seen.size).toBe(0);
  });
});

describe('title/channel overlap is a soft signal (false "Transcript mismatch" report)', () => {
  // The report: a 10:32 video on "Undocumented Behavior" whose captions never say the title words.
  const reportMeta = {
    videoId: 'ubVid00001',
    title: 'A Better Quality of Life',
    channelName: 'Undocumented Behavior',
    durationSec: 10 * 60 + 32,
  };
  const reportCues = Array.from({ length: 40 }, (_, i) => ({
    startSec: i * 15,
    durationSec: 15,
    text: `so today we look at how the scheduler handles this edge case number ${i}`,
  }));
  const titleTokens = ['better', 'quality', 'life', 'undocumented', 'behavior'];
  const sources = ['caption-track', 'dom-panel', 'dom-panel-replaced', undefined] as const;

  it('fixture really has zero title/channel overlap and fits the video', () => {
    const text = reportCues.map((c) => c.text).join(' ').toLowerCase();
    for (const tok of titleTokens) expect(text).not.toContain(tok);
    expect(transcriptExceedsDuration(reportCues[reportCues.length - 1]!.startSec, reportMeta.durationSec)).toBe(false);
    expect(transcriptCoverageMisfit(reportCues, reportMeta.durationSec)).toBe(false);
  });

  it('strong source (caption track bound to the video id): accepted as verified by video id', () => {
    const res = verifyTranscriptBelongsToVideo(reportMeta, reportCues, new Map(), undefined, 'caption-track');
    expect(res).toMatchObject({ ok: true, confidence: 'verified', basis: 'video-id', overlapRatio: 0 });
  });

  for (const source of sources) {
    it(`accepted (skips not paused) for source ${source ?? '(none, old caller)'}`, () => {
      const res = verifyTranscriptOwnership(reportMeta, reportCues, new Map(), source);
      // Content playback gates the plan on `ok !== false`; the panel banner shows only on !ok.
      expect(res.ok).toBe(true);
      expect(res.confidence).not.toBe('mismatch');
    });
  }

  it('weak source: accepted with low confidence, not claimed as verified', () => {
    const res = verifyTranscriptBelongsToVideo(reportMeta, reportCues, new Map(), undefined, 'dom-panel');
    expect(res.ok).toBe(true);
    expect(res.confidence).toBe('low');
    expect(res.basis).toBeUndefined();
  });

  it('non-English captions with an English title are accepted for strong and weak sources', () => {
    const meta = { videoId: 'deVid00001', title: 'Building a Compiler From Scratch', channelName: 'Systems Weekly', durationSec: 1200 };
    const cues = Array.from({ length: 30 }, (_, i) => ({
      startSec: i * 38,
      durationSec: 38,
      text: `Heute schauen wir uns an, wie der Parser die Eingabe zerlegt, Schritt ${i}`,
    }));
    for (const source of sources) {
      const res = verifyTranscriptOwnership(meta, cues, new Map(), source);
      expect(res.ok, String(source)).toBe(true);
    }
  });

  it('weak source after an SPA navigation with cues covering far less than the video: rejected', () => {
    // A stale 3-minute transcript scraped from a panel that was showing other cues, on a 10:32 video.
    const stale = Array.from({ length: 12 }, (_, i) => ({ startSec: i * 15, durationSec: 15, text: `other talk line ${i}` }));
    expect(transcriptCoverageMisfit(stale, reportMeta.durationSec)).toBe(true);
    const res = verifyTranscriptBelongsToVideo(reportMeta, stale, new Map(), undefined, 'dom-panel-replaced');
    expect(res.ok).toBe(false);
    expect(res.confidence).toBe('low');
    expect(res.reason).toContain('10:32');
    // Either signal alone is not enough.
    expect(verifyTranscriptBelongsToVideo(reportMeta, stale, new Map(), undefined, 'dom-panel').ok).toBe(true);
    expect(verifyTranscriptBelongsToVideo(reportMeta, reportCues, new Map(), undefined, 'dom-panel-replaced').ok).toBe(true);
    // A strong source is never failed by these soft signals.
    expect(verifyTranscriptBelongsToVideo(reportMeta, stale, new Map(), undefined, 'caption-track').ok).toBe(true);
    // Title overlap clears the doubt even from a replaced panel.
    const withTitle = stale.map((c) => ({ ...c, text: `${c.text} better quality of life` }));
    expect(verifyTranscriptBelongsToVideo(reportMeta, withTitle, new Map(), undefined, 'dom-panel-replaced').ok).toBe(true);
  });

  it('coverage misfit never counts for unknown or short durations', () => {
    const cues = [{ startSec: 0, durationSec: 5, text: 'hi' }];
    expect(transcriptCoverageMisfit(cues, 0)).toBe(false);
    expect(transcriptCoverageMisfit(cues, 120)).toBe(false);
    expect(transcriptCoverageMisfit([], 600)).toBe(false);
  });

  it('hard evidence still fails every source, strong included', () => {
    const fp = computeTranscriptFingerprint(reportCues);
    for (const source of sources) {
      const empty = verifyTranscriptBelongsToVideo(reportMeta, [], new Map(), undefined, source);
      expect(empty).toMatchObject({ ok: false, confidence: 'mismatch' });

      const owned = verifyTranscriptBelongsToVideo(reportMeta, reportCues, new Map([[fp, 'otherVid01']]), undefined, source);
      expect(owned).toMatchObject({ ok: false, confidence: 'mismatch' });
      expect(owned.reason).toContain('otherVid01');

      const staleDom = verifyTranscriptBelongsToVideo(reportMeta, reportCues, new Map(), fp, source);
      expect(staleDom).toMatchObject({ ok: false, confidence: 'mismatch' });

      const tooLong = reportCues.map((c, i) => ({ ...c, startSec: i * 60 }));
      const over = verifyTranscriptBelongsToVideo(reportMeta, tooLong, new Map(), undefined, source);
      expect(over).toMatchObject({ ok: false, confidence: 'mismatch' });
      expect(over.reason).toContain('exceeding video duration');
    }
  });

  it('ownership: a weak low-confidence pass does not claim the fingerprint; a strong pass does', () => {
    const seen = new Map<string, string>();
    expect(verifyTranscriptOwnership(reportMeta, reportCues, seen, 'dom-panel').ok).toBe(true);
    expect(verifyTranscriptOwnership(reportMeta, reportCues, seen).ok).toBe(true);
    expect(seen.size).toBe(0);
    // So if that weak transcript was really video A's, A can still claim it later.
    const metaA = { ...reportMeta, videoId: 'ownerVidAA' };
    expect(verifyTranscriptOwnership(metaA, reportCues, seen, 'caption-track').ok).toBe(true);
    expect(seen.get(computeTranscriptFingerprint(reportCues))).toBe('ownerVidAA');
    // ...and from then on it is refused for any other video, whatever the source says.
    const leaked = verifyTranscriptOwnership(reportMeta, reportCues, seen, 'caption-track');
    expect(leaked).toMatchObject({ ok: false, confidence: 'mismatch' });
    expect(seen.get(computeTranscriptFingerprint(reportCues))).toBe('ownerVidAA');
  });

  it('ownership: a rejected weak transcript (combined signals) is not remembered', () => {
    const seen = new Map<string, string>();
    const stale = Array.from({ length: 12 }, (_, i) => ({ startSec: i * 15, durationSec: 15, text: `other talk line ${i}` }));
    expect(verifyTranscriptOwnership(reportMeta, stale, seen, 'dom-panel-replaced').ok).toBe(false);
    expect(seen.size).toBe(0);
  });

  it('caption track binding: response must match and the URL must not name another video', () => {
    const url = 'https://www.youtube.com/api/timedtext?v=ubVid00001&lang=en&caps=asr';
    expect(captionTrackBoundToVideo(url, 'ubVid00001', true)).toBe(true);
    expect(captionTrackBoundToVideo(url, 'ubVid00001', false)).toBe(false);
    expect(captionTrackBoundToVideo(url, 'otherVid01', true)).toBe(false);
    expect(captionTrackBoundToVideo('/api/timedtext?lang=en', 'ubVid00001', true)).toBe(true);
    expect(captionTrackBoundToVideo('', 'ubVid00001', true)).toBe(false);
  });

  it('UI: a low-confidence pass shows neither the mismatch pill/banner nor pauses the plan', () => {
    const src = (rel: string) => readFileSync(new URL(`../src/${rel}`, import.meta.url), 'utf8') as string;
    // Content playback pauses the plan only on ok === false.
    expect(src('content/playback/plan.ts')).toContain('state.transcriptVerification?.ok !== false');
    const now = src('sidepanel/tabs/now.ts');
    // The banner keys off !ok; the trust pill is hidden for an ok-but-low result.
    expect(now).toContain('if (tv && !tv.ok) {');
    expect(now).toContain("(tv.ok && tv.confidence !== 'verified')");
    expect(src('sidepanel/tabs/transcript.ts')).toContain("!(tv.ok && tv.confidence !== 'verified')");
    // The background refuses to build a plan only on hard evidence.
    expect(src('background/handlers/plan.ts')).toContain("!verification.ok && verification.confidence === 'mismatch'");
  });
});
