import { afterEach, describe, expect, it, vi } from 'vitest';
import { belongsToAccount, syncOwnerKey, syncStateKey } from '../src/shared/profile-boundary';
import { bindLibrarySession, currentOwner } from '../src/shared/account-trash';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

function profile(owner?: string, historical: string[] = []) {
  const local: Record<string, unknown> = {};
  if (owner) local[syncOwnerKey] = owner;
  for (const id of historical) local[syncStateKey(id)] = { enabled: true };
  const key = 'chaptermind.account.v1:https://auth.example.org:client_test';
  const session: Record<string, unknown> = { [key]: 'example-session' };
  const read = vi.fn(async (id: string) => ({ [id]: local[id] }));
  vi.stubGlobal('chrome', { storage: {
    local: { get: read, getKeys: async () => Object.keys(local) },
    session: { get: async () => session, set: async (data: object) => Object.assign(session, data) },
  } });
  return { local, key, read };
}

describe('one account per local browser profile', () => {
  it.each([502,503,504])('classifies a %i session outage before sending any GitHub poll',async status=>{
    profile('work',['work']);
    vi.stubGlobal('__CHAPTERMIND_ACCOUNT__',{clientId:'client_test',origin:'https://auth.example.org'});
    const network=vi.fn().mockResolvedValueOnce(new Response(null,{status}));
    vi.stubGlobal('fetch',network);
    const {managedBackup,SessionCheckUnavailable}=await import('../src/sidepanel/account');
    await expect(managedBackup('work',{op:'device-poll',state:'a'.repeat(43)}))
      .rejects.toBeInstanceOf(SessionCheckUnavailable);
    expect(network.mock.calls.map(([url])=>url)).toEqual(['https://auth.example.org/session']);
  });

  it('does not classify a lost GitHub reply as a safe preflight failure',async()=>{
    profile('work',['work']);
    vi.stubGlobal('__CHAPTERMIND_ACCOUNT__',{clientId:'client_test',origin:'https://auth.example.org'});
    const network=vi.fn()
      .mockResolvedValueOnce(Response.json({id:'work',email:'work@example.org',expires:Date.now()+60000}))
      .mockResolvedValueOnce(new Response(null,{status:502}));
    vi.stubGlobal('fetch',network);
    const {managedBackup,SessionCheckUnavailable}=await import('../src/sidepanel/account');
    const reply=managedBackup('work',{op:'device-poll',state:'a'.repeat(43)});
    await expect(reply).rejects.toThrow('unavailable');
    await expect(reply).rejects.not.toBeInstanceOf(SessionCheckUnavailable);
    expect(network.mock.calls.map(([url])=>url)).toEqual([
      'https://auth.example.org/session','https://auth.example.org/github-backup',
    ]);
  });

  it('accepts a clean profile or the same account without reading settings or profile data', async () => {
    const { local, read } = profile();
    expect(await belongsToAccount('work')).toBe(true);
    local[syncOwnerKey] = 'work';
    local[syncStateKey('work')] = { enabled: true };
    expect(await belongsToAccount('work')).toBe(true);
    expect(read.mock.calls).toEqual([[syncOwnerKey], [syncOwnerKey]]);
    expect(await belongsToAccount('personal')).toBe(false);
  });

  it.each([
    ['work', ['work']], ['personal', ['work', 'personal']], [undefined, ['work']],
  ] as const)('rejects a foreign or mixed profile including old opt-in stamps (%s)', async (owner, stamps) => {
    profile(owner, [...stamps]);
    expect(await belongsToAccount('personal')).toBe(false);
  });

  it('keeps old browsers safe without StorageArea.getKeys', async () => {
    vi.stubGlobal('chrome', { storage: { local: { get: async () => ({ [syncStateKey('work')]: {} }) } } });
    expect(await belongsToAccount('personal')).toBe(false);
    expect(await belongsToAccount('work')).toBe(true);
  });

  it('rejects a remembered background session when a second owner stamp appears', async () => {
    const { key, local } = profile('personal', ['personal']);
    await bindLibrarySession('personal', Date.now() + 60000, key, 'example-session');
    expect(await currentOwner()).toBe('personal');
    local[syncStateKey('work')] = { enabled: true };
    expect(await currentOwner()).toBeUndefined();
  });

  it('rejects an open Library request after switching and never posts data to a second account', async () => {
    const { local } = profile('personal');
    vi.stubGlobal('__CHAPTERMIND_ACCOUNT__', { clientId: 'client_test', origin: 'https://auth.example.org' });
    const network = vi.fn(async () => Response.json({
      id: 'personal', email: 'personal@example.org', expires: Date.now() + 60000,
    }));
    vi.stubGlobal('fetch', network);
    const { librarySession, currentAccount, managedBackup } = await import('../src/sidepanel/account');
    const call = await librarySession('personal');
    local[syncOwnerKey] = 'work';
    await expect(call('setProviders')).rejects.toThrow('Account changed');
    await expect(call('write')).rejects.toThrow('Account changed');
    await expect(currentAccount()).rejects.toThrow('separate browser profile');
    await expect(managedBackup('personal', { op: 'start' })).rejects.toThrow('separate browser profile');
    expect(network.mock.calls).toHaveLength(3);
    for (const args of network.mock.calls) expect(args).toContain('https://auth.example.org/session');
  });
});
