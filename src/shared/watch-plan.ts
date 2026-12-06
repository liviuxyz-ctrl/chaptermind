import type { Chapter, HeatmapPeak, SponsorSegment, TranscriptCue } from './types';
import { estimateSpeakerPace, normalizePlaybackRate } from './pace';
import { formatTimestamp } from './chapters';
import { isSpanProtected, type ProtectedSpan } from './protected-spans';
import { formatHeatmapForPrompt } from './heatmap';

/**
 * v0.4 "viewer in control" plan model (spec Phase 2, review G-1 / K1-K3):
 * - `focus`        plays at the focus speed (1.0x by default) — important, dense or pinned spans.
 * - `normal`       plays at the viewer's own speed; the plan never changes it.
 * - `suggest_skip` shows a "Skip?" suggestion; nothing is skipped unless the viewer clicks Skip.
 * The model only ranks relevance (0..100 + reason); the code below enforces the time budget.
 */
export type CutAction = 'focus' | 'normal' | 'suggest_skip';

/** Score at or above which a span is played at focus speed (spec line 71). */
export const FOCUS_SCORE_THRESHOLD = 85;
/** Below this score a span is always suggested for skipping (unless pinned). */
export const SUGGEST_SKIP_SCORE_THRESHOLD = 30;
/** Default focus speed; overridable through `settings.focusPlaybackRate` (no UI yet). */
export const DEFAULT_FOCUS_RATE = 1.0;

export interface WatchPlanSegment {
  id: string;
  title: string;
  startSec: number;
  endSec: number;
  relevanceScore: number;
  reason: string;
  protected: boolean;
  action: CutAction;
  wpm?: number;
}

export interface WatchPlan {
  videoId: string;
  goalPrompt: string;
  budgetSec: number;
  originalDurationSec: number;
  /** Viewer's speed when the plan was built; used for the budget and the stored totals. */
  baseRate: number;
  /** Speed used inside focus spans (never faster than the viewer's own speed at playback). */
  focusRate: number;
  /** Watch time at `baseRate` if every Skip? suggestion is accepted. */
  estimatedWatchSec: number;
  savedSec: number;
  /** Focus spans alone (pinned + score >= 85) already exceed the target. */
  focusExceedsBudget: boolean;
  segments: WatchPlanSegment[];
}

export interface SegmentRankInput {
  id: string;
  score: number;
  reason?: string;
}

export interface WatchPlanSummary {
  focusSec: number;
  normalSec: number;
  suggestSkipSec: number;
  focusCount: number;
  normalCount: number;
  suggestSkipCount: number;
  /** Watch time at the given base rate if every suggestion is accepted. */
  estimatedWatchSec: number;
  /** Watch time at the given base rate if no suggestion is accepted. */
  fullWatchSec: number;
}

function safeRate(rate: unknown, fallback: number): number {
  const n = Number(rate);
  return Number.isFinite(n) && n > 0 ? normalizePlaybackRate(n) : fallback;
}

/**
 * Focus never speeds a viewer up: a viewer below the focus speed keeps their own speed. The
 * viewer's rate is used as-is (not clamped to 0.5–3x or rounded), so a viewer at 0.25x stays at
 * 0.25x in Focus. Only the configured focus rate is normalised.
 */
export function effectiveFocusRate(focusRate: number, baseRate: number): number {
  const base = Number(baseRate);
  const rawBase = Number.isFinite(base) && base > 0 ? base : 1;
  return Math.min(safeRate(focusRate, DEFAULT_FOCUS_RATE), rawBase);
}

