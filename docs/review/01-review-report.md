# ChapterMind review report

Reviewed at commit `b21496f` (manifest 0.3.0) on 2026-12-06. Read-only pass: no source file was changed.

**How to read this.** Findings are grouped by area. Each has an ID, a severity, a location, the problem, and a concrete fix. Paths are relative to the repo root. Severity: **high** = data loss, wrong results, a security exposure, or a blocker for v0.4; **med** = real cost or friction with a workaround; **low** = cleanup.

**Checks run.** `npx tsc --noEmit -p .` passes with 0 errors. `npx vitest run` passes: 17 files, 85 tests. `npm run test:e2e` and `npm run build` were not run (the build writes to `dist/`; the e2e script needs a Windows Playwright Chromium and live YouTube, `scripts/e2e-test.mjs:15-33`, `:106`). The Worker was not deployed or called. Cloudflare platform limits quoted below are from memory and marked "verify".

**Short names used in tables:** BG = `src/background/index.ts`, YC = `src/content/youtube-content.ts`, MW = `src/content/main-world.ts`, SP = `src/sidepanel/main.ts`, HTML = `src/sidepanel/sidepanel.html`, CSS = `src/sidepanel/sidepanel.css`, WK = `cloudflare-rag/src/index.ts`.

## The ten findings that matter most

| # | Finding | ID |
| --- | --- | --- |
| 1 | Live Cloudflare credentials sit in plaintext in the repo root and in the Antigravity logs; rotate them | S-1 |
| 2 | Permanently deleting a video leaves its chunks searchable in the RAG index | R-1 |
| 3 | Trashed videos are re-indexed by the GitHub Action | R-2 |
| 4 | Every search reads the whole `chunks` table into the Worker | R-3 |
| 5 | The watch-plan model (`keep / fast 1.75x / skip`) is the one the v0.4 spec rejects | G-1 |
| 6 | "Every skip is reversible" is not true for four skip paths | G-2 |
| 7 | Any script on youtube.com can forge the transcript channel | S-2 |
| 8 | Two different chunkers and hash schemes re-embed each other's work | R-4 |
| 9 | No first-run flow; Analyze without a key fails with a technical error | U-1, U-2 |
| 10 | Permanent delete and Empty Trash have no confirmation | U-3 |

---

## 1. Architecture

The full map and both diagrams are in [02-architecture.md](02-architecture.md). Findings:

| ID | Sev | Where | Problem | Fix |
| --- | --- | --- | --- | --- |
| A-1 | med | `BG:797-2030` (whole file 2636 lines); `SP` 4837 lines; `YC` 2180 lines | Three files hold 46% of the source. The service worker is one 1,240-line `switch` mixing settings, AI, Library, GitHub, RAG, bridge and queue | Router with a `Record<type, handler>` registry and handler modules (`handlers/ai.ts`, `library.ts`, `sync.ts`, `jobs/`). Split the panel by tab and the content script into playback / hud / capture |
| A-2 | med | `BG:1355-1419` vs `BG:2459-2525` | The analysis pipeline exists twice and behaves differently: the queue path always strips sponsors (`:2462`), ignores `aiFallbackSponsorDetection` (only at `:1396`), and validates with the loose `'any'` schema (`:2486-2490`) where the API path uses `'analysis'` (`:1385`) | One `analyzeAndSave(meta, transcript, chapters, sponsors, opts)` used by both |
| A-3 | med | `BG:916-1087`, `:1837-1858` | Bulk auto-categorise, auto-tag and "index all" loop AI calls inside a single `onMessage` event. One AI call may take 150 s (`src/shared/ai-client.ts:126`). MV3 can terminate the worker mid-run (5-minute event limit, verify) | Persisted, resumable jobs driven by `chrome.alarms`, with progress broadcasts and cancel |
| A-4 | med | `YC:776-780`, `:1531-1537`; dropped at `BG:2619` | `VIDEO_STATE_CHANGED` is sent about every 900 ms with the full state, transcript included, through `runtime.sendMessage`. It wakes the service worker during all playback | Long-lived port to the side panel carrying time ticks; full state only on change |
| A-5 | med | `BG:2271-2290` vs `src/shared/ai-client.ts:126` | Stale-job recovery resets a running job after 90 s, but one AI call can legitimately run 150 s. It runs on every `QUEUE_LIST`, including each YouTube tab load (`YC:2140`) | Heartbeat `updatedAt` during work; never reset ids in `inFlightQueueVideoIds` |
| A-6 | med | `BG:1985-2002` | `QUEUE_REMOVE` frees the concurrency slot while the job is still inside `runAi`, so a third job starts (cap at `:2052`) and the removed job still writes its entry (`:2501`) | AbortController per job; hold the slot until the promise settles |
| A-7 | med | `src/shared/types.ts:344-486`; `BG:792-796` | Requests are a typed union, but responses are `Promise<unknown>` and each caller casts. No runtime validation at trust boundaries (`KB_IMPORT_BULK` trusts `msg.entries`, `BG:1157-1163`) | `ResponseMap` keyed by message type; schema guards on import, GitHub/cloud pull, and content-script messages |
| A-8 | low | `BG:1744-1803` vs `:1721`, `:686-693` | `GITHUB_FETCH_ALL` is not serialised with pushes and can race an auto-push over the sync hashes (`:1788` vs `:772`) | Wrap it in `enqueueGithubTask` too |

## 2. Code quality

