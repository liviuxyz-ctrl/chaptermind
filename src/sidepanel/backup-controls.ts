import type { ExtensionSettings } from '../shared/types';
import { validIv } from '../shared/backup-envelope';
import { backupSession, localAccountService, type Account } from './account';
import { sendMessage } from './messaging';
import { connections, connectionLabel, recoveryCode, restorePatch, sealConnections, unlockConnections,
  type Connection } from './connection-backup';

async function storedSettings() {
  const result = await sendMessage<{ settings: ExtensionSettings }>({ type: 'SETTINGS_GET' });
  return result.settings;
}

export function bindBackup(apply: (patch: Partial<ExtensionSettings>) => Promise<void>) {
  const panel = document.getElementById('connection-backup')!;
  const toggle = document.getElementById('backup-toggle')!;
  const body = document.getElementById('backup-body')!;
  const controls = document.getElementById('backup-controls')!;
  const notice = document.getElementById('backup-notice')!;
  let generation = 0;
  let account: Account | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function clear() {
    generation++;
    clearTimeout(timer);
    controls.replaceChildren();
    notice.textContent = '';
  }
  function close() {
    clear();
    body.hidden = true;
    toggle.setAttribute('aria-expanded', 'false');
  }
  panel.closest('details.settings-section')?.addEventListener('toggle', e => {
    if (!(e.target as HTMLDetailsElement).open) close();
  });
  document.querySelectorAll('.tab').forEach(t => t.addEventListener('click', close));
  window.addEventListener('pagehide', close);

  function open(owner: Account) {
    clear();
    const run = generation;
    const active = () => !body.hidden && generation === run && account?.id === owner.id && owner.expires > Date.now();
    timer = setTimeout(close, 5 * 60 * 1000);
    function line(text: string) {
      const p = document.createElement('p');
      p.textContent = text;
      controls.append(p);
    }
    function check(text: string) {
      const label = document.createElement('label');
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.autocomplete = 'off';
      label.append(box, document.createTextNode(text));
      controls.append(label);
      return box;
    }
    function action(text: string, handler: () => Promise<void>, primary = false) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'btn btn-md ' + (primary ? 'btn-primary' : 'btn-ghost');
      button.textContent = text;
      button.onclick = async () => {
        if (!active() || controls.inert) return;
        notice.textContent = '';
        controls.inert = true;
        try { await handler(); }
        catch {
          if (active()) notice.textContent = 'Could not confirm the operation. Check your sign-in and backup service, then reopen this section.';
        } finally { controls.inert = false; }
      };
      controls.append(button);
      return button;
    }
    function choices(items: Connection[], label: string, consentText: string,
      next: (selected: Connection[]) => Promise<void>) {
      const boxes = items.map(c => check(connectionLabel(c)));
      const consent = check(consentText);
      const selected = () => items.filter((_, i) => boxes[i]?.checked);
      const button = action(label, async () => {
        if (consent.checked && selected().length) await next(selected());
      }, true);
      button.disabled = true;
      for (const box of [...boxes, consent]) box.onchange = () => {
        button.disabled = !consent.checked || selected().length === 0;
      };
    }
    function done(text: string) {
      if (!active()) return;
      clear();
      line(text);
      const finish = document.createElement('button');
      finish.type = 'button';
      finish.className = 'btn btn-md btn-ghost';
      finish.textContent = 'Close';
      finish.onclick = close;
      controls.append(finish);
    }

    function destination() {
      if (localAccountService) line('Local test service · This backup stays on this computer. It will not be available on other devices.');
    }
    destination();
    line('Account · ' + owner.email);
    action('Manage backup', async () => {
      const session = await backupSession(owner.id);
      if (!active()) return;
      const stored = await session.request({ action: 'status' }, active).catch(() => undefined);
      if (!active()) return;
      if (stored === undefined || (stored !== null && (!validIv(stored.iv) || !Number.isSafeInteger(stored.createdAt)))) {
        notice.textContent = 'Backup is unavailable on this account service. No keys were sent.';
        return;
      }
      if (!stored) {
        const items = connections(await storedSettings());
        if (!active()) return;
        controls.replaceChildren();
        if (!items.length) {
          line('No saved connections yet. Save a connection in Settings first.');
          return;
        }
        destination();
        line('Choose connections from this browser profile. These can belong to another person on a shared device.');
        let revealed = false;
        const code = recoveryCode();
        const reveal = document.createElement('details');
        const summary = document.createElement('summary');
        summary.textContent = 'Show my one-time recovery code';
        const value = document.createElement('code');
        value.textContent = code;
        reveal.append(summary, value);
        controls.append(reveal);
        line('Save the code before continuing. It disappears when you leave or after five minutes.');
        choices(items, 'Encrypt and back up once',
          'I saved the code separately and authorize uploading only these encrypted connections to ' + owner.email + '.',
          async selected => {
            if (!revealed) {
              notice.textContent = 'Open and save the recovery code first.';
              return;
            }
            const envelope = await sealConnections(owner.id, selected, code);
            if (!active()) return;
            const result = await session.request({ action: 'create', envelope }, active);
            if (result?.iv !== envelope.iv) throw new Error('Unconfirmed');
            done('Encrypted backup saved. Future changes stay local.');
          });
        reveal.ontoggle = () => { if (reveal.open) revealed = true; };
        return;
      }

      controls.replaceChildren();
      destination();
      line('Encrypted snapshot · ' + new Date(stored.createdAt).toLocaleString());
      const code = document.createElement('input');
      code.type = 'password';
      code.className = 'input';
      code.placeholder = 'Recovery code';
      code.setAttribute('aria-label', 'Recovery code');
      code.autocomplete = 'off';
      controls.append(code);
      action('Unlock on this device', async () => {
        const secret = code.value.trim();
        code.value = '';
        const data = await session.request({ action: 'read' }, active);
        if (!active()) return;
        if (!data || !data.ciphertext || data.iv !== stored.iv) throw new Error('Snapshot changed');
        const items = await unlockConnections(owner.id, {
          version: 1, iv: data.iv, ciphertext: data.ciphertext,
        }, secret).catch(() => null);
        if (!active()) return;
        if (!items) {
          notice.textContent = 'Wrong recovery code or damaged backup. Nothing restored.';
          return;
        }
        controls.replaceChildren();
        line('Choose what to replace in this browser profile. Save unsaved settings first. Restored GitHub auto-push and search auto-indexing will be off.');
        choices(items, 'Restore selected connections', 'I trust this device. These keys remain here after sign-out.',
          async selected => {
            await session.check();
            const current = await storedSettings();
            if (!active()) return;
            let patch: Partial<ExtensionSettings>;
            try { patch = restorePatch(current, selected); }
            catch {
              notice.textContent = 'A server URL does not match. Configure the original endpoint first or deselect that connection.';
              return;
            }
            await apply(patch);
            done('Restored to this browser profile. The encrypted backup is unchanged.');
          });
      }, true);

      const consent = check('Delete the saved backup for ' + owner.email + '. Local keys will stay on this device.');
      const remove = action('Delete account backup', async () => {
        if (!consent.checked) return;
        const result = await session.request({ action: 'delete', iv: stored.iv }, active);
        if (result !== null) throw new Error('Unconfirmed');
        done('Account backup deleted. Local keys are unchanged.');
      });
      remove.disabled = true;
      consent.onchange = () => { remove.disabled = !consent.checked; };
    });
  }

  toggle.onclick = () => {
    if (!body.hidden || !account) return close();
    body.hidden = false;
    toggle.setAttribute('aria-expanded', 'true');
    open(account);
  };
  return (next: Account | null) => {
    close();
    account = next;
    panel.hidden = !account;
  };
}
