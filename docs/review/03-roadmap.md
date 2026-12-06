# ChapterMind roadmap, Antigravity carry-over, and feature ideas

Finding IDs (S-1, R-3, U-4, G-1, …) refer to [01-review-report.md](01-review-report.md). Architecture change numbers refer to [02-architecture.md](02-architecture.md) §2.2.

Effort is for one developer who knows the codebase: **S** = up to half a day, **M** = one to three days, **L** = one to two weeks.

## 1. Prioritised roadmap

### Step 0 — do today, outside the code

| Item | Effort | Why | Ref |
| --- | --- | --- | --- |
| Rotate the RAG bearer key and the Cloudflare Access service token; delete `.local-cf-rag-import.json` after re-importing | S | Both secrets are in plaintext in the repo folder and in the Antigravity logs | S-1 |
| Review the Cloudflare Access application that covers all Workers (preflight bypass, `SameSite=None`, service-auth policy) | S | The earlier agent loosened it for every Worker on the subdomain | S-15 |
| Answer the two open spec questions and the "which auto-skips are exempt" question | S | Milestone A cannot start without them | report §6.3 items 1, 2, 10 |
| Commit `docs/specs/` and `docs/review/` | S | Both are untracked | report §6.3 item 11 |

### Tier 1 — quick wins (each S, about one week in total)

| # | Item | Effort | Ref |
| --- | --- | --- | --- |
| 1 | Call RAG delete on `KB_DELETE`; call re-index on restore, auto-categorise, auto-tag, global tag delete, clip, bridge import and cloud pull | S | R-1, R-7, G-13 |
| 2 | Confirm permanent delete, Empty Trash, log clear and key disconnect; add Undo to the trash banner | S | U-3 |
| 3 | Accessibility baseline: tab roles and arrow keys, `aria-label` on glyph buttons, global `:focus-visible`, raise `--subtle`, fix primary hover contrast | S | U-4, U-6, U-17, U-18 |
| 4 | Key-aware Analyze button ("Set up AI →") and corrected strings | S | U-2, U-22 |
| 5 | Record every skip path in `skipHistory` (suggestion toast, Alt+S, Jump past); make toast Undo pop the stack; handle Alt+Z in the panel | S | G-2, U-21 |
| 6 | Worker search stopgap: select only `id, vec_int8` + filter columns, fetch text for the top K, run embed / load / FTS with `Promise.all` | S | R-3, R-16 |
| 7 | Worker retrieval fixes: pin the model and check dims, bge query prefix, similarity floor, filters in BM25, FTS sanitiser, `topK` guard | S | R-5, R-11–R-14, R-21 |
| 8 | Worker hardening: origin allow-list, payload caps, generic 500s | S | S-4, S-5, S-14 |
| 9 | Transcript tab: loading state, "show remaining N" | S | U-11, U-12 |
| 10 | Pass `seenFingerprints` to the ownership check; add the 48:34-on-6:44 test | S | G-4, G-15 |
| 11 | Per-origin sender policy; trim `GET_BRIDGE_TASK`; tab-id check on headless capture; `!sender.tab` on panel broadcasts | S | S-9, S-10, S-11 |
| 12 | Drop `tabs`; make `*.workers.dev` and localhost optional host permissions | S | S-8 |
| 13 | README and diagram refresh (test counts, Alt+Z, credentials claim, redraw the two RAG SVGs) | S | R-24, report §6.3 item 8 |
| 14 | Dead-code removal, fetch timeouts, typecheck in the build, release-workflow permission scope | S | Q-4, Q-5, Q-7, Q-8 |

### Tier 2 — medium (each M, about three to four weeks in total)