| ID | Sev | Where | Problem | Fix |
| --- | --- | --- | --- | --- |
| Q-1 | med | `tests/*.test.ts` (17 files) | Tests cover only `src/shared/*` pure helpers. Zero tests for `BG`, `src/content/*`, `SP`, or `cloudflare-rag/`. The message allow-list, queue state machine, bridge flow and the whole Worker are untested | `handleMessage` tests with a `chrome.*` mock; Worker tests with `@cloudflare/vitest-pool-workers` (local D1, stubbed AI) |
| Q-2 | low-med | see list below | Ten pieces of logic exist in two or more places | Move each to `src/shared/` and import |
| Q-3 | low-med | about 42 empty catches in `BG`, 18 in `SP`; e.g. `BG:739-741`, `:2227-2229` | Failures are discarded. A failed RAG delete or headless fetch leaves no trace | Log to the activity log at warn level instead of swallowing |
| Q-4 | low-med | `BG:2163`, `:2213`; `src/shared/sponsorblock.ts:150` | No timeout on YouTube and SponsorBlock fetches from the service worker; a hung request holds a queue slot | `AbortSignal.timeout()` |
| Q-5 | low | `scripts/build.mjs:134-140` | `sourcemap: false`, `minify: false`, and no typecheck in `npm run build`; only `npm run check` and CI gate types. `target: ['chrome120']` (`:138`) disagrees with `minimum_chrome_version: "116"` (`manifest.json:37`) | Run `tsc --noEmit` as a prebuild; emit external sourcemaps; align target and minimum version |
| Q-6 | low-med | `.github/workflows/release.yml:30-31`; `scripts/e2e-test.mjs:15`, `:105`, `:202` | E2E is not in CI, is Windows-only, and depends on a live YouTube video and live SponsorBlock data | Route-mocked YouTube fixture under Linux Playwright in CI |
| Q-7 | low | `.github/workflows/release.yml:11-12`, `:36`, `:53` | `contents: write` is workflow-wide (including PR builds); the release action is pinned by tag, not SHA; nothing checks that the git tag equals the manifest version | Scope the permission to the release job; pin by SHA; add a tag/version check |
| Q-8 | low | `BG:853-856`; `src/shared/kb-storage.ts` `clearAllEntries`; `src/shared/ai-client.ts:99`; `src/shared/chunker.ts:229` | Dead code: the `KB_SAVE` handler has no sender; `clearAllEntries` has no references; `callAiProvider` and `mergeTranscriptCues` are used only by tests; `findChapterForSec` is only reached when it must return `'Transcript'` | Delete |
| Q-9 | low | `BG:763-771`, `:752`, `:780` | Confused retry: `if (!res) throw firstErr` is unreachable and `autoPushQueued = false` is set twice | Simplify to try / retry once / rethrow |
| Q-10 | low | `tsconfig.json:16` | Typecheck covers `src/**` and `tests/**` only; `scripts/*.mjs` and `cloudflare-rag/` are outside it | Add a root script that also runs `tsc -p cloudflare-rag` |

**Q-2 duplication list** (both locations given):

- Balanced-JSON extraction: `BG:2121-2159` and `MW:61-92`.
- Watch-page caption extraction and English-track selection: `BG:2161-2230` and `MW:220-241`, `:353-361`, `:554-628`.
- Video id from location: `MW:30-42` and `YC:111-121`, although `src/shared/youtube-url.ts` exists.
- `sendMessage` wrappers with different error semantics: `src/content/ai-bridge.ts:19`, `YC:95`, `SP:190`.
- Code-fence stripping: `BG:373`, `:957`, `:1047`; `src/shared/novelty.ts:150`; `src/shared/watch-plan.ts:220`.
- RAG-or-local prompt building: `BG:1494-1533` and `:1622-1664`.
- Remote profile merge: `BG:1763-1787` and `:1901-1909`.
- `hasApiKey`: `BG:1186` and `:1232`. `providerLabel`: `BG:1374-1377` and `:2476-2479`.
- SHA-256 hex: `src/shared/sponsorblock.ts:66` and `src/shared/chunker.ts:50`.
- int8 quantise and cosine: `WK:100-144` and `src/shared/chunker.ts:253-284`.

**What is in good shape.** `tsconfig.json:7-9` is strict with `noUncheckedIndexedAccess`. `dist/` is not tracked (`.gitignore:2`) and is in sync with source (built 2026-12-06 12:07, after the newest source file). The side panel builds DOM with `textContent`, never `innerHTML` with data (`SP:2069`, `:2174`, `:1608`).

## 3. Security and user data

