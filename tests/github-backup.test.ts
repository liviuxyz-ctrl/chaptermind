import { afterEach, expect, it, vi } from 'vitest';
import { checkConsent, connectGitHub, parseBackupReceipt } from '../src/sidepanel/github-backup';
import { managedBackup } from '../src/sidepanel/account';
vi.mock('../src/sidepanel/account',async importOriginal => ({
  ...await importOriginal<typeof import('../src/sidepanel/account')>(), managedBackup:vi.fn(),
}));
const send=vi.mocked(managedBackup);
const state='a'.repeat(43);
const redirect='https://'+'b'.repeat(32)+'.chromiumapp.org/github';
const url='https://github.com/login/oauth/authorize?'+new URLSearchParams({
  client_id:'example',redirect_uri:redirect,state,code_challenge:'c'.repeat(43),code_challenge_method:'S256',
});
const response=redirect+'?code=example&state='+state;
afterEach(()=>{ vi.unstubAllGlobals(); vi.resetAllMocks(); });
function start(){
  const flow=vi.fn();
  vi.stubGlobal('chrome',{identity:{getRedirectURL:()=>redirect,launchWebAuthFlow:flow}});
  send.mockResolvedValueOnce({url,state,includeTopics:true});
  return flow;
}
it('accepts only GitHub consent with the expected callback and state',()=>{
  expect(checkConsent(url,state,redirect)).toBe(url);
  for(const bad of [url.replace('github.com','github.com.invalid'),url.replace('S256','plain'),url+'#test',
    url.replace(state,'e'.repeat(43)),url.replace('chromiumapp','unknown'),url+'&redirect_uri='+redirect,
    url+'&scope=repo',url.replace('client_id=example','client_id='),url.replace('github.com','someone@github.com')])
    expect(()=>checkConsent(bad,state,redirect)).toThrow();
});
it('does not send a code after cancellation, account change or callback mismatch',async()=>{
  for(const variant of ['cancel','changed','wrong']){
    send.mockReset();
    const flow=start();
    let current=true;
    flow.mockImplementation(async()=>{
      current=variant!=='changed';
      return variant==='cancel'?undefined:variant==='wrong'?response+'x':response;
    });
    await expect(connectGitHub('alice',()=>current)).rejects.toThrow();
    expect(send).toHaveBeenCalledTimes(1);
  }
});
it('does not open GitHub when the service cannot confirm topic backup',async()=>{
  for (const includeTopics of [undefined, false, 1, 'true']) {
    const flow=start();
    send.mockReset();
    send.mockResolvedValueOnce({url, state, includeTopics});
    await expect(connectGitHub('alice',()=>true)).rejects.toThrow('scope');
    expect(flow).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledOnce();
  }
});
it('verifies authorization again after first-time GitHub installation',async()=>{
  const flow=start();
  send.mockResolvedValueOnce({install:'https://github.com/apps/chaptermind/installations/new'})
    .mockResolvedValueOnce({url,state,includeTopics:true}).mockResolvedValueOnce({status:'pending'});
  flow.mockResolvedValueOnce(response).mockResolvedValueOnce(redirect+'?installation_id=123').mockResolvedValueOnce(response);
  expect(await connectGitHub('alice',()=>true)).toEqual({status:'pending'});
  expect(send).toHaveBeenLastCalledWith('alice',{op:'finish',code:'example',state});
  expect(JSON.stringify(send.mock.calls)).not.toContain('installation_id');
});

it('requests a fresh alternate name only when chosen and never silently retries a collision', async () => {
  const flow = start();
  flow.mockResolvedValue(response);
  send.mockRejectedValueOnce(new Error('collision'));
  await expect(connectGitHub('alice', () => true)).rejects.toThrow('collision');
  expect(send).toHaveBeenCalledTimes(2);
  expect(send).toHaveBeenNthCalledWith(1, 'alice', {op:'start', includeTopics:true});
  send.mockResolvedValueOnce({url, state, includeTopics:true}).mockResolvedValueOnce({status:'pending'});
  await connectGitHub('alice', () => true, true);
  expect(send).toHaveBeenNthCalledWith(3, 'alice', {op:'start', includeTopics:true, alternate:true});
});

it('rejects unsolicited install destinations and callback credentials before any further exchange', async () => {
  for (const bad of [response.replace('https://','https://someone@'), response+'&code=other',
    response+'&state='+state, response+'#fragment', response+'&error=access_denied']) {
    send.mockReset();
    start().mockResolvedValue(bad);
    await expect(connectGitHub('alice', () => true)).rejects.toThrow();
    expect(send).toHaveBeenCalledTimes(1);
  }
  send.mockReset();
  const flow = start();
  flow.mockResolvedValueOnce(response);
  send.mockResolvedValueOnce({install:'https://example.test/authorize'});
  await expect(connectGitHub('alice', () => true)).rejects.toThrow('install');
  expect(flow).toHaveBeenCalledTimes(1);
});

it('only accepts complete saved receipts and keeps older successes separate from errors', () => {
  const saved = {status:'saved', repository:'sample/chaptermind-library', count:0, savedAt:100};
  expect(parseBackupReceipt(saved)).toMatchObject(saved);
  expect(parseBackupReceipt({...saved,includeTopics:true}).includeTopics).toBe(true);
  expect(parseBackupReceipt(saved).includeTopics).toBeUndefined();
  expect(() => parseBackupReceipt({status:'available',includeTopics:true})).toThrow('Invalid receipt');
  expect(parseBackupReceipt({...saved, status:'error', error:'content'})).toMatchObject({
    status:'error', savedAt:100, count:0, error:'content',
  });
  for (const patch of [{status:'unknown'}, {includeTopics:1}, {repository:'sample/other'}, {repository:'sample/chaptermind-library?test'},
    {repository:'sample/../chaptermind-library'}, {count:undefined}, {count:-1}, {count:1.5},
    {savedAt:undefined}, {savedAt:0}, {savedAt:Number.MAX_SAFE_INTEGER}, {error:'access'}]) {
    expect(() => parseBackupReceipt({...saved, ...patch})).toThrow('Invalid receipt');
  }
});
