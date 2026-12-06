import type { Chapter, SponsorSegment, TranscriptCue } from './types';
import { estimateSpeakerPace, normalizePlaybackRate } from './pace';
import { formatTimestamp } from './chapters';

export type CutAction = 'keep' | 'fast' | 'skip';

export interface WatchPlanSegment {
  id: string;
  title: string;
  startSec: number;
  endSec: number;
  relevanceScore: number;
  reason: string;
  protected: boolean;
  action: CutAction;
  playbackRate: number;
  keepRate: number;
  fastRate: number;
  wpm?: number;
}

export interface WatchPlan {
  videoId: string;
  goalPrompt: string;
  budgetSec: number;
  originalDurationSec: number;
  estimatedWatchSec: number;
  savedSec: number;
  protectedExceedsBudget: boolean;
  segments: WatchPlanSegment[];
}

export interface SegmentRankInput {
  id: string;
  score: number;
  reason?: string;
}

export function buildCandidateSegments(
  chapters: Chapter[],
  transcript: TranscriptCue[],
  sponsorSegments: SponsorSegment[],
  durationSec: number,
  protectedIds: ReadonlySet<string> = new Set(),
  targetWpm = 185
): WatchPlanSegment[] {
  const safeDuration = Math.max(
    durationSec,
    transcript[transcript.length - 1]?.startSec ?? 0
  );
  if (safeDuration <= 0) return [];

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
      .map((ch) => ({
        id: ch.id,
        title: ch.title,
        startSec: Math.max(0, Math.round(ch.startTime)),
        endSec: Math.max(Math.round(ch.startTime) + 1, Math.round(ch.endTime)),
        protected: ch.relevance === 'must_watch' || protectedIds.has(ch.id),
        summary: ch.summary,
      }));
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
        protected: protectedIds.has(id),
      });
    }
  }

  return baseRanges.map((r) => {
    const segCues = transcript.filter((c) => c.startSec >= r.startSec - 1 && c.startSec < r.endSec);
    const segDur = Math.max(5, r.endSec - r.startSec);
    const pace = estimateSpeakerPace(segCues, sponsorSegments, targetWpm, 2.0, segDur);
    const keepRate = pace ? normalizePlaybackRate(Math.min(1.25, Math.max(1.0, pace.recommendedRate * 0.85)), 1.0, 1.35) : 1.0;
    const fastRate = pace ? normalizePlaybackRate(Math.max(1.5, Math.min(2.15, pace.recommendedRate * 1.25)), 1.5, 2.25) : 1.75;

    return {
      id: r.id,
      title: r.title,
      startSec: r.startSec,
      endSec: r.endSec,
      relevanceScore: r.protected ? 95 : 50,
      reason: r.protected ? 'Protected must-watch span' : r.summary || '',
      protected: r.protected,
      action: 'keep',
      playbackRate: keepRate,
      keepRate,
      fastRate,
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
  transcript: TranscriptCue[]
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

    score = Math.max(5, Math.min(100, score));
    const reason = seg.protected
      ? 'Protected must-watch span'
      : matchedPos.length > 0
        ? `Matches goal: ${matchedPos.slice(0, 3).join(', ')}`
        : matchedNeg.length > 0
          ? `Already known / deprioritized: ${matchedNeg.slice(0, 3).join(', ')}`
          : 'General context';
    return { id: seg.id, score, reason };
  });
}

