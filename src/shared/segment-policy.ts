import type { CategoryRule, ExtensionSettings, SponsorSegment } from './types';
import { resolveSmartJunkAction } from './focus-filter';
import { rangeOverlapsProtected, type ProtectedSpan } from './protected-spans';

type SegmentPreferences = Pick<ExtensionSettings, 'sponsorBlockEnabled' | 'autoSkipAiSegments' | 'categoryRules' | 'smartJunkRules'>;
export type SegmentPolicy = CategoryRule | 'protected' | 'keep' | 'excluded' | 'marker';

/** The panel must describe the same action the player can actually take. */
export function segmentPolicy(
  segment: SponsorSegment,
  prefs: SegmentPreferences,
  pins: readonly ProtectedSpan[]
): SegmentPolicy {
  if (segment.disabled) return 'excluded';
  if (segment.actionType === 'chapter' || segment.actionType === 'poi') return 'marker';
  const rule = prefs.categoryRules[segment.category] ?? 'show';
  if (!prefs.sponsorBlockEnabled || rule === 'ignore') return 'ignore';
  if (segment.source === 'sponsorblock') {
    // A mute preference never grants permission to skip an entire video.
    return segment.actionType === 'full' && rule === 'mute' ? 'show' : rule;
  }
  if (rangeOverlapsProtected(pins, segment.startTime, segment.endTime)) return 'protected';
  if (segment.source === 'heatmap') return 'show';
  const action = resolveSmartJunkAction(segment, prefs.smartJunkRules);
  if (action === 'keep') return 'keep';
  // Only an explicit AI switch AND an eligible rule can move the player.
  return segment.source === 'ai' && prefs.autoSkipAiSegments === true && action === 'skip' ? 'skip' : 'show';
}

/** Time shown in the timeline and review excludes disabled items, points and overlap. */
export function segmentCoverage(segments: readonly SponsorSegment[], duration: number): number {
  let total = 0;
  let end = 0;
  for (const seg of [...segments].sort((a, b) => a.startTime - b.startTime)) {
    if (seg.disabled || seg.actionType === 'chapter' || seg.actionType === 'poi') continue;
    if (!Number.isFinite(seg.startTime) || !Number.isFinite(seg.endTime)) continue;
    const stop = duration > 0 ? Math.min(duration, seg.endTime) : seg.endTime;
    const start = Math.max(end, seg.startTime);
    if (stop <= start) continue;
    total += stop - start;
    end = stop;
  }
  return Math.round(total);
}
