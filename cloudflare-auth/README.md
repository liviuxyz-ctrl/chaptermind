# Local ChapterMind account smoke test

All accounts share one optional D1 binding, `SAVES_DB`. Apply the numbered SQL migrations in order to the same database for saves, preferences and encrypted connection backups. No binding is configured by default. Keep the existing personal RAG database separate. Local libraries, keys and separately configured sync access stay with the browser profile across sign-outs.

## Account isolation

The Worker constructs a data store for the verified session owner. Each operation binds that owner internally. The API rejects query strings and accepts only known fields. D1 has a single shared schema here, so all future private queries, joins and updates must enforce ownership. Include the owner in foreign keys to future private resources, in caches and in queued sync operations. Two accounts can have a save with the same ID.

- `GET /preferences` returns the requesting account's preferences in a `preferences` field, or null until set.
- `POST /preferences` replaces that row with a complete object such as `{"theme":"dark","targetWpm":185}`. Theme accepts system, light or dark. Reading speed accepts integers from 120 through 280. Extra fields, owner selectors and secret values in place of typed preferences are rejected.
- The extension does not automatically sync settings, keys or library data on sign-in.

## Encrypted connection backup

In **Settings → ChapterMind account → Encrypted connection backup**, sign-in alone never reads or writes a backup. **Manage backup** checks whether this account already has one. Each saved connection starts unchecked. The user must view the randomly generated recovery code, store it separately, select the connections, confirm the destination account and click **Encrypt and back up once**. Closing the section or losing the session discards the form. This choice never enables background sync.

The panel encrypts the selected fields with Web Crypto AES-256-GCM using a fresh 32-byte random key and a 12-byte random IV. The authenticated context includes the account ID and format version. The recovery code encodes the key. It is never sent to the Worker or written to extension settings. Keep it in a password manager. Losing it prevents recovery. A compromised device or someone holding both the code and backup can use the credentials. This feature does not encrypt the original local settings.

The new POST route `/connection-backup` requires the same verified extension session as saves. The Worker accepts status, read, create and delete operations. The single row per owner contains only the owner ID, IV, ciphertext and creation timestamp. Creation never overwrites an existing row. To replace a backup, explicitly delete the old snapshot first. Deletion matches both owner and IV. This removes the live row and does not revoke keys, wipe local copies or purge infrastructure recovery history.

Restore requires the same signed-in account and recovery code. The panel decrypts locally, presents an unchecked selection and requires separate confirmation. Restoring GitHub replaces the repo, branch, folder and token together with auto-push disabled. Search and custom server credentials require matching endpoint URLs. Restoring search credentials disables automatic indexing. Browser permissions and ChapterMind sessions are excluded.

The local test service can hold an encrypted copy on the same machine only. Remote use requires the migration and a compatible deployed Worker. Do not log request bodies, authorization headers or recovery codes. Verify isolation and recovery with test credentials before relying on a deployed instance.

## Saves contract

The saves and preferences routes require the configured Chrome extension origin and `Authorization: Bearer <ChapterMind session>`. The Worker checks the active WorkOS session and derives ownership from its user ID. Missing or invalid sessions return 401, foreign origins 403 and unavailable storage 503. Login and guest use require no D1 binding.

- `POST /saves` accepts JSON such as `{"id":"save-1","videoId":"abcdefghijk","timestampSeconds":42,"note":"Review","spaceId":"research"}`. Generate a unique ID once per save (prefer a UUID) and reuse it across retries. IDs allow 1–128 ASCII letters, digits, underscores or hyphens. The YouTube ID is 11 characters. Seconds are nonnegative integers. Note (up to 2,000 UTF-16 units) and Space ID default to null. Space is an owner-local reference only. Invalid or extra fields return 400.
- Creation and identical retries return 200 with `{"save":…}` including the original server `createdAt` in Unix milliseconds. Changing the payload under the same ID returns 409. Different accounts may reuse IDs independently.
- `GET /saves` returns 200 with `{"saves":[…]}`, the caller's latest 100 saves ordered by descending creation time then descending ID.

This local Worker supports Chrome only. Native clients need separate session issuance. Do not copy Chrome tokens or impersonate its origin. This slice adds no client synchronization or refresh flow.

## Extension build

No variables means guest mode with no account requests. For an existing service replace these examples with the public ChapterMind client ID and a trusted service origin you control. No source edits or provider changes are needed for an already registered installation.

~~~powershell
$env:CHAPTERMIND_WORKOS_CLIENT_ID = 'client_example'
$env:CHAPTERMIND_AUTH_ORIGIN = 'https://auth.example.org'
npm run build
~~~

Load or reload the unpacked `dist` directory. Check that the actual Chrome extension ID matches the service configuration and the registered `https://<extension-id>.chromiumapp.org/chaptermind` callback. A different unpacked directory can change the ID. Choose Sign in from the panel header or welcome screen and allow access to the displayed host. Keep the panel open through sign-in. Check the email, reopen the panel, then sign out.

Use a bare canonical HTTPS origin remotely. With just the client ID, the build targets `http://127.0.0.1:8791` for local development. Use only a trusted local Worker on that port. The local Worker's ignored `.dev.vars` needs WORKOS_CLIENT_ID, WORKOS_API_KEY, EXTENSION_ID and SESSION_KEY (32 random bytes, base64). Run `wrangler dev --local --ip 127.0.0.1 --port 8791` in this directory. Never bundle server secrets. Settings and imports cannot change the auth destination.

## Chrome service contract

Authentication calls are POSTs from the registered extension origin. By default requests omit cookies and reject redirects. For a service behind Cloudflare Access, build with `CHAPTERMIND_AUTH_ACCESS=1` and an explicit HTTPS origin. The panel checks the service's JSON `/health` endpoint before opening WorkOS. This mode allows browser cookies on the configured service only. A redirect stops the flow and offers a link to complete Access in the same profile. No code or bearer is forwarded to the login site. The service must accept authenticated extension requests under the existing policy.

- `/exchange` receives JSON with the authorization code in `code` and the S256 PKCE verifier in `verifier`. The client reads an opaque `token` from the JSON response.
- `/session` receives the bearer and returns `id`, `email` and `expires` (Unix milliseconds). If the access credential expires, the panel tries to renew it. The Chrome-only reference Worker has no renewal route and continues to use session-only login.
- Compatible services can accept the `X-ChapterMind-Renewal: 1` exchange header. If they return a ChapterMind `refreshToken` and `refreshExpires` in Unix milliseconds, the extension keeps that opaque grant in extension-local storage restricted to trusted contexts. Access tokens stay in session storage. Both keys are scoped to the service origin and public client ID. A person with access to the browser profile could still access your account. Use a separate profile on shared devices.
- `/renew` accepts the rotating ChapterMind grant as bearer. A successful response replaces both credentials. A renewal 401 or grant expiry clears both. Transient failures preserve the grant for retry. The staging service sets a seven-day maximum at sign-in and keeps the WorkOS refresh credential sealed on the server. No library or provider keys are included.
- `/logout` receives the renewal grant if present or the access bearer after local removal. A failed request leaves remote revocation unconfirmed. The hosted service may end just this installation's session. The local Worker requests WorkOS session revocation.

Run `npm test -- tests/account.test.ts tests/account-build.test.mjs` for offline checks.
