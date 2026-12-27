import { afterEach, expect, it, vi } from 'vitest';
import { bindGitHubBackup, checkConsent, connectGitHub, parseBackupReceipt } from '../src/sidepanel/github-backup';
import { managedBackup, SessionCheckUnavailable } from '../src/sidepanel/account';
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
afterEach(()=>{ vi.useRealTimers(); vi.unstubAllGlobals(); vi.resetAllMocks(); });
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

const work = { id: 'alice', email: 'work@example.org', expires: 50000 };
const other = { id: 'bob', email: 'other@example.org', expires: 50000 };
const saved = { status:'saved', repository:'sample/chaptermind-library', count:8, savedAt:100, includeTopics:true };

function panel() {
  vi.useFakeTimers();
  const ids = ['connect','label','disconnect','cancel','open','status','badge','owner','email',
    'description','receipt','count','last','other','device','pair','code','expires','stop'] as const;
  const element = () => ({
    textContent:'', hidden:false, disabled:false, onclick:()=>{}, href:'',
    focus:vi.fn(), removeAttribute(key: string) { if (key === 'href') this.href = ''; },
    classList:{toggle() {}},
  });
  const elements = Object.fromEntries(ids.map(k => [k,element()])) as Record<typeof ids[number], ReturnType<typeof element>>;
  const box = {dataset:{state:''}, querySelector:(selector:string) => elements[selector.slice('#managed-gh-'.length) as keyof typeof elements]};
  const card = {open:true, addEventListener:vi.fn()};
  vi.stubGlobal('document', {querySelector:()=>card, getElementById:()=>box});
  const signIn = vi.fn(), linked = vi.fn();
  const update = bindGitHubBackup(signIn, linked);
  return {update, linked, signIn, ...elements};
}

const deviceCode = () => ({state,userCode:'TEST-ONLY', expires:Date.now()+150_000,
  interval:5,includeTopics:true,allowUniqueName:true});
const offered = {status:'available',deviceFlow:true};

it('only offers the other browser after a server confirms eligibility',async()=>{
  const ui=panel();
  send.mockResolvedValueOnce({status:'available'}).mockResolvedValueOnce(offered);
  ui.update(work);
  await vi.advanceTimersByTimeAsync(0);
  expect(ui.other.hidden).toBe(true);
  ui.device.onclick();
  expect(send).toHaveBeenCalledTimes(1);
  ui.update(other);
  await vi.advanceTimersByTimeAsync(0);
  expect(ui.other.hidden).toBe(false);
  ui.update(null);
  expect(ui.other.hidden).toBe(true);
  expect(ui.pair.hidden).toBe(true);
  expect(ui.code.textContent).toBe('');
});

it('shows only a short code, respects GitHub pacing and waits for a verified receipt',async()=>{
  const ui=panel();
  send.mockResolvedValueOnce(offered).mockResolvedValueOnce(deviceCode())
    .mockResolvedValueOnce({waiting:true,interval:10})
    .mockResolvedValueOnce({status:'pending',repository:saved.repository,includeTopics:true})
    .mockResolvedValueOnce(saved);
  ui.update(work);
  await vi.advanceTimersByTimeAsync(0);
  ui.device.onclick();
  await vi.advanceTimersByTimeAsync(0);
  expect(send).toHaveBeenLastCalledWith('alice',{op:'device-start',includeTopics:true,allowUniqueName:true});
  expect(ui.badge.textContent).toBe('Waiting for GitHub');
  expect(ui.code.textContent).toBe('TEST-ONLY');
  expect(ui.pair.hidden).toBe(false);
  expect(ui.connect.hidden).toBe(true);
  await vi.advanceTimersByTimeAsync(4999);
  expect(send).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(send).toHaveBeenLastCalledWith('alice',{op:'device-poll',state});
  await vi.advanceTimersByTimeAsync(9999);
  expect(send).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(1);
  expect(ui.code.textContent).toBe('');
  expect(ui.pair.hidden).toBe(true);
  expect(ui.badge.textContent).toBe('Queued');
  expect(ui.other.hidden).toBe(true);
  await vi.advanceTimersByTimeAsync(4000);
  expect(ui.badge.textContent).toBe('Backed up');
  expect(ui.count.textContent).toBe('8 videos backed up');
});