export function buildCandidateSegments(
  chapters: Chapter[],
  transcript: TranscriptCue[],
  sponsorSegments: SponsorSegment[],
  durationSec: number,
  protectedIds: ReadonlySet<string> = new Set(),
  targetWpm = 185,
  protectedSpans: readonly ProtectedSpan[] = []
): WatchPlanSegment[] {
  const safeDuration = Math.max(
    durationSec,
    transcript[transcript.length - 1]?.startSec ?? 0
  );
  if (safeDuration <= 0) return [];

  const isPinned = (id: string, startSec: number, endSec: number) =>
    protectedIds.has(id) || isSpanProtected(protectedSpans, id, startSec, endSec);

  let baseRanges: Array<{
    id: string;
    title: string;
    startSec: number;
    endSec: number;
    protected: boolean;
    summary?: string;
  }> = [];

  if (chapters.length >= 2) {
    baseRanges = [...chapters]
      .sort((a, b) => a.startTime - b.startTime)
      .map((ch) => {
        const startSec = Math.max(0, Math.round(ch.startTime));
        const endSec = Math.max(Math.round(ch.startTime) + 1, Math.round(ch.endTime));
        return {
          id: ch.id,
          title: ch.title,
          startSec,
          endSec,
          protected: ch.relevance === 'must_watch' || isPinned(ch.id, startSec, endSec),
          summary: ch.summary,
        };
      });
  } else {
    // Partition into ~120s segments when video has no chapters
    const chunkSec = safeDuration > 1800 ? 180 : 120;
    const count = Math.max(1, Math.ceil(safeDuration / chunkSec));
    for (let i = 0; i < count; i++) {
      const startSec = i * chunkSec;
      const endSec = Math.min(safeDuration, (i + 1) * chunkSec);
      const firstCue = transcript.find((c) => c.startSec >= startSec && c.startSec < endSec);
      const snippet = firstCue?.text.trim().slice(0, 48) || `Part ${i + 1}`;
      const id = `seg-${i}-${startSec}`;
      baseRanges.push({
        id,
        title: `${formatTimestamp(startSec)} · ${snippet}`,
        startSec,
        endSec,
        protected: isPinned(id, startSec, endSec),
      });
    }
  }

  return baseRanges.map((r) => {
    const segCues = transcript.filter((c) => c.startSec >= r.startSec - 1 && c.startSec < r.endSec);
    const segDur = Math.max(5, r.endSec - r.startSec);
    const pace = estimateSpeakerPace(segCues, sponsorSegments, targetWpm, 2.0, segDur);
    return {
      id: r.id,
      title: r.title,
      startSec: r.startSec,
      endSec: r.endSec,
      relevanceScore: r.protected ? 95 : 50,
      reason: r.protected ? 'Pinned must-watch span' : r.summary || '',
      protected: r.protected,
      action: 'normal' as CutAction,
      wpm: pace?.wpm,
    };
  });
}

function tokenizeGoal(text: string): string[] {
  const stop = new Set([
    'show', 'only', 'just', 'skip', 'know', 'already', 'want', 'watch', 'this',
    'with', 'from', 'that', 'about', 'into', 'the', 'and', 'for', 'minutes', 'min',
  ]);
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !stop.has(w));
}

/**
 * Local deterministic relevance ranker (used as fallback when no AI key is configured,
 * or to enrich rankings). Parses negative clauses like "I know the setup" / "skip intro".
 */