| # | Item | Effort | Ref |
| --- | --- | --- | --- |
| 15 | Nonce on the MAIN ↔ isolated channel; schema-validate transcripts and imported Library entries; fence passages in prompts | M | S-2, S-6, S-13 |
| 16 | Settings import: exclude or confirm endpoint keys; clear secrets on origin change; separate storage key for secrets; guarded secrets export | M | S-3, S-7 |
| 17 | One `saveEntry()` / `removeEntry()` with a persisted outbox | M | architecture change 2; R-1, R-7 |
| 18 | One `analyzeAndSave()` for API and queue paths | M | A-2 |
| 19 | First-run setup card; inline long-job row with elapsed time and Cancel; `friendlyError()` with action banners | M | U-1, U-8, U-9, U-10, U-13 |
| 20 | **v0.4 Phase 2:** `focus / normal / suggest_skip` in `watch-plan.ts`, the `userBaseRate` playback state machine with a `ratechange` listener, updated tests | M | G-1, G-7 |
| 21 | Persist protected spans and honour them in every skip loop; pin from chapter rows; duration-scaled "Watch in" presets | M | G-5, G-6 |
| 22 | Slim the in-page strip; one stacked toast container; follow YouTube's theme; stop restyling YouTube's menu nodes | M | U-7, U-25 |
| 23 | Persisted job runner on `chrome.alarms` for bulk AI jobs, index-all and the queue; heartbeat-based recovery; cancel | M | A-3, A-5, A-6 |
| 24 | Worker test suite and D1 migrations | M | R-6, R-19 |
| 25 | Novelty via `POST /search` with exact kept timestamps and local fallback (v0.4 Phase 4) | M | G-12 |
| 26 | Port for playback ticks instead of full-state broadcasts | M | A-4 |
| 27 | E2E on a route-mocked fixture in CI | M | Q-6 |

### Tier 3 — large (each L)

| # | Item | Effort | Ref |
| --- | --- | --- | --- |
| 28 | **v0.4 Phase 3 UI overhaul** as shown in [ui-before-after.html](ui-before-after.html), built on a small component system (Button, Chip, IconButton, status tokens, SVG icons), one glossary, strings in `_locales` | L | G-8–G-11, U-14–U-16, U-23, U-24, U-29 |
| 29 | Split the three god files: service-worker router + handlers with a typed response map; side panel by tab with a store; content script into playback / hud / capture. Do it together with #28 | L | A-1, A-7; architecture changes 1, 8, 9 |
| 30 | Worker v2: chunking and hashing in the Worker from one shared module, per-chunk hash with vector reuse, Vectorize for dense search, external-content FTS, atomic re-index, diff-based sync, query cache. GitHub becomes backup-only with one writer; the Action stops ingesting | L | R-2–R-4, R-8–R-10, R-15, R-17, R-18, R-20, R-23; architecture changes 3, 4, 12 |
| 31 | Frame → Artifact (v0.4 Phase 5), after #30 so artifacts survive re-index | L | G-14, report §6.3 item 5 |

### Suggested order

Step 0 → Tier 1 items 1–8 → Tier 2 items 15–20 → #28 with #29 → #30 → #25 → #31. Items 20 and 21 are the behavioural core of v0.4 and should land before the UI overhaul so the new UI is built on the final plan model.

## 2. Ideas from the Antigravity conversation

Source: conversation `53f4bb91-9136-430e-9e62-1fe1841997e4`, read from `~/.gemini/antigravity/brain/53f4bb91-…/.system_generated/logs/transcript.jsonl` (1,261 steps, 4–6 December 2026). The `.db` mirrors the same steps; the annotations file holds only the title and three linked side conversations, which were not mined. Step numbers below refer to that transcript. "Spec L" refers to `docs/specs/v0.4-spec.md`, which differs from the brain copy only in two link lines; the mock file is byte-identical to the brain copy.

Not recoverable: any comments left on the artifacts, the content of a cancelled browser sub-agent, and seven of the nine uploaded screenshots.

### 2.1 Keep

