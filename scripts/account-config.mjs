export function accountBuildConfig(env) {
  const clientId = env.CHAPTERMIND_WORKOS_CLIENT_ID?.trim() || '';
  const service = env.CHAPTERMIND_AUTH_ORIGIN?.trim() || '';
  const local = 'http://127.0.0.1:8791';
  if (!clientId && !service) return { clientId: '', origin: local };
  if (!/^client_[a-zA-Z0-9_-]+$/.test(clientId)) {
    throw new Error('Expected a public CHAPTERMIND_WORKOS_CLIENT_ID (client_…).');
  }
  if (!service || service === local) return { clientId, origin: local };
  // Only a bare canonical HTTPS origin. Reject paths, credentials and URL normalization tricks.
  const origin = service.replace(/\/$/, '');
  if (!URL.canParse(origin) || !origin.startsWith('https://') || new URL(origin).origin !== origin) {
    throw new Error('CHAPTERMIND_AUTH_ORIGIN must be a canonical HTTPS origin without a path.');
  }
  return env.CHAPTERMIND_AUTH_ACCESS === '1' ? { clientId, origin, access: true } : { clientId, origin };
}