| ID | Sev | Where | Problem | Fix |
| --- | --- | --- | --- | --- |
| S-1 | **high** | `.local-cf-rag-import.json` (repo root); Antigravity logs under `~/.gemini/antigravity/brain/53f4bb91-…/.system_generated/logs/` and the `.db` | The file holds the live Worker URL, RAG bearer key, and a Cloudflare Access service-token id and secret in plaintext. It is gitignored (`.gitignore:5`) and has no git history, so the repo is clean. The same values appear in the Antigravity transcript (steps 448, 450, 478, 524), with the account id and email | Rotate the RAG key and the Access service token now. Delete the file after import. Values were not printed during this review |
| S-2 | med | `YC:1668-1727`, `:1596-1608`; `MW:672-704` | The MAIN ↔ isolated channel is `window.postMessage(..., '*')` identified by a `source` string. Any page script can post a fake transcript or metadata. It flows into AI prompts, saved Library entries (`BG:2017-2025`), GitHub and the RAG index | Per-load random nonce created by the isolated script at `document_start` and required on both sides; or `chrome.scripting.executeScript({world:'MAIN'})` return values. Schema-check transcripts |
| S-3 | med | `src/shared/settings-export.ts:42-58`; `SP:4302-4305` | Settings import accepts `ragEndpointUrl`, `githubRepo`, `customBaseUrl`, `apiProvider` and saves them directly. Stored secrets are then sent to the imported endpoint (`src/shared/rag-client.ts:69-84`, `src/shared/ai-client.ts:233-234`), and auto-index / auto-push ship the Library there (`BG:723-733`) | Exclude endpoint and repo keys from import, or show the new hosts and require confirmation; clear stored secrets when an endpoint's origin changes |
| S-4 | med | `WK:68-76`; `src/shared/rag-client.ts:104` | The Worker reflects any `Origin` with `Access-Control-Allow-Credentials: true`, and the client sends `credentials: 'include'`. The bearer check still applies, but any website can make credentialed requests to the Worker | Allow-list `chrome-extension://<id>` from a var; no CORS headers otherwise. The service worker does not need CORS when it has the host permission |
| S-5 | med | `WK:809-815`, `:232`, `:227-230`, `:629-632` | One shared key grants read, write and delete on everything. No rate limit. Authenticated callers can pick any Workers AI model via `body.embeddingModel` and send unbounded chunk counts and sizes. (The key comparison itself is constant-time, `WK:88-98`.) | Rate-limit binding; pin or allow-list the model; cap chunks per request (~300) and text per chunk (~4 KB); separate read and write keys |
| S-6 | med | `BG:1157-1163`, `:1749-1752`, `:1893-1899`; `SP:4092-4095` | Library data from file import, GitHub fetch and cloud pull enters IndexedDB with no shape validation. Rendering is DOM-safe, but malformed entries can crash the UI and imported text is later sent to prompts | Schema-validate `KnowledgeEntry` with length caps at these three boundaries |
| S-7 | med-low | `BG:282`; `src/shared/types.ts:149-185`; `SP:4286-4291` | AI keys, the GitHub PAT, the RAG key and the Access secret are stored in plaintext in `chrome.storage.local`. Mitigations exist: nothing in `storage.sync`, redaction before content scripts (`BG:286-291`), exclusion from the safe export (`src/shared/settings-export.ts:3-27`). A separate button downloads the secrets as plain JSON | Keep secrets under a separate storage key; warn before the secrets export and offer passphrase encryption |
| S-8 | low-med | `manifest.json:10`, `:24-26` | `tabs` triggers a "read your browsing history" warning; host permissions already cover the tabs that are queried (`SP:2541`). `https://*.workers.dev/*` gives cookie-bearing access to every Worker on that domain. localhost is always on | Drop `tabs`; move `*.workers.dev` and localhost to `optional_host_permissions` and request the exact origin, as custom AI URLs already do (`SP:3059-3069`) |
| S-9 | low-med | `BG:108-121`, `:2622`, `:1554-1560`; `src/shared/types.ts:291-305` | The content-script allow-list is not per origin: the AI-site bridge may call `QUEUE_ADD` and `SETTINGS_SAVE`; `GET_BRIDGE_TASK` returns `meta` and the cleaned transcript to a script on a third-party site that needs only the prompt | Check `sender.origin` per message type; return only `prompt`, `kind`, `id`, `title` |
| S-10 | low | `BG:2017-2025`, `:2232-2239` | `HEADLESS_TRANSCRIPT_CAPTURED` resolves by video id without checking that `sender.tab.id` is the headless tab | Compare tab ids |
| S-11 | low | `SP:4481-4566` | The panel's broadcast listener accepts `SETTINGS_UPDATED` and others from any extension context, including content scripts | Accept only when `!sender.tab` |
| S-12 | low | `src/content/ai-bridge.ts:102-131` | Reply capture falls back to the latest `article` or any code block containing `"tldr"`, so it can import page content that is not the model's reply | Scope to the assistant turn that follows the pasted prompt |
| S-13 | low | `src/shared/rag-client.ts:310-333` | Retrieved transcript passages are pasted into the prompt with no delimiters or "treat as data" instruction | Fence each passage and instruct the model to ignore instructions inside passages |
| S-14 | low | `WK:839-844` | 500 responses return raw `err.message`, which can include D1 SQL text | Log details; return a generic message with a request id |
| S-15 | low | Cloudflare dashboard (not in repo); Antigravity transcript step 502 | The earlier agent changed the Access application covering all Workers: preflight bypass on, `SameSite=None` cookies, and an added service-auth policy. This affects every Worker on the subdomain | Review that Access application's settings by hand. Assumption: the change is still in place; it cannot be verified from the repo |

**Data that leaves the browser** (for a privacy note in the UI):

- To the chosen AI provider: the cleaned transcript, title, description, and the user's care / ignore topics (`BG:1369-1373`); Library titles, tags and summaries for auto-categorise and auto-tag (`BG:942`, `:1026`); Library questions with matched entries (`BG:1663`).
- To Claude / ChatGPT / Gemini web tabs: the same prompts, through the DOM and clipboard (`src/content/ai-bridge.ts:249-252`).
- To GitHub: the full Library and interest profile. A public repo is labelled "Public" but not blocked (`SP:4450`).
- To the Cloudflare Worker: all entries and the profile (`BG:1866-1873`).
- To SponsorBlock: a 4-character hash prefix by default (`src/shared/sponsorblock.ts:140-143`).