export function rankSegmentsLocally(
  segments: WatchPlanSegment[],
  goalPrompt: string,
  transcript: TranscriptCue[],
  heatmapPeaks?: readonly HeatmapPeak[]
): SegmentRankInput[] {
  const lower = goalPrompt.toLowerCase();
  const negMatch = lower.match(/(?:i know|already know|skip|don'?t need|ignore|no)\s+([^.;]+)/g) ?? [];
  const negText = negMatch.join(' ');
  const posText = negMatch.reduce((acc, m) => acc.replace(m, ' '), lower);

  const posTokens = tokenizeGoal(posText);
  const negTokens = tokenizeGoal(negText);

  return segments.map((seg) => {
    const segText = [
      seg.title,
      seg.reason,
      ...transcript
        .filter((c) => c.startSec >= seg.startSec && c.startSec < seg.endSec)
        .slice(0, 25)
        .map((c) => c.text),
    ]
      .join(' ')
      .toLowerCase();

    let score = seg.protected ? 95 : 48;
    const matchedPos: string[] = [];
    const matchedNeg: string[] = [];

    for (const tok of posTokens) {
      if (segText.includes(tok)) {
        score += 18;
        matchedPos.push(tok);
      }
    }
    for (const tok of negTokens) {
      if (segText.includes(tok)) {
        score -= 28;
        matchedNeg.push(tok);
      }
    }

    const topPeak = (heatmapPeaks ?? [])
      .filter((p) => p.intensity >= 0.75 && p.startSec < seg.endSec && p.endSec > seg.startSec)
      .sort((a, b) => b.intensity - a.intensity)[0];
    if (topPeak && matchedNeg.length === 0) {
      score += 12;
    }

    score = Math.max(5, Math.min(100, score));
    const reason = seg.protected
      ? 'Pinned must-watch span'
      : matchedPos.length > 0
        ? `Matches goal: ${matchedPos.slice(0, 3).join(', ')}`
        : matchedNeg.length > 0
          ? `Already known / deprioritized: ${matchedNeg.slice(0, 3).join(', ')}`
          : topPeak
            ? `Most replayed peak (${Math.round(topPeak.intensity * 100)}%)`
            : 'General context';
    return { id: seg.id, score, reason };
  });
}

export function buildWatchPlanRankingPrompt(
  videoTitle: string,
  goalPrompt: string,
  budgetMinutes: number,
  segments: WatchPlanSegment[],
  transcript: TranscriptCue[],
  heatmapPeaks?: readonly HeatmapPeak[]
): string {
  const segLines = segments
    .map((s) => {
      const snippet = transcript
        .filter((c) => c.startSec >= s.startSec && c.startSec < s.endSec)
        .slice(0, 6)
        .map((c) => c.text.trim())
        .join(' ')
        .slice(0, 180);
      const peakHit = (heatmapPeaks ?? [])
        .filter((p) => p.startSec < s.endSec && p.endSec > s.startSec)
        .sort((a, b) => b.intensity - a.intensity)[0];
      const peakTag = peakHit ? ` [MOST REPLAYED ${Math.round(peakHit.intensity * 100)}%]` : '';
      return `- id: "${s.id}" | ${formatTimestamp(s.startSec)}–${formatTimestamp(s.endSec)} (${Math.round(s.endSec - s.startSec)}s) | title: ${s.title}${s.protected ? ' [PROTECTED MUST-WATCH]' : ''}${peakTag}\n  snippet: ${snippet}`;
    })
    .join('\n');

  const heatmapBlock = formatHeatmapForPrompt(heatmapPeaks, transcript);

  return [
    `You are ranking sections of a YouTube video ("${videoTitle}") for a viewer who wants to watch it in ${budgetMinutes} minutes.`,
    `Viewer goal: "${goalPrompt || 'Focus on the highest-signal insights, demos, and key takeaways.'}"`,
    '',
    'Score EVERY segment from 0 to 100 based on how well it matches the viewer goal (0 = irrelevant or already known by viewer, 50 = useful background, 85-100 = core match / live demo / essential insight).',
    'Ordinary code will enforce the exact time budget — your ONLY job is accurate relevance scoring and a crisp 4-10 word reason.',
    'Return STRICT JSON ONLY: {"rankings":[{"id":"...","score":85,"reason":"..."}]}',
    ...(heatmapBlock ? ['', 'Most Replayed crowd peaks (signal of dense/important moments unless off-topic for viewer goal):', heatmapBlock] : []),
    '',
    'Segments:',
    segLines,
  ].join('\n');
}

export function parseWatchPlanRankings(rawText: string): SegmentRankInput[] {
  const cleaned = rawText.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end <= start) return [];
  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1)) as {
      rankings?: Array<{ id?: unknown; score?: unknown; reason?: unknown }>;
    };
    if (!Array.isArray(parsed.rankings)) return [];
    return parsed.rankings
      .filter((r) => typeof r?.id === 'string')
      .map((r) => ({
        id: String(r.id),
        score: Math.max(0, Math.min(100, Math.round(Number(r.score) || 50))),
        reason: typeof r.reason === 'string' ? r.reason.trim() : undefined,
      }));
  } catch {
    return [];
  }
}

/** Seconds of content per action plus watch-time estimates at `baseRate` (the viewer's speed). */
export function summarizeWatchPlan(plan: WatchPlan, baseRate = plan.baseRate): WatchPlanSummary {
  const base = safeRate(baseRate, 1);
  const focus = effectiveFocusRate(plan.focusRate, base);
  const out: WatchPlanSummary = {
    focusSec: 0,
    normalSec: 0,
    suggestSkipSec: 0,
    focusCount: 0,
    normalCount: 0,
    suggestSkipCount: 0,
    estimatedWatchSec: 0,
    fullWatchSec: 0,
  };
  let watch = 0;
  let full = 0;
  for (const seg of plan.segments) {
    const dur = Math.max(0, seg.endSec - seg.startSec);
    if (seg.action === 'focus') {
      out.focusSec += dur;
      out.focusCount += 1;
      watch += dur / focus;
      full += dur / focus;
    } else if (seg.action === 'normal') {
      out.normalSec += dur;
      out.normalCount += 1;
      watch += dur / base;
      full += dur / base;
    } else {
      out.suggestSkipSec += dur;
      out.suggestSkipCount += 1;
      full += dur / base;
    }
  }
  out.estimatedWatchSec = Math.round(watch);
  out.fullWatchSec = Math.round(full);
  return out;
}

/** Minutes for plan summaries: "6m", "<1m" for a few seconds, "0m" for nothing. */
export function formatPlanMinutes(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '0m';
  const m = Math.round(sec / 60);
  return m === 0 ? '<1m' : `${m}m`;
}

