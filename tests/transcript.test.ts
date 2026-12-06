import { describe, expect, it } from 'vitest';
import {
  computeTranscriptFingerprint,
  formatTranscriptForPrompt,
  isTranscriptFingerprintFromOtherVideo,
  mergeTranscriptCues,
  parseJson3Transcript,
  parseXmlTranscript,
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

    // 4. Even if truncated to fit duration, unrelated Yegge cues on Dex video -> rejected by zero lexical overlap!
    const shortYegge = yeggeCues.map((c, i) => ({ ...c, startSec: i * 30 }));
    const leakByLex = verifyTranscriptBelongsToVideo(dexMeta, shortYegge);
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