**Checked, nothing to fix.** No `eval` or remote code; strict extension-page CSP (`manifest.json:34-36`); no `web_accessible_resources` or `onMessageExternal`; sender id check and allow-list (`BG:2614-2625`); AI and RAG errors are scrubbed of keys (`src/shared/ai-client.ts:67-74`, `src/shared/rag-client.ts:130`); Gemini key is sent in a header (`src/shared/ai-client.ts:132`); OpenRouter OAuth uses PKCE (`BG:1692-1703`); all Worker SQL uses bound parameters (`WK:234-238`, `:372-375`, `:421-424`).

## 4. RAG backend

**Pipeline in one paragraph.** The extension chunks each Library entry (one overview chunk, one per chapter, and transcript windows of up to 75 s / 1400 characters with 15 s overlap; `src/shared/chunker.ts:132-250`) and posts them to `POST /index`. The Worker embeds with `@cf/baai/bge-base-en-v1.5` in batches of 32 (`WK:146-160`), quantises to int8, and stores the vectors as blobs in D1 next to an FTS5 table (`cloudflare-rag/schema.sql:12-43`). `POST /search` embeds the query, loads the chunk table, scores cosine in JS, runs FTS5 BM25, fuses with RRF at 0.65 / 0.35, and caps at 3 chunks per video (`WK:351-476`). The extension builds the prompt and calls the LLM (`BG:1626-1666`). There is no Vectorize, KV, R2, queue or cache.

| ID | Sev | Where | Problem | Fix |
| --- | --- | --- | --- | --- |
| R-1 | **high** | `BG:858-862`; `BG:735-742` | `KB_DELETE` never calls `maybeDeleteFromRag`, so a permanently deleted video stays searchable and keeps feeding answers. Delete-on-trash exists (`BG:1124`) but swallows failures with no retry | Call delete on `KB_DELETE`; put failed deletes in a persisted outbox and retry |
| R-2 | **high** | `cloudflare-rag/kb-repo-sync.yml:55-62`, `:155`; `WK:563`; `src/shared/github-sync.ts:298` | Trashing a video only updates `index.json.trashedVideos`; the video's JSON stays in the repo. The Action ignores `trashedVideos`, and when its changed-file set is empty it re-indexes every JSON, trashed ones included | Have the Action call `DELETE /video/:id` for trashed ids, or remove the Action as an ingest path (see architecture change 12) |
| R-3 | **high** | `WK:379-383`, `:372-376` | Every query selects all chunk rows with 768-byte blobs and full text, then scores in JS. At ~500 videos × 30 chunks that is ~15k rows per query. This grows linearly and will hit Worker CPU and D1 daily read limits (verify) | Move vectors to Vectorize with metadata indexes. Stopgap: select only `id, vec_int8` and filter columns, then fetch text for the top K |
| R-4 | **high** | `cloudflare-rag/kb-repo-sync.yml:73-148`, `:156` vs `src/shared/chunker.ts:26-54`, `:77-250` | The Action has its own chunker: no overlap (`:145`), ignores chapter bounds, omits takeaways and topics, and hashes the raw file. Hashes never match the extension's, so the two paths re-embed each other's output on every sync | One shared chunker (ideally in the Worker) and one hash |
| R-5 | **high** | `WK:232` vs `WK:360`; `WK:130` | `/index` honours a client-supplied model; `/search` always uses the env model and never filters by model or dimension. `cosineInt8` silently truncates to the shorter vector | Remove or allow-list `body.embeddingModel`; reject vectors whose dims differ; add `WHERE dims = ?` |
| R-6 | **high** | `cloudflare-rag/` (no test files; `cloudflare-rag/package.json:6-12` has no test script) | The Worker has no tests. Client coverage is 3 chunker tests and one happy-path HTTP mock (`tests/rag-and-chunker.test.ts`) | Worker test suite: index → search → delete, hash-skip, model mismatch, filters, auth, CORS |
| R-7 | med | `BG:1128-1136`, `:983`, `:1077`, `:1099`, `:1584`, `:1897`, `:1272-1314` | Restore, auto-categorise, auto-tag, global tag delete, bridge import, cloud pull and Clip never re-index. Filters return stale results and a restored video stays missing from search | Route every write through one `saveEntry()` that queues an index operation |
| R-8 | med | `src/shared/chunker.ts:205-208` | Cues outside chapter ranges (before the first chapter, in gaps, after the last end) are dropped from transcript chunks; overlapping chapters duplicate cues | Bound each chapter by `[previous end, next start)`; give the last chapter no upper bound |
| R-9 | med | `src/shared/chunker.ts:44-48` | The content hash samples every 5th cue and omits chapter `topicTags` and duration, so most transcript edits do not trigger a re-index | Hash the full `embedText` of every derived chunk |
| R-10 | med | `src/shared/chunker.ts:56-64`, `:165`, `:196`, `:223`; `WK:240-251` | Tags and category are part of every chunk's embedded text and the skip check is per video, so one tag edit re-embeds the whole video | Keep mutable metadata out of `embedText` (filters already use columns); hash per chunk and reuse unchanged vectors |
| R-11 | med | `WK:405-473`; `BG:1509`, `:1639` | No relevance floor. Dense ranking always returns candidates, so `hits.length > 0` is always true once the index is non-empty: the local fallback never runs and off-topic questions get 10 unrelated passages | Return the similarity and drop dense hits under a calibrated floor (start near 0.4) |
| R-12 | med | `WK:421-423`, `:438-439` | BM25 ignores category / tag / entity filters; with a filter on, its 32 slots can all be discarded later | Apply the same filter in the FTS query or join `chunks` |
| R-13 | med | `WK:162-171` | The FTS sanitiser drops non-ASCII characters, dotted versions and single characters: "GLM 5.4" becomes `"glm"`, "C++" becomes nothing. `docs/rag-architecture.svg:170` advertises exact-id matching | Keep `.`, `+`, `#` inside quoted tokens; use `\p{L}\p{N}` with the `u` flag; drop a small stopword list |
| R-14 | med | `WK:365`; `cloudflare-rag/wrangler.jsonc:23` | Queries are embedded without the bge query instruction, and the model is English-only | Prepend the bge query prefix for queries; offer `@cf/baai/bge-m3` as a config option |
| R-15 | med | `WK:276-340`, `:299` | Re-index is not atomic: the delete is in batch 1 and inserts are spread over later 80-statement batches. A failure mid-way leaves a partly indexed video. Client-supplied chunk ids are not validated | Single batch when it fits, or write a new generation and flip `video_meta` last; require ids to start with `${videoId}:` |
| R-16 | med | `WK:362-366`, `:369-383`, `:418-430` | Query embedding, row load and FTS run one after another although they are independent. `docs/rag-pipeline.svg:109` calls it parallel | `Promise.all` |
| R-17 | med | `WK:635-644`, `:703-721`, `:727`; `src/shared/rag-client.ts:243`, `:250-274`; `BG:1888` | Each 3-entry push batch re-reads the whole `kb_entries` and `video_meta` tables; every push uploads the whole Library; pull always uses `since=0` | `WHERE video_id IN (…)`; a hash-manifest diff endpoint; persist `serverTime` for incremental pull |
| R-18 | med | `WK:550-625`, `:744` | Server-side GitHub backup fails silently: every step returns on non-OK, the final ref update is unchecked, and errors are swallowed | Check the ref update, retry once on conflict, expose backup status in `/health` |
| R-19 | med | `cloudflare-rag/schema.sql` (only `IF NOT EXISTS`); `WK:762-767` | No schema versioning or migrations; `/sync/pull` has no pagination | `wrangler d1 migrations`; limit and cursor on pull |
| R-20 | low | `cloudflare-rag/schema.sql:35-43`; `WK:278`, `:481` | FTS deletes filter on an UNINDEXED column, a full scan per delete | External-content FTS5 table keyed by rowid |
| R-21 | low | `WK:358` | A non-numeric `topK` becomes `NaN` and disables the result cap | `Number.isFinite` guard |
| R-22 | low | `src/shared/rag-client.ts:166` | An edit that leaves zero chunks skips the request, so old chunks stay | Call delete instead |
| R-23 | low | whole Worker | No caching of query embeddings or results | Cache API or KV keyed by `sha256(model + normalised query)` |
| R-24 | med | `docs/rag-pipeline.svg:59-62`, `:81-82`, `:111-113`, `:124`; `docs/rag-architecture.svg:126`, `:183`, `:199-268`, `:277`; `README.md:171`, `:258` | The diagrams describe Ollama / WASM embedders, IndexedDB and Qdrant stores, a reranker, "top 24" and `credentials: 'omit'`. None exists; code uses 32 candidates (`WK:411`, `:422`) and `credentials: 'include'` (`src/shared/rag-client.ts:104`) | Redraw from the code; mark future work as roadmap |