/** "Focus 6m · Normal 3m · Skip? 3m — about 9m at your speed" (rate shown when it is not 1x). */
export function formatWatchPlanSummary(summary: WatchPlanSummary, baseRate = 1): string {
  const rate = safeRate(baseRate, 1);
  const rateNote = Math.abs(rate - 1) < 0.01 ? '' : ` (${rate}x)`;
  return (
    `Focus ${formatPlanMinutes(summary.focusSec)} · Normal ${formatPlanMinutes(summary.normalSec)} · ` +
    `Skip? ${formatPlanMinutes(summary.suggestSkipSec)} — about ${formatPlanMinutes(summary.estimatedWatchSec)} at your speed${rateNote}`
  );
}

/** Row label for a plan action. */
export function cutActionLabel(action: CutAction, focusRate = DEFAULT_FOCUS_RATE): string {
  if (action === 'focus') return `🎯 Focus ${safeRate(focusRate, DEFAULT_FOCUS_RATE).toFixed(1)}x`;
  if (action === 'normal') return 'Normal';
  return 'Skip?';
}

/** Recomputes the stored totals after a manual change (or for a different base rate). */
export function recalculateWatchPlanTotals(plan: WatchPlan, baseRate = plan.baseRate): WatchPlan {
  const summary = summarizeWatchPlan(plan, baseRate);
  return {
    ...plan,
    baseRate: safeRate(baseRate, 1),
    estimatedWatchSec: summary.estimatedWatchSec,
    savedSec: Math.max(0, Math.round(plan.originalDurationSec - summary.estimatedWatchSec)),
  };
}

export interface BudgetOptions {
  /** The viewer's own speed (default 1.0). Normal spans are costed at this speed. */
  baseRate?: number;
  /** Focus speed (default 1.0); never faster than `baseRate`. */
  focusRate?: number;
}

/**
 * Pure deterministic solver (the model only ranks). Pinned spans and spans scoring >= 85 are
 * `focus` regardless of budget; spans scoring < 30 are `suggest_skip`; the rest are taken as
 * `normal` by score (ties: earlier first) while they fit the remaining budget at the viewer's
 * speed, and become `suggest_skip` otherwise. Pinned spans are never `suggest_skip`.
 */
export function enforceTimeBudget(
  videoId: string,
  goalPrompt: string,
  budgetSec: number,
  candidates: WatchPlanSegment[],
  rankings: SegmentRankInput[],
  options: BudgetOptions = {}
): WatchPlan {
  const baseRate = safeRate(options.baseRate, 1);
  const focusRate = safeRate(options.focusRate, DEFAULT_FOCUS_RATE);
  const focusCostRate = effectiveFocusRate(focusRate, baseRate);
  const rankById = new Map(rankings.map((r) => [r.id, r]));
  const originalDurationSec = candidates.reduce(
    (sum, s) => sum + Math.max(0, s.endSec - s.startSec),
    0
  );
  const safeBudget = Math.max(30, Math.round(budgetSec));

  const working: WatchPlanSegment[] = candidates.map((c) => {
    const r = rankById.get(c.id);
    const score = c.protected
      ? Math.max(FOCUS_SCORE_THRESHOLD, r?.score ?? c.relevanceScore)
      : (r?.score ?? c.relevanceScore);
    const action: CutAction = c.protected || score >= FOCUS_SCORE_THRESHOLD ? 'focus' : 'suggest_skip';
    return { ...c, relevanceScore: score, reason: r?.reason || c.reason, action };
  });

  // 1. Focus spans are always kept (pinned ones can never become suggestions).
  let usedSec = 0;
  for (const seg of working) {
    if (seg.action !== 'focus') continue;
    usedSec += Math.max(0, seg.endSec - seg.startSec) / focusCostRate;
  }
  const focusExceedsBudget = usedSec > safeBudget;

  // 2. Fill the remaining budget with the best-ranked spans at the viewer's own speed.
  const rest = working
    .filter((s) => s.action !== 'focus' && s.relevanceScore >= SUGGEST_SKIP_SCORE_THRESHOLD)
    .sort((a, b) => b.relevanceScore - a.relevanceScore || a.startSec - b.startSec);
  for (const seg of rest) {
    const cost = Math.max(1, seg.endSec - seg.startSec) / baseRate;
    if (usedSec + cost <= safeBudget) {
      seg.action = 'normal';
      usedSec += cost;
    }
  }

  return recalculateWatchPlanTotals(
    {
      videoId,
      goalPrompt,
      budgetSec: safeBudget,
      originalDurationSec: Math.round(originalDurationSec),
      baseRate,
      focusRate,
      estimatedWatchSec: 0,
      savedSec: 0,
      focusExceedsBudget,
      segments: working.sort((a, b) => a.startSec - b.startSec),
    },
    baseRate
  );
}