it('keeps the same code during a temporary session failure and observes the polling interval',async()=>{
  const ui=panel();
  send.mockResolvedValueOnce(offered).mockResolvedValueOnce(deviceCode())
    .mockResolvedValueOnce({waiting:true,interval:10})
    .mockRejectedValueOnce(new SessionCheckUnavailable())
    .mockResolvedValueOnce({waiting:true,interval:5})
    .mockResolvedValueOnce(saved);
  ui.update(work);
  await vi.advanceTimersByTimeAsync(0);
  ui.device.onclick();
  await vi.advanceTimersByTimeAsync(15_000);
  expect(ui.status.textContent).toContain('Reconnecting');
  expect(ui.code.textContent).toBe('TEST-ONLY');
  await vi.advanceTimersByTimeAsync(9_999);
  expect(send).toHaveBeenCalledTimes(4);
  await vi.advanceTimersByTimeAsync(1);
  expect(ui.status.textContent).toContain('Never share your code');
  await vi.advanceTimersByTimeAsync(5_000);
  expect(ui.badge.textContent).toBe('Backed up');
  expect(ui.code.textContent).toBe('');
  expect(send.mock.calls.map(([,op])=>op.op)).toEqual([
    'status','device-start','device-poll','device-poll','device-poll','device-poll',
  ]);
  for (const [owner,poll] of send.mock.calls.slice(2)) {
    expect(owner).toBe(work.id);
    expect(poll).toEqual({op:'device-poll',state});
  }
});

it('stops after two consecutive rechecks and never starts another approval',async()=>{
  const ui=panel();
  send.mockResolvedValueOnce(offered).mockResolvedValueOnce(deviceCode())
    .mockRejectedValueOnce(new SessionCheckUnavailable())
    .mockRejectedValueOnce(new SessionCheckUnavailable())
    .mockRejectedValueOnce(new SessionCheckUnavailable())
    .mockResolvedValueOnce({cancelled:true});
  ui.update(work);
  await vi.advanceTimersByTimeAsync(0);
  ui.device.onclick();
  await vi.advanceTimersByTimeAsync(19_999);
  expect(send).toHaveBeenCalledTimes(4);
  await vi.advanceTimersByTimeAsync(200_000);
  expect(send).toHaveBeenCalledTimes(6);
  expect(send).toHaveBeenLastCalledWith(work.id,{op:'device-cancel',state});
  expect(ui.badge.textContent).toBe('Check backup');
  expect(ui.code.textContent).toBe('');
});

it.each(['stop','switch','expiry'])('respects %s during approval recovery',async action=>{
  const ui=panel();
  send.mockResolvedValueOnce(offered).mockResolvedValueOnce({...deviceCode(),expires:Date.now()+9_000})
    .mockRejectedValueOnce(new SessionCheckUnavailable()).mockResolvedValue({status:'available'});
  ui.update(work);
  await vi.advanceTimersByTimeAsync(0);
  ui.device.onclick();
  await vi.advanceTimersByTimeAsync(5_000);
  if(action==='stop')ui.stop.onclick();
  if(action==='switch')ui.update(other);
  await vi.advanceTimersByTimeAsync(200_000);
  expect(send.mock.calls.filter(([,op])=>op.op==='device-poll')).toHaveLength(1);
  expect(send).toHaveBeenCalledWith(work.id,{op:'device-cancel',state});
  expect(ui.code.textContent).toBe('');
  expect(ui.pair.hidden).toBe(true);
});

it.each(['session','unavailable','limited','access','expired','account'])('never retries %s as a transient preflight',async reason=>{
  const ui=panel();
  send.mockResolvedValueOnce(offered).mockResolvedValueOnce(deviceCode())
    .mockRejectedValueOnce(new Error(reason)).mockResolvedValueOnce({cancelled:true});
  ui.update(work);
  await vi.advanceTimersByTimeAsync(0);
  ui.device.onclick();
  await vi.advanceTimersByTimeAsync(200_000);
  expect(send.mock.calls.filter(([,op])=>op.op==='device-poll')).toHaveLength(1);
  expect(ui.code.textContent).toBe('');
});

it('clears the code on stop and cancels just that outstanding work request',async()=>{
  const ui=panel();
  send.mockResolvedValueOnce(offered).mockResolvedValueOnce(deviceCode()).mockResolvedValueOnce({cancelled:true});
  ui.update(work);
  await vi.advanceTimersByTimeAsync(0);
  ui.device.onclick();
  await vi.advanceTimersByTimeAsync(0);
  ui.stop.onclick();
  expect(ui.code.textContent).toBe('');
  expect(ui.pair.hidden).toBe(true);
  await vi.advanceTimersByTimeAsync(200_000);
  expect(send).toHaveBeenLastCalledWith('alice',{op:'device-cancel',state});
  expect(send).toHaveBeenCalledTimes(3);
  expect(ui.label.textContent).toBe('Check backup');
  expect(ui.badge.textContent).toBe('Waiting stopped');
  expect(ui.open.href).toBe('');
});