**Cost and latency summary.** Cost today is dominated by re-embedding (R-4, R-9, R-10) and by row reads per search (R-3). Latency is dominated by the full-table read (R-3) and three sequential steps (R-16). There is no caching (R-23). The free-tier headroom in the spec (`docs/specs/v0.4-spec.md:21`) is a storage figure; the daily-read budget is the limit that R-3 will reach first.

## 5. UI and UX

Side-by-side screens are in [ui-before-after.html](ui-before-after.html). The current UI was read from code; `docs/sidepanel-preview.png` and `docs/youtube-player-preview.png` are out of date (no speed pill or goal box; banner shown at the top; strip missing the pace buttons).

| ID | Sev | Where | Problem | Fix |
| --- | --- | --- | --- | --- |
| U-1 | **high** | `BG:2594-2596`; `HTML:54-59`; `SP:3026` | No onboarding. A new user sees "Open any YouTube video" and a small "Set up AI" chip. `onInstalled` only registers context menus | Three-step setup card in the Now tab using the existing OAuth handler (`SP:4194`) |
| U-2 | **high** | `SP:969-980`, `:3503-3559`; `src/shared/ai-client.ts:122` | Analyze stays enabled without a key and fails with "No API key configured for openrouter…", no link to Settings | When `engineLabel().ready` is false, relabel the button "Set up AI →" and route to `openSettingsTab()` (`SP:3055`) |
| U-3 | **high** | `SP:2092-2100`, `:4082-4086` | "Delete" in Trash and "Empty Trash" delete permanently with no confirmation | Confirm with a count. Also confirm log clear (`SP:4337-4343`) and key disconnect (`SP:4219-4234`); add Undo to the trash banner (`SP:2196-2206`) |
| U-4 | **high** | `HTML:36-40`; `SP:3075-3085` | `role="tablist"` with children that have no `role="tab"`, `aria-selected` or arrow-key support; sections are not tabpanels | Add roles, update `aria-selected` in the click handler, handle Left / Right |
| U-5 | **high** | `SP:1337-1342`, `:1460-1462`, `:1600-1601`, `:2217-2221`, `:2163-2170`, `:3165-3171` | Chapter cards, segment cards, cue rows, Library cards, the timestamp badge and the timeline are click-only `div` / `span` elements. Keyboard users cannot reach them | Real `<button>`s; `aria-expanded` on Library cards; timeline as `role="slider"` with arrow keys |
| U-6 | **high** | `SP:1371`, `:1394`, `:608`, `:1490`, `:2199`, `:4657`; `YC:1478` | Icon-only buttons whose accessible name is a glyph (★ ⊘ ↩ ✕ ⏭ 🗑 ↻) | `aria-label` from the existing `title` text |
| U-7 | **high** | `YC:1386`, `:1170-1261` | The in-page strip's top row holds up to 15 buttons and duplicates the panel's pace popover | Prev / Next / Undo / Peak plus one speed menu; the rest in an overflow |
| U-8 | med | `SP:226-228`, `:3521`; `src/shared/ai-client.ts:125-127` | The "Analyzing…" banner hides after 6.5 s while the call may run 150 s. No elapsed time, no cancel; the list still says "No chapters yet" | Inline status row with model, elapsed time and Cancel; skeleton rows; wire a cancel message to the existing AbortController |
| U-9 | med | `SP:193-198`, `:3239`, `:3292`, `:3318`, `:3553`, `:3646`, `:4099`, `:4737-4741` | Raw `err.message` and `chrome.runtime.lastError` text reach the user | `friendlyError(err)` mapping (no key, 401, 429, timeout, lost tab, parse failure), each with an action; raw text to Logs |
| U-10 | med | `SP:3755-3782`, `:1708-1747`; `HTML:367` | Ask: loading text reuses the answer box, errors are styled as answers, no cancel, no `aria-live`, no close | Distinct loading and error states, Retry, `aria-live="polite"`, close button |
| U-11 | med | `SP:1576-1579` | Transcript tab says "Transcript unavailable" while it is still loading | Check the loading status first |
| U-12 | med | `SP:1595`, `:1589` | Transcript rendering stops at 600 cues with no indicator; the status line reports the full count | "Show remaining N" or virtualise |
| U-13 | med | `SP:2927-2932`, `:2766-2767` | The model list shows "Loading free models…" forever after a silent failure | Track load error; show "Couldn't reach OpenRouter · Retry" |
| U-14 | med | `HTML:93-128`, `:211-262` | About 42 buttons and 9 inputs on the Now tab before per-row controls; two AI rows compete | Collapse bridges into "More ▾"; one goal box; one summary line for filters |
| U-15 | med | `HTML:315-438` | Library has 29 buttons and five stacked toolbar / chip rows before the first card | "Sync ▾", "Organize ▾", unified search + Ask, entity / tag filters in a menu |
| U-16 | med | `HTML:457`, `:596`, `:840`; `:591`, `:641`, `:724`; `SP:2997-3021` vs `:4246-4274` | Settings opens three accordions by default (~35 inputs). Some changes save instantly, others need one of three Save buttons; a cloud pull or import re-render overwrites unsaved edits (`SP:3905`, `:4308`) | All closed with status summaries; autosave with a "Saved" tick |
| U-17 | med | `CSS:2`, `:10`, `:107-109`, `:179-183`, `:371-375`; `YC:1110` | Contrast: `--subtle #71717a` on `--bg #09090b` is 4.11:1 and carries 11 px text; primary hover white on `#059669` is 3.77:1; strip action colour on `#212121` is 3.33:1 | `--subtle` ≈ `#8b8b94` (≈ 5.3:1); hover `#047857` with dark text |
| U-18 | med | `CSS:418`, `:1834`, `:2149`, `:2379`; no `:focus-visible` anywhere | `outline: none` with a barely visible or no replacement; no focus ring rule in the stylesheet | Global `:focus-visible { outline: 2px solid var(--cyan); outline-offset: 2px }` |
| U-19 | med | `SP:2048`, `:2220`, `:1623`; `YC:936` | Full re-renders destroy keyboard focus: the Library list on every expand, the Now tab on every toggle, the strip's shadow root on every update (including after Enter in its filter input) | Patch in place or restore focus by data id |
| U-20 | med | `HTML:218-225`, `:276-282`, `:379`, `:404-405` | Checkboxes and buttons nested inside `<summary>`, which is invalid interactive nesting | Move controls into a header row beside the `<summary>` |
| U-21 | med | `SP:599` vs `YC:1913-1916` | The banner says "Alt+Z reverses any skip", but Alt+Z only works when the YouTube page has focus | Panel-level Alt+Z listener sending `UNDO_LAST_SKIP` |
| U-22 | med | `SP:1329` vs `HTML:94`; `SP:3050`; `YC:1220-1223` vs `:1506` | Copy mismatches: "Analyze via API" (button is "Analyze"); "subscription below" (buttons are beside); "✨ AI Chapters / KB" promises to generate chapters but only opens the panel | Correct the strings; make the strip button start analysis or rename it |
| U-23 | med | `CSS` (about 27 button / chip classes, e.g. `:320`, `:342-400`, `:674`, `:1747`, `:2004`); 92 hex literals after `:root` | No component system: many near-identical button and chip classes; status colours have no tokens | Button (4 variants × 2 sizes), Chip, IconButton; add `--warn`, `--success`, tint tokens |
| U-24 | med | `HTML:39`; `SP:2133`, `:2034`, `:2044`; `HTML:215`, `:236`; `YC:1252` | Mixed vocabulary: Library / Knowledge Base / KB; Trash / Recycle Bin; Don't Care / Ignore / Auto-Skip Filter / Filters | One glossary: Library, Trash, Skip topics, Plan |
| U-25 | med | `YC:326-330` vs `:408-412`; `YC:1950-1963`; `YC:949` | In-page collisions: two toasts overlap; global `!important` rules restyle YouTube's own menu nodes; the strip is hard-coded dark on light YouTube | One stacked toast container; wrapper in a shadow root; follow the page theme |
| U-26 | med | `CSS:663-672`, `:1202-1210` | The ★ / ⊘ feedback buttons are at 45% opacity until hover; category chips scroll horizontally with a hidden scrollbar | Full opacity on the active row and on focus; edge fade or wrap |
| U-27 | low | `CSS:304-308`, `:1281`, `:650` | At ~320 px the AI bar has no wrap and can overflow; fixed 140 px select; 44 px sub-line indent | `flex-wrap` or the "More ▾" collapse |
| U-28 | low | 12 rules at 9–10 px (e.g. `CSS:217`, `:1506`, `:1680`), ~22 at 10.5 px | Text below 11 px | Floor at 11 px |
| U-29 | low | no `_locales/`, no `chrome.i18n` use | All strings are hard-coded English with manual plurals (`SP:1966`, `:3234`) | Move to `_locales/en/messages.json` when v0.4 relabels everything |
| U-30 | low | `docs/specs/v0.4-ui-mocks.html:7`, `:15`, `:839` | The existing mock depends on an Antigravity-hosted Tailwind script and undefined CSS variables, so it does not render properly outside that IDE. Its transcript dimming checks `'skip'` while actions are `'suggest_skip'` | Use the new self-contained mock as the reference |

