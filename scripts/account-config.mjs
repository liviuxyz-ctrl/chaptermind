export function accountBuildConfig(env) {
  const clientId = env.CHAPTERMIND_WORKOS_CLIENT_ID?.trim() || '';
  const service = env.CHAPTERMIND_AUTH_ORIGIN?.trim() || '';
  const local = 'http://127.0.0.1:8791';
  const previous = env.CHAPTERMIND_STAGING_MOVE_FROM;
  if (previous !== undefined) {
    // Both names are operator pins, never values from preferences or a server.
    // Only a private rebuild of the same host on a different tailnet may keep
    // the installation's existing storage partition.
    const label = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
    const host = new RegExp('^https://(' + label + ')\\.(' + label + ')\\.ts\\.net$');
    const from = typeof previous === 'string' && host.exec(previous);
    const to = host.exec(service);
    if (!from || !to || previous === service || from[1] !== to[1] ||
        env.CHAPTERMIND_PIN_ACCOUNT_HOST !== '1' || env.CHAPTERMIND_AUTH_ACCESS === '1' ||
        !/^client_[a-zA-Z0-9]+$/.test(clientId)) {
      throw new Error('An account move requires two distinct pinned HTTPS names for the same private staging machine.');
    }
    return { clientId, origin: service, storageOrigin: previous };
  }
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