/**
 * Marks every plan segment covered by a pinned span as protected (and therefore Focus).
 * Add-only: segments protected for other reasons (e.g. a must-watch chapter) are left alone.
 * Returns the same object when nothing changed.
 */
export function applyProtectedSpansToPlan(plan: WatchPlan, spans: readonly ProtectedSpan[]): WatchPlan {
  let changed = false;
  const segments = plan.segments.map((seg) => {
    if (seg.protected && seg.action === 'focus') return seg;
    if (!isSpanProtected(spans, seg.id, seg.startSec, seg.endSec)) return seg;
    changed = true;
    return { ...seg, protected: true, action: 'focus' as CutAction };
  });
  return changed ? recalculateWatchPlanTotals({ ...plan, segments }) : plan;
}

/** Un-protects the plan segments an unpinned span stood for (same id, or the same time range). Action is kept. */
export function unpinPlanSegments(plan: WatchPlan, span: ProtectedSpan): WatchPlan {
  let changed = false;
  const segments = plan.segments.map((seg) => {
    const same =
      seg.id === span.id ||
      (Math.abs(seg.startSec - span.startSec) < 0.5 && Math.abs(seg.endSec - span.endSec) < 0.5);
    if (!same || !seg.protected) return seg;
    changed = true;
    return { ...seg, protected: false };
  });
  return changed ? recalculateWatchPlanTotals({ ...plan, segments }) : plan;
}

/** Next action when the viewer cycles a plan row: Focus -> Normal -> Skip? -> Focus. Pinned rows stay Focus. */
export function nextCutAction(seg: Pick<WatchPlanSegment, 'action' | 'protected'>): CutAction {
  if (seg.protected) return 'focus';
  return seg.action === 'focus' ? 'normal' : seg.action === 'normal' ? 'suggest_skip' : 'focus';
}

const LEGACY_ACTIONS: Record<string, CutAction> = {
  keep: 'focus',
  fast: 'normal',
  skip: 'suggest_skip',
  focus: 'focus',
  normal: 'normal',
  suggest_skip: 'suggest_skip',
};

/**
 * Reads a plan of any version (v0.3 used keep / fast / skip with per-segment rates) into the
 * current shape: keep -> focus, fast -> normal, skip -> suggest_skip. Returns null when the value
 * is not a plan at all; never throws.
 */
export function migrateWatchPlan(raw: unknown): WatchPlan | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.videoId !== 'string' || !r.videoId || !Array.isArray(r.segments)) return null;
  const segments: WatchPlanSegment[] = [];
  for (const s of r.segments as unknown[]) {
    if (!s || typeof s !== 'object') continue;
    const seg = s as Record<string, unknown>;
    const startSec = Number(seg.startSec);
    const endSec = Number(seg.endSec);
    if (typeof seg.id !== 'string' || !Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec) {
      continue;
    }
    const isProtected = seg.protected === true;
    const action: CutAction = isProtected ? 'focus' : (LEGACY_ACTIONS[String(seg.action)] ?? 'normal');
    const wpm = Number(seg.wpm);
    segments.push({
      id: seg.id,
      title: typeof seg.title === 'string' ? seg.title : '',
      startSec,
      endSec,
      relevanceScore: Number.isFinite(Number(seg.relevanceScore)) ? Number(seg.relevanceScore) : 50,
      reason: typeof seg.reason === 'string' ? seg.reason : '',
      protected: isProtected,
      action,
      ...(seg.wpm !== undefined && Number.isFinite(wpm) ? { wpm } : {}),
    });
  }
  segments.sort((a, b) => a.startSec - b.startSec);
  const originalDurationSec = Number.isFinite(Number(r.originalDurationSec))
    ? Math.round(Number(r.originalDurationSec))
    : Math.round(segments.reduce((sum, s) => sum + (s.endSec - s.startSec), 0));
  return recalculateWatchPlanTotals({
    videoId: r.videoId,
    goalPrompt: typeof r.goalPrompt === 'string' ? r.goalPrompt : '',
    budgetSec: Number.isFinite(Number(r.budgetSec)) ? Math.round(Number(r.budgetSec)) : originalDurationSec,
    originalDurationSec,
    baseRate: safeRate(r.baseRate, 1),
    focusRate: safeRate(r.focusRate, DEFAULT_FOCUS_RATE),
    estimatedWatchSec: 0,
    savedSec: 0,
    focusExceedsBudget: r.focusExceedsBudget === true || r.protectedExceedsBudget === true,
    segments,
  });
}