**What the v0.4 mock would silently remove.** Its NEW panel has no TL;DR (`SP:1191-1202`), no ★ / ⊘ Don't Care controls or topic drawer (`SP:1368-1416`, `HTML:211-241`), no chapter source toggle or chapter search (`HTML:246-262`), no Paste import, no open-tabs bar or headless queue, no Ask via Claude / ChatGPT / Gemini, no entity / tag filters, no trash restore, and none of the Settings inputs (keys, model list, GitHub, interests, category rules). The proposal in the new mock keeps the first two in the Now tab and puts the rest behind "More ▾", "Organize ▾" and Settings.

## 6. Spec gap (`docs/specs/v0.4-spec.md`)

### 6.1 Promised by the spec, not done or contradicted

| ID | Sev | Spec line | Promise | Status | Evidence | What is missing |
| --- | --- | --- | --- | --- | --- | --- |
| G-1 | **high** | 11-12, 65-68, 71 | Segment states `focus` / `normal` / `suggest_skip`; never force 1.75x; focus at score ≥ 85 or pinned | Contradicted | `src/shared/watch-plan.ts:5`, `:98`, `:300-338`; `YC:748-771` | `CutAction` is `keep / fast / skip`; default fast rate 1.75x; thresholds 68 and 30; "skip" auto-seeks. Tests assert the old model (`tests/watch-plan.test.ts:27-81`) |
| G-2 | **high** | 13 | Every skip reversible with Alt+Z | Partial | `YC:491-495`, `:1901-1912`; `SP:1492-1495`; `YC:378-390`, `:574-579` | Not recorded in history: the suggestion toast's "Skip ⏭", Alt+S, the panel's "Jump past". The toasts' own Undo / Watch Anyway bypass the stack and leave a stale entry |
| G-3 | med | 16 | Verify transcript ownership before auto-cuts **and Library saves** | Partial | Only call in the worker is `BG:1168`; saves at `BG:1355`, `:1272`, bridge import and queue do not check | Gate every save path, or narrow the spec |
| G-4 | med | 56 | Ownership check uses fingerprint + duration + lexical overlap | Partial at runtime | `YC:180` and `BG:1168` call without `seenFingerprints`, so the fingerprint branch (`src/shared/transcript.ts:255`) runs only in tests | Pass the fingerprint map |
| G-5 | med | 57 | Protected spans locked in planner and playback loop; pinnable from chapter cards | Partial | Only the cut loop checks `seg.protected` (`YC:750`); Don't Care and SponsorBlock loops ignore it (`YC:661-737`). The set lives in panel memory (`SP:170`). Pin exists only on plan cards (`SP:676-696`) | Persist the set; honour it in all skip loops; pin on chapter rows |
| G-6 | med | 70 | "Target: 8m / 12m / 18m" scaled to 25 / 40 / 60% of duration | Partial | Label is "In:", fixed 8 / 12 / 18 (`HTML:114-118`, `SP:3247-3256`) | Label and scaling |
| G-7 | med | 73-76 | `userBaseRate` tracked, restored after focus, updated on manual speed change | Not done | No `userBaseRate` in `src/`; rate is only polled (`YC:611`); Stop Cut forces 1.0x (`YC:1764-1766`) | The whole state machine; a `ratechange` listener |
| G-8 | med | 84-88 | Now tab: unified timeline with plan colours, AI ▾ collapse, chapter-card cycle pill / Jump past / Diff / Clip, persistent footer | Mostly not done | `HTML:93-101`, `:123`; `SP:1228-1238`, `:1335-1433` | Only the speed pill (`HTML:67-73`) and the goal box exist |
| G-9 | med | 90 | Transcript tab: verified %, Peaks filter, dimmed Skip? lines, Clip per cue | Not done | `HTML:296-307`; `SP:1564-1613` | All four |
| G-10 | med | 92-95 | Library: Sync ▾, unified Search + Ask, Organize ▾, clip highlights and artifacts on cards | Not done | `HTML:324-344`, `:347-369`, `:413-427`; clips stored as plain takeaways (`BG:1286`) | All four |
| G-11 | med | 97 | Settings rows with live status pills | Not done | `HTML:458-841` | Status summaries; the Frame Vision group |
| G-12 | med | 104-105 | Novelty pre-fetches via `POST /search` and cites exact kept timestamps | Not done | `BG:1228-1250` uses local matching only; `searchRag` is used only by Ask (`BG:1498`, `:1628`) | The RAG call and prompt change |
| G-13 | med | 107 | Clip triggers incremental RAG indexing | Partial | `BG:1272-1314` saves but never calls `maybeAutoIndexRag` | The index call (same root cause as R-7) |
| G-14 | low | 115-128, 139 | Frame capture, `POST /frame-artifact`, `frame_artifact` chunks, `KnowledgeEntry.artifacts[]`, `tests/frame-artifact.test.ts` | Not done | Worker routes `WK:819-837`; `src/shared/types.ts:109-130`; no canvas code in `src/` | All of Phase 5. Expected: the user said to explore, not build |
| G-15 | low | 136 | Test for "48:34 cues on a 6:44 video" | Missing | `tests/transcript.test.ts:94-146` covers Yegge/Dex only; the panel guard in `MW:496-505` has no unit test | The duration-guard test |