| # | Idea or decision | Source | Status in repo | Why keep | Roadmap |
| --- | --- | --- | --- | --- | --- |
| K1 | Viewer in control: suggestions, never forced speed-ups or silent skips. User's own words at step 957: "not auto skip it is maybe skip suggestion" | steps 957, 968, 1189; Spec L10-13 | Contradicted (`src/shared/watch-plan.ts:5`, `:98`) | It is the product's stated identity and the code still does the opposite | #20 |
| K2 | Focus 1.0x on important parts, base speed elsewhere, optional "Skip?" | step 1189; Spec L62-76 | Not done | Same as K1; replaces the rejected 1.75x model | #20 |
| K3 | The model ranks relevance only; deterministic code enforces the budget | step 1073; Spec L71 | Done for ranking (`src/shared/watch-plan.ts:187-239`); thresholds differ | Keeps plans explainable and testable | #20 |
| K4 | Trust the transcript before any cut: capture-time guard plus ownership check | steps 1073, 1212; Spec L14-16 | Mostly done (`src/content/main-world.ts:496-505`, `src/shared/transcript.ts:244-308`) | It caught a real stale-DOM bug. Close the remaining gaps | #10, G-3 |
| K5 | Every skip reversible with Alt+Z | Spec L13 | Partial | Trust feature; four paths bypass it | #5 |
| K6 | "Target:" label with presets scaled to 25 / 40 / 60% of duration (the user did not understand the bare numbers) | steps 1192, 1212; Spec L70 | Partial (`src/sidepanel/sidepanel.html:114-118`) | Direct user feedback | #21 |
| K7 | Calm 380 px layout: secondary controls behind one-click menus; stacked diffs in the panel, wide diff as a pop-out | steps 1104, 1108-1111; Spec L17-19 | Diffs done; menus not | Matches the control counts measured in U-14 and U-15 | #28 |
| K8 | Mock before code; never edit the real app while the mock or spec is being iterated | steps 1088, 1158, 1179-1184 | Process rule | The user enforced it twice. This review follows it | — |
| K9 | Novelty check through RAG `/search` with exact kept timestamps | step 1221; Spec L101-107 | Not done (`src/background/index.ts:1228-1250`) | Local token matching misses paraphrases; the endpoint already exists | #25 |
| K10 | Never store raw frames in D1; stay on the free tier | step 1221; Spec L20-22 | Trivially true | Sound constraint. Add: the daily read budget, not storage, is the limit search will hit first (R-3) | #6, #30 |
| K11 | Elapsed-time indicator for slow AI calls with automatic failover | step 599 (offered, never answered) | Not done | Matches U-8; extend it to every long job with Cancel | #19 |
| K12 | Analyse on demand without saving to the Library. User at step 666: "I don't want to need to store, we can do it on demand per video" | steps 666-667 (never clarified) | Only Deep Scan is ephemeral (`src/background/index.ts:1316-1353`; button title at `src/sidepanel/sidepanel.html:280` says "does not save to Library") | A real user request left open. See feature idea F4 | F4 |
| K13 | Move the GitHub token server-side so the PAT can leave the browser | steps 448, 450 | Optional path exists (`cloudflare-rag/src/index.ts:529-626`) | Fits "one backup writer" and removes a plaintext secret from the extension | #30 |
| K14 | Security hardening already shipped: sender checks, redaction, strict CSP, header-based Gemini key, PKCE OAuth, per-provider key vault | steps 78, 181, 202 | Done (`src/background/index.ts:2614-2636`, `manifest.json:34-36`) | Verified in this review; keep and extend (S-9 – S-11) | #11 |
| K15 | Strict JSON with model failover and the `analysis` vs `any` validation split | steps 583, 595, 956, 1072 | Done, but the queue path uses the loose schema (`src/background/index.ts:2486-2490`) | Good design; apply it consistently | #18 |
| K16 | Frame → Artifact with browser canvas capture and a Worker vision endpoint | steps 1224-1227; Spec L111-128 | Not done | Worth keeping as a later phase; the user said "explore, don't make for now" | #31 |

### 2.2 Drop or change

