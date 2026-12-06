/** Activity log read/clear. */

import { loadActivityLogs, clearActivityLogs } from '../services/logs';
import type { PartialHandlerRegistry } from '../router';

export const logsHandlers = {
  LOGS_GET: async () => {
    const logs = await loadActivityLogs();
    return { logs };
  },

  LOGS_CLEAR: async () => {
    await clearActivityLogs();
    return { ok: true, logs: [] };
  },
} satisfies PartialHandlerRegistry;