it('hides an expired code even while the final request is in flight',async()=>{
  const ui=panel();
  let finish!: (value:Record<string,unknown>)=>void;
  send.mockResolvedValueOnce(offered)
    .mockResolvedValueOnce({...deviceCode(),expires:Date.now()+9_000})
    .mockImplementationOnce(()=>new Promise(r=>{finish=r;}));
  ui.update(work);
  await vi.advanceTimersByTimeAsync(0);
  ui.device.onclick();
  await vi.advanceTimersByTimeAsync(5_001);
  expect(ui.pair.hidden).toBe(false);
  await vi.advanceTimersByTimeAsync(4_000);
  expect(ui.pair.hidden).toBe(true);
  expect(ui.code.textContent).toBe('');
  finish(saved);
  await vi.advanceTimersByTimeAsync(0);
  expect(ui.badge.textContent).toBe('Backed up');
});

it('neither displays a stale pairing code nor binds it to another account',async()=>{
  const ui=panel();
  let resolve!: (value:Record<string,unknown>)=>void;
  send.mockResolvedValueOnce(offered).mockImplementationOnce(()=>new Promise(r=>{resolve=r;}))
    .mockResolvedValueOnce({status:'available'}).mockResolvedValueOnce({cancelled:true});
  ui.update(work);
  await vi.advanceTimersByTimeAsync(0);
  ui.device.onclick();
  ui.update(other);
  resolve(deviceCode());
  await vi.advanceTimersByTimeAsync(60_000);
  expect(ui.email.textContent).toBe(other.email);
  expect(ui.code.textContent).toBe('');
  expect(ui.badge.textContent).toBe('Not linked');
  expect(send).toHaveBeenLastCalledWith('alice',{op:'device-cancel',state});
  expect(ui.other.hidden).toBe(true);
});

it.each([{userCode:'https://example.invalid'},{userCode:'abcd-1234'}, {interval:0},
  {interval:800}, {expires:-1},{allowUniqueName:false},{includeTopics:false},{unexpected:'secret'}])(
  'rejects malformed or overscoped device messages without displaying a code',async patch=>{
    const ui=panel();
    send.mockResolvedValueOnce(offered).mockResolvedValueOnce({...deviceCode(),...patch}).mockResolvedValueOnce({});
    ui.update(work);
    await vi.advanceTimersByTimeAsync(0);
    ui.device.onclick();
    await vi.advanceTimersByTimeAsync(0);
    expect(ui.code.textContent).toBe('');
    expect(ui.status.textContent).not.toContain('TEST-ONLY');
    expect(ui.badge.textContent).toBe('Check backup');
    expect(send).toHaveBeenLastCalledWith(work.id,{op:'device-cancel',state});
  });

it('does not continue polling after a denial or a timed out approval',async()=>{
  const ui=panel();
  send.mockResolvedValueOnce(offered).mockResolvedValueOnce(deviceCode())
    .mockRejectedValueOnce(new Error('denied')).mockResolvedValueOnce({})
    .mockResolvedValueOnce({...deviceCode(),expires:Date.now()+9_000}).mockResolvedValueOnce({});
  ui.update(work);
  await vi.advanceTimersByTimeAsync(0);
  ui.device.onclick();
  await vi.advanceTimersByTimeAsync(5000);
  expect(ui.status.textContent).toContain('declined');
  expect(ui.code.textContent).toBe('');
  expect(ui.other.hidden).toBe(false);
  ui.device.onclick();
  await vi.advanceTimersByTimeAsync(5000);
  expect(ui.status.textContent).toContain('expired');
  expect(send.mock.calls.filter(([,op])=>op.op==='device-poll')).toHaveLength(1);
});

it('distinguishes the account, GitHub link and completed backup and clears every detail at sign-out',async()=>{
  const ui=panel();
  send.mockResolvedValueOnce({status:'available'}).mockResolvedValueOnce({status:'pending'})
    .mockResolvedValueOnce({status:'pending',repository:saved.repository}).mockResolvedValueOnce(saved);
  ui.update(work);
  await vi.advanceTimersByTimeAsync(0);
  expect(ui.email.textContent).toBe(work.email);
  expect(ui.owner.hidden).toBe(false);
  expect(ui.badge.textContent).toBe('Not linked');
  expect(ui.label.textContent).toBe('Connect GitHub');
  expect(ui.status.textContent).toContain('without another GitHub sign-in');
  expect(send).toHaveBeenLastCalledWith(work.id,{op:'status'});

  // An operation on another client can be in flight before a repository is bound.
  ui.update(null);
  ui.update(work);
  await vi.advanceTimersByTimeAsync(0);
  expect(ui.badge.textContent).toBe('Connecting…');
  expect(ui.linked).toHaveBeenLastCalledWith(false);
  expect(ui.receipt.hidden).toBe(true);
  await vi.advanceTimersByTimeAsync(4000);
  expect(ui.badge.textContent).toBe('Queued');
  expect(ui.count.textContent).toBe('');
  expect(ui.linked).toHaveBeenLastCalledWith(true);
  await vi.advanceTimersByTimeAsync(4000);
  expect(ui.badge.textContent).toBe('Backed up');
  expect(ui.count.textContent).toBe('8 videos backed up');
  expect(ui.open.href).toBe('https://github.com/'+saved.repository);
  ui.update(null);
  expect(ui.owner.hidden).toBe(true);
  expect(ui.open.hidden).toBe(true);
  expect(ui.disconnect.hidden).toBe(true);
  expect([ui.email.textContent,ui.open.href,ui.count.textContent,ui.last.textContent]).toEqual(['','','','']);
  ui.connect.onclick();
  expect(ui.signIn).toHaveBeenCalledOnce();
});

