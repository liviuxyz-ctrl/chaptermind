# Local ChapterMind account smoke test

Only the optional saves service uses account-owned storage. It requires a separate D1 database bound as `SAVES_DB` with `migrations/0001_saves.sql` applied. No binding is configured by default. Never bind the personal RAG database. Local libraries, keys and separately configured sync access stay with the Chrome profile across sign-outs.

## Saves contract

Both routes require the configured Chrome extension origin and `Authorization: Bearer <ChapterMind session>`. The Worker checks the active WorkOS session and derives ownership from its user ID. Missing or invalid sessions return 401, foreign origins 403 and unavailable storage 503. Login and guest use require no D1 binding.

- `POST /saves` accepts JSON such as `{"id":"save-1","videoId":"abcdefghijk","timestampSeconds":42,"note":"Review","spaceId":"research"}`. Generate a unique ID once per save (prefer a UUID) and reuse it across retries. IDs allow 1–128 ASCII letters, digits, underscores or hyphens. The YouTube ID is 11 characters. Seconds are nonnegative integers. Note (up to 2,000 UTF-16 units) and Space ID default to null. Space is an owner-local reference only. Invalid or extra fields return 400.
- Creation and identical retries return 200 with `{"save":…}` including the original server `createdAt` in Unix milliseconds. Changing the payload under the same ID returns 409. Different accounts may reuse IDs independently.
- `GET /saves` returns 200 with `{"saves":[…]}`, the caller's latest 100 saves ordered by descending creation time then descending ID.

Native clients still need their own verified sign-in callback and independent session issuance. The current Worker rejects missing origins. Do not copy Chrome tokens or impersonate its origin. This slice adds no client synchronization or refresh flow.

## Manual setup for a future sandbox test

1. From the repository root run `npm ci` and `npm run build`. Load `dist` unpacked in Chrome and copy its extension ID.
2. Use a dedicated ChapterMind WorkOS test environment with AuthKit and email verification. Register exactly `https://<extension-id>.chromiumapp.org/chaptermind` as its redirect. Use the default WorkOS API domain. Never reuse PretReal configuration or accounts.
3. Put only the public client ID in the `clientId` constant in `src/sidepanel/account.ts`. Rebuild and reload the extension. The empty default disables login.
4. In this directory create an ignored `.dev.vars` with `WORKOS_CLIENT_ID`, `WORKOS_API_KEY`, `EXTENSION_ID` and `SESSION_KEY` (an independent base64 encoding of 32 random bytes). Keep these values out of the extension except for the public ID. With Wrangler 4 installed, run `wrangler dev --local --ip 127.0.0.1 --port 8791` here. Only test on a trusted machine with this Worker controlling the loopback port.
5. In Settings open ChapterMind account. Check cancellation, then sign in and allow loopback access. Reopen the panel and check the email. Repeat in another clean profile with a second user. Sign out in one profile and confirm the other still works. Disconnect the network and verify guest use and local sign-out.

Chrome handles the authorization callback. State and the PKCE verifier live in the initiating panel. The Worker accepts only a code and verifier, reads identity from its direct WorkOS exchange and checks the matching active session. It never accepts a caller-supplied provider token. The AES-GCM bearer in Chrome session storage expires after one hour or becomes unavailable on browser restart. No refresh token is retained. The Worker checks up to 300 provider sessions per lookup and fails closed. Sign-out removes local state first and requests revocation of that session only. If offline, a copied bearer may remain valid until expiry. Closing Chrome or reaching local expiry does not revoke the hosted session.

Run `npm test -- tests/account.test.ts` at the repository root for mocked checks. Live AuthKit redirects, browser permissions and hosted sign-out still require the sandbox smoke test.