export function buildWatchPlanRankingPrompt(
  videoTitle: string,
  goalPrompt: string,
  budgetMinutes: number,
  segments: WatchPlanSegment[],
  transcript: TranscriptCue[]
): string {
  const segLines = segments
    .map((s) => {
      const snippet = transcript
        .filter((c) => c.startSec >= s.startSec && c.startSec < s.endSec)
        .slice(0, 6)
        .map((c) => c.text.trim())
        .join(' ')
        .slice(0, 180);
      return `- id: "${s.id}" | ${formatTimestamp(s.startSec)}–${formatTimestamp(s.endSec)} (${Math.round(s.endSec - s.startSec)}s) | title: ${s.title}${s.protected ? ' [PROTECTED MUST-WATCH]' : ''}\n  snippet: ${snippet}`;
    })
    .join('\n');

  return [
    `You are ranking sections of a YouTube video ("${videoTitle}") for a viewer who wants to watch it in ${budgetMinutes} minutes.`,
    `Viewer goal: "${goalPrompt || 'Focus on the highest-signal insights, demos, and key takeaways.'}"`,
    '',
    'Score EVERY segment from 0 to 100 based on how well it matches the viewer goal (0 = irrelevant or already known by viewer, 50 = useful background, 85-100 = core match / live demo / essential insight).',
    'Ordinary code will enforce the exact time budget — your ONLY job is accurate relevance scoring and a crisp 4-10 word reason.',
    'Return STRICT JSON ONLY: {"rankings":[{"id":"...","score":85,"reason":"..."}]}',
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

export function recalculateWatchPlanTotals(plan: WatchPlan): WatchPlan {
  let estimatedWatchSec = 0;
  for (const seg of plan.segments) {
    const dur = Math.max(0, seg.endSec - seg.startSec);
    if (seg.action === 'skip') continue;
    const rate = seg.playbackRate > 0 ? seg.playbackRate : 1;
    estimatedWatchSec += dur / rate;
  }
  const roundedWatch = Math.round(estimatedWatchSec);
  const savedSec = Math.max(0, Math.round(plan.originalDurationSec - roundedWatch));
  return {
    ...plan,
    estimatedWatchSec: roundedWatch,
    savedSec,
  };
}

/**
 * Pure deterministic solver: enforces `budgetSec` while strictly protecting all `protected`
 * must-watch spans. Never skips a protected span; uses Keep -> Fast -> Skip to fit the budget.
 */
export function enforceTimeBudget(
  videoId: string,
  goalPrompt: string,
  budgetSec: number,
  candidates: WatchPlanSegment[],
  rankings: SegmentRankInput[]
): WatchPlan {
  const rankById = new Map(rankings.map((r) => [r.id, r]));
  const originalDurationSec = candidates.reduce(
    (sum, s) => sum + Math.max(0, s.endSec - s.startSec),
    0
  );
  const safeBudget = Math.max(30, Math.round(budgetSec));

  const working: WatchPlanSegment[] = candidates.map((c) => {
    const r = rankById.get(c.id);
    return {
      ...c,
      relevanceScore: c.protected ? Math.max(85, r?.score ?? c.relevanceScore) : (r?.score ?? c.relevanceScore),
      reason: r?.reason || c.reason,
      action: c.protected ? 'keep' : 'skip',
      playbackRate: c.protected ? c.keepRate : 0,
    };
  });

  // 1. Account for protected must-watch spans first (NEVER skipped!)
  let usedSec = 0;
  for (const seg of working) {
    if (!seg.protected) continue;
    usedSec += (seg.endSec - seg.startSec) / seg.keepRate;
  }
  const protectedExceedsBudget = usedSec > safeBudget;

  // 2. Greedily allocate remaining budget to non-protected segments by relevanceScore desc
  const nonProtected = working
    .filter((s) => !s.protected)
    .sort((a, b) => b.relevanceScore - a.relevanceScore || a.startSec - b.startSec);

  for (const seg of nonProtected) {
    // Low-relevance segments (< 30) are explicitly skipped unless plenty of budget remains
    if (seg.relevanceScore < 30) {
      seg.action = 'skip';
      seg.playbackRate = 0;
      continue;
    }

    const dur = Math.max(1, seg.endSec - seg.startSec);
    const keepCost = dur / seg.keepRate;
    const fastCost = dur / seg.fastRate;

    if (seg.relevanceScore >= 68 && usedSec + keepCost <= safeBudget) {
      seg.action = 'keep';
      seg.playbackRate = seg.keepRate;
      usedSec += keepCost;
    } else if (usedSec + fastCost <= safeBudget) {
      seg.action = 'fast';
      seg.playbackRate = seg.fastRate;
      usedSec += fastCost;
    } else {
      seg.action = 'skip';
      seg.playbackRate = 0;
    }
  }

  // 3. Second pass: if we have leftover budget, upgrade top 'fast' segments to 'keep'
  const fastByScore = working
    .filter((s) => !s.protected && s.action === 'fast')
    .sort((a, b) => b.relevanceScore - a.relevanceScore);
  for (const seg of fastByScore) {
    const dur = Math.max(1, seg.endSec - seg.startSec);
    const extraCost = dur / seg.keepRate - dur / seg.fastRate;
    if (usedSec + extraCost <= safeBudget) {
      seg.action = 'keep';
      seg.playbackRate = seg.keepRate;
      usedSec += extraCost;
    }
  }

  return recalculateWatchPlanTotals({
    videoId,
    goalPrompt,
    budgetSec: safeBudget,
    originalDurationSec: Math.round(originalDurationSec),
    estimatedWatchSec: Math.round(usedSec),
    savedSec: Math.max(0, Math.round(originalDurationSec - usedSec)),
    protectedExceedsBudget,
    segments: working.sort((a, b) => a.startSec - b.startSec),
  });
}