Done as specified: capture-time stale-DOM guard (`MW:419`, `:496-505`), `verifyTranscriptBelongsToVideo` (`src/shared/transcript.ts:244-308`), skip history capped at 25 with `UNDO_LAST_SKIP` (`YC:73`, `:148-173`, `:1773-1776`), stacked diffs and the wide diff tab (`SP:848-874`, `:496-556`), local novelty check (`BG:1228-1270`), D1 schema and embedding model (`cloudflare-rag/schema.sql:12-52`, `WK:65`), the `check` script chain (`package.json:12`).

### 6.2 In the code, not in the spec

Recent features (4–6 Dec) that neither the spec nor the README describes:

- Four Smart Pace modes and Crisp Voice (`src/shared/pace.ts:40-337`, `src/content/voice-enhancer.ts:126`, `YC:198-300`). The spec never says how they interact with Focus 1.0x.
- Most Replayed heatmap extraction (`src/shared/heatmap.ts:29`, `MW:312-335`, `SP:1249-1270`).
- Deep Skip Scan and the Auto-Fluff toggle (`BG:1316-1353`, `SP:3188-3244`), which is an auto-skip path.
- The two-step "Apply Cut / Stop Cut" flow (`SP:586-603`).

Older features the spec does not restate (assumed pre-v0.4 legacy): the Don't Care / Care interest engine with default-on auto-skip (`src/shared/interests.ts:120-288`, `src/shared/types.ts:257`), chapter source modes (`HTML:246-251`), the subscription bridge and manual paste (`BG:1421-1614`), the headless queue with "+ CM" buttons and context menu (`BG:1930-2050`, `:2554-2592`, `YC:2036`), categories / auto-categorise / auto-tag / trash (`BG:864-1146`), activity logs (`BG:1147-1156`), GitHub sync (`BG:1713-1825`), cloud sync routes (`WK:822-827`), OpenRouter OAuth and caps (`BG:1677-1712`), settings export (`src/shared/settings-export.ts`), the release workflow.