it('offers a session check on connection loss without authorizing GitHub or retaining the old receipt', async () => {
  const ui = panel();
  const retry = vi.fn();
  send.mockResolvedValueOnce(saved).mockResolvedValueOnce({ status: 'available' });
  ui.update(work);
  await vi.advanceTimersByTimeAsync(0);
  ui.update(null, { state: 'offline', retry });
  expect(ui.badge.textContent).toBe('Unavailable');
  expect(ui.label.textContent).toBe('Retry connection');
  expect(ui.status.textContent).not.toContain('Sign in');
  expect([ui.email.textContent, ui.last.textContent, ui.open.href, ui.count.textContent]).toEqual(['', '', '', '']);
  expect(ui.disconnect.hidden).toBe(true);
  ui.connect.onclick();
  expect(retry).toHaveBeenCalledOnce();
  expect(ui.signIn).not.toHaveBeenCalled();
  expect(send).toHaveBeenCalledOnce();
  ui.update(null, { state: 'checking' });
  expect(ui.connect.disabled).toBe(true);
  ui.update(null, { state: 'switched' });
  expect(ui.label.textContent).toBe('Open account');
  ui.update(work);
  await vi.advanceTimersByTimeAsync(0);
  expect(ui.badge.textContent).toBe('Not linked');
  expect(send).toHaveBeenLastCalledWith(work.id, { op: 'status' });
});

it('cannot show a late receipt after switching accounts',async()=>{
  const ui=panel();
  let release!: (v:typeof saved) => void;
  send.mockReturnValueOnce(new Promise(resolve=>{release=resolve;})).mockRejectedValueOnce(new Error('disabled'));
  ui.update(work);
  ui.update(other);
  release(saved);
  await vi.advanceTimersByTimeAsync(10000);
  expect(send).toHaveBeenCalledTimes(2);
  expect(send).toHaveBeenLastCalledWith(other.id,{op:'status'});
  expect(ui.email.textContent).toBe(other.email);
  expect(ui.badge.textContent).toBe('Unavailable');
  expect(ui.open.href).toBe('');
  expect(ui.receipt.hidden).toBe(true);
  expect(ui.linked).toHaveBeenLastCalledWith(false);
});

it('cancels the previous account’s poll and treats old receipts as history until the new backup lands',async()=>{
  const ui=panel();
  send.mockResolvedValueOnce({...saved,status:'pending'}).mockResolvedValueOnce({status:'available'});
  ui.update(work);
  await vi.advanceTimersByTimeAsync(0);
  expect(ui.badge.textContent).toBe('Queued');
  expect(ui.count.textContent).toBe('Last successful backup · 8 videos');
  ui.update(other);
  await vi.advanceTimersByTimeAsync(10000);
  expect(send).toHaveBeenCalledTimes(2);
  expect(ui.badge.textContent).toBe('Not linked');
  expect(ui.email.textContent).toBe(other.email);
  expect(ui.last.textContent).toBe('');
  expect(ui.open.href).toBe('');
});

it('drops stale success and repository controls on a failed refresh, then recovers from a new receipt',async()=>{
  const ui=panel();
  send.mockResolvedValueOnce(saved).mockRejectedValueOnce(new Error('session'))
    .mockResolvedValueOnce({...saved,status:'paused'});
  ui.update(work);
  await vi.advanceTimersByTimeAsync(0);
  expect(ui.disconnect.hidden).toBe(false);
  ui.connect.onclick();
  await vi.advanceTimersByTimeAsync(0);
  expect(ui.badge.textContent).toBe('Check backup');
  expect(ui.label.textContent).toBe('Check again');
  expect(ui.open.hidden).toBe(true);
  expect(ui.disconnect.hidden).toBe(true);
  expect([ui.open.href,ui.count.textContent,ui.last.textContent]).toEqual(['','','']);
  ui.connect.onclick();
  await vi.advanceTimersByTimeAsync(0);
  expect(ui.badge.textContent).toBe('Paused');
  expect(ui.count.textContent).toBe('Last successful backup · 8 videos');
  expect(ui.label.textContent).toBe('Reconnect GitHub');
});
