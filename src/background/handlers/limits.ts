/**
 * Limits tab: LIMITS_GET returns one display row per quota (AI engine, GitHub, Cloudflare Worker,
 * browser storage). Extension pages only (sender policy): rows hold numbers and notes, never secrets.
 */

import { buildLimitsReport } from '../services/limits';
import type { PartialHandlerRegistry } from '../router';

export const limitsHandlers = {
  LIMITS_GET: async () => buildLimitsReport(),
} satisfies PartialHandlerRegistry;