### 6.3 Inconsistencies and things the spec leaves open

1. **Principle 1 versus defaults.** "Never silently auto-skip" (`v0.4-spec.md:11`), but SponsorBlock `selfpromo`, `interaction` and `intro` default to `skip` (`src/shared/types.ts:208-211`), Don't Care chapters auto-skip by default (`:257`), and Auto-Fluff exists. The spec must say which of these are exempt.
2. **Target time cannot be enforced** if suggestions never auto-skip (`:68` vs `:70-71`). Define what "estimated watch time" means under suggestion-only.
3. **Line 57** says chapter-card pinning is shipped and also says it will be enhanced in Phase 3.
4. **Line 124** routes the localhost PaddleOCR sidecar through the Worker. A Worker cannot reach the user's localhost; the diagram at `:45` is the correct one. **Line 123** needs provider keys on the Worker, but keys live only in the extension (`src/shared/types.ts:149-151`).
5. **Phase 5 data model.** `/index` deletes every chunk of a video before reinserting (`WK:277-278`), so a separately indexed `frame_artifact` chunk would be wiped on the next re-index unless the chunker regenerates it from `entry.artifacts`.
6. **Worker name.** The spec says `chaptermind-rag-best` (`:21`, `:34`); `cloudflare-rag/wrangler.jsonc:3` says `chaptermind-rag`.
7. **"Approved AFTER design"** (`:81`): the Antigravity transcript contains no explicit approval of the mock.
8. **README drift.** `README.md:11`, `:251` say 61 tests in 13 files (actual: 85 in 17); the shortcut table (`:200-205`) omits Alt+Z; `:258` claims `credentials: 'omit'` everywhere; the layout section omits `watch-plan.ts`, `novelty.ts`, `heatmap.ts`, `pace.ts`, `voice-enhancer.ts`. `docs/architecture.svg` predates Cloudflare and OpenRouter and names a file that is now `main-world.ts`.
9. **Unspecified:** precedence between Focus 1.0x and the four pace modes; where `userBaseRate` lives; behaviour when `/search` fails during a novelty check; whether a "low confidence" verification blocks (the worker rejects only `mismatch`, `BG:1169`; the panel and content script block any failure, `SP:3260`, `YC:743`).
10. **The two open questions** (`:153-154`) are still unanswered. The code has no Focus concept, so a configurable focus speed is one setting; nothing from Milestone A exists, so the proposed order is not constrained by the code.
11. `docs/specs/` is untracked in git (`git status` shows `?? docs/specs/`).
