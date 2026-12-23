# Local ChapterMind account smoke test

All accounts share one optional D1 binding, `SAVES_DB`. Apply both SQL migrations in order to the same database for saves and preferences. No binding is configured by default. Keep the existing personal RAG database separate. Local libraries, keys and separately configured sync access stay with the browser profile across sign-outs.

## Account isolation

The Worker constructs a data store for the verified session owner. Each operation binds that owner internally. The API rejects query strings and accepts only known fields. D1 has a single shared schema here, so all future private queries, joins and updates must enforce ownership. Include the owner in foreign keys to future private resources, in caches and in queued sync operations. Two accounts can have a save with the same ID.

- `GET /preferences` returns the requesting account's preferences in a `preferences` field, or null until set.
- `POST /preferences` replaces that row with a complete object such as `{"theme":"dark","targetWpm":185}`. Theme accepts system, light or dark. Reading speed accepts integers from 120 through 280. Extra fields, owner selectors and secret values in place of typed preferences are rejected.
- The extension does not send preferences or credentials to this storage API. Keep provider keys local. Any future shared connection manager needs owner-scoped metadata and separate secret storage.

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

All three calls are POSTs from the registered Chrome extension origin. Requests omit cookies and reject redirects. A Cloudflare Access login redirect cannot serve as an API response. Verify API routes independently of the site root without weakening access controls.

- `/exchange` receives JSON with the authorization code in `code` and the S256 PKCE verifier in `verifier`. The client reads an opaque `token` from the JSON response.
- `/session` receives the bearer and returns `id`, `email` and `expires` (Unix milliseconds). A 401 clears the session. Chrome session storage is scoped by client ID and origin. Chrome has no refresh flow.
- `/logout` receives the bearer after local removal. A failed request leaves remote revocation unconfirmed. The hosted service may end just this installation's session. The local Worker requests WorkOS session revocation.

Run `npm test -- tests/account.test.ts tests/account-build.test.mjs` for offline checks.
