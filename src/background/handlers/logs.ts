/** Activity log read/clear/append. */

import type { LogLevel, LogScope } from '../../shared/types';
import { addActivityLog, loadActivityLogs, clearActivityLogs } from '../services/logs';
import type { PartialHandlerRegistry } from '../router';

const VALID_SCOPES: ReadonlySet<string> = new Set<LogScope>(['queue', 'transcript', 'ai', 'github', 'system']);
const VALID_LEVELS: ReadonlySet<string> = new Set<LogLevel>(['info', 'warn', 'error', 'success']);

export const logsHandlers = {
  LOGS_GET: async () => {
    const logs = await loadActivityLogs();
    return { logs };
  },

  LOGS_CLEAR: async () => {
    await clearActivityLogs();
    return { ok: true, logs: [] };
  },

  LOGS_APPEND: async (msg) => {
    const scope: LogScope = VALID_SCOPES.has(msg.scope) ? msg.scope : 'system';
    const level: LogLevel = VALID_LEVELS.has(msg.level) ? msg.level : 'info';
    const message = typeof msg.message === 'string' ? msg.message.trim().slice(0, 240) : '';
    const videoId = typeof msg.videoId === 'string' && /^[\w-]{11}$/.test(msg.videoId)
      ? msg.videoId : undefined;
    if (message) addActivityLog(scope, level, message, videoId);
    return { ok: true };
  },
} satisfies PartialHandlerRegistry;