| # | Idea or decision | Source | Why drop or change |
| --- | --- | --- | --- |
| D1 | `Keep / Fast 1.75x / Skip` plan with auto-seek | shipped in `55325f0`; rejected at step 1189 | The user rejected it. It is still the live code and the tests still assert it. Remove it as part of #20 |
| D2 | The GitHub Action as a second ingestion path into the index | step 384 (`cloudflare-rag/kb-repo-sync.yml`) | It has a different chunker and hash, re-embeds everything the extension embeds, and resurrects trashed videos (R-2, R-4). Keep GitHub as backup only |
| D3 | Chunking in the extension | step 384 | Two chunkers already drifted. Move chunking to the Worker (architecture change 3). The 60–90 s window design itself is fine |
| D4 | int8 vectors in D1 with brute-force cosine as the long-term store | step 384 | Good for a first version; does not scale past a few hundred videos (R-3). Move dense search to Vectorize and keep FTS5 in D1 |
| D5 | `credentials: 'include'` plus Access cookies and a loosened Access application | steps 504-524 | The service-token headers already authenticate. Cookies add cross-site exposure (S-4) and required weakening Access for every Worker (S-15). Use the service token only |
| D6 | Wildcard `https://*.workers.dev/*` host permission | manifest since `b21bfd5` | Request the user's exact Worker origin at setup time (S-8) |
| D7 | Local PaddleOCR sidecar routed through the Worker, and Gemini / OpenRouter vision on the Worker | step 1225; Spec L123-124 | A Worker cannot reach localhost, and provider keys live only in the extension. If the sidecar is ever built, the extension must call it. Drop from Phase 5's first version |
| D8 | yt-dlp and offline ffmpeg + OCR batch tool | step 1225 | Already rejected in the conversation (PoToken friction); out of scope for a browser extension |
| D9 | Persisting the Most Replayed heatmap to D1 | step 1223 | It is cheap to re-read from the page and changes over time. Storing it adds sync surface for no user-visible gain |
| D10 | Duplicating the four pace modes and Crisp Voice in the in-page strip | steps 757-887 | Fifteen buttons under the player (U-7) contradicts the "calm" principle. One speed menu in the strip; full controls in the panel |
| D11 | Auto-Fluff as an auto-skip toggle in a drawer header | step 968 | It reintroduces silent skipping next to a principle that forbids it. Keep the scan; make its results suggestions unless the user opts in from Settings |
| D12 | The existing `v0.4-ui-mocks.html` as the design reference | step 1143 onward | It only renders inside Antigravity (U-30), its OLD panel is not the current UI, and its NEW panel silently removes TL;DR, Don't Care, queue, paste and most Settings (report §5). Use `ui-before-after.html` |
| D13 | Workload Identity Federation for OpenRouter; a custom WASM time-stretcher; a two-column diff inside the 380 px panel; the "four lenses" Now layout | steps 180, 669, 1108, 1093-1104 | Each was already rejected in the conversation. Listed so they are not re-proposed |
| D14 | "Open CR-001 as a GitHub Issue" | step 322 (pasted from a side conversation) | Superseded: the RAG Worker it described was built. Close it rather than file it |

### 2.3 Open items that are housekeeping, not design

- Spec questions at L153-154 (focus speed fixed or configurable; rollout order) — still unanswered. Recommendation: fixed 1.0x for the first release with one hidden setting; order A → B → C as written, with Tier 1 and items 15–20 first.
- Commit `docs/specs/` (asked at step 1261, no answer).
- Delete the stale clone at `~/.gemini/antigravity/scratch/chaptermind` (step 1261); it is still there, at commit `dd33c49`.
- Whether `kb-repo-sync.yml` was ever installed in the KB repo, and whether `GITHUB_TOKEN` was set on the Worker (steps 384, 448) — cannot be checked from the repo.
- OpenRouter account guardrails ($0 limit, allowed models) suggested at steps 585-589 — a dashboard setting, never confirmed.

## 3. New feature ideas

| # | Proposal | Why it matters to users | Builds on | Effort |
| --- | --- | --- | --- | --- |
| F1 | **"Ask this video"** — a question box on the Now tab that answers from the current transcript with clickable timestamps, before or without saving | Getting one answer from a long video is the fastest path to value and needs no setup beyond an AI key | The cite-pill renderer (`src/sidepanel/main.ts:1708-1747`), prompt builder (`src/shared/rag-client.ts:310-333`), `seekVideo` | M |
| F2 | **Topic watchlist** — when a newly opened or queued video covers a topic you starred, or contradicts something in your Library, badge it on the thumbnail and in the open-tabs bar | Tells you which of ten open tabs is worth your time before you press play | Care topics (`src/shared/interests.ts:120-288`), novelty check (`src/shared/novelty.ts`), "+ CM" badges (`src/content/youtube-content.ts:2047-2120`) | M |
| F3 | **Weekly digest** — one page summarising what you saved this week, grouped by category, with the top new claims and contradictions, exportable to Markdown or pushed to the KB repo | Turns a pile of saved videos into something you re-read; gives the Library a reason to be opened | Markdown export (`src/sidepanel/sidepanel.html:337`), categories, GitHub sync | M |
| F4 | **Try-without-saving mode** — Analyze shows chapters and the plan for this session only; "Keep in Library" is a separate, explicit step | The user asked for this (Antigravity step 666); it also keeps the Library free of videos watched once | The ephemeral Deep Scan path (`src/background/index.ts:1316-1353`) | S–M |
| F5 | **Clip collections with share links** — group ☆ clips into a named list and export it as a Markdown file of timestamped YouTube links with your notes | Makes the Library useful to other people (team notes, study lists) without any account system | Clip saving (`src/background/index.ts:1272-1314`), `youtube-url.ts` | M |

Recommended first: F4 (smallest, user-requested), then F1.
