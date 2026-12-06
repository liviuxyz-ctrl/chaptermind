# ChapterMind architecture: current and proposed

Reviewed at commit `b21496f` (manifest version 0.3.0). The diagrams are Mermaid; they render on GitHub and in most Markdown previewers.

## 1. Current architecture

### 1.1 Diagram

```mermaid
flowchart LR
  subgraph YT["youtube.com tab"]
    MW["MAIN-world script<br/>content/main-world.ts (729 lines)<br/>reads player internals, fetches captions"]
    YC["Isolated content script<br/>content/youtube-content.ts (2180 lines)<br/>skip engine, HUD, pace, shortcuts<br/>+ voice-enhancer.ts bundled in"]
    MW <-->|"window.postMessage('*')<br/>string tag only, no nonce"| YC
  end

  subgraph AIWEB["chatgpt.com / claude.ai / gemini.google.com tab"]
    BR["content/ai-bridge.ts (318 lines)<br/>pastes prompt, scrapes reply"]
  end

  SP["Side panel<br/>sidepanel/main.ts (4837 lines)<br/>UI only: no fetch, no storage"]

  subgraph SW["MV3 service worker — background/index.ts (2636 lines)"]
    HUB["onMessage hub<br/>one 1,240-line switch"]
    AI["runAi + OpenRouter budget/failover"]
    Q["Headless queue<br/>(state in memory + storage.local)"]
    SYNC["GitHub sync · Cloud sync · RAG client"]
  end

  LS[("chrome.storage.local<br/>settings incl. plaintext keys,<br/>logs, queue, usage, sync hashes")]
  SS[("chrome.storage.session<br/>bridge task")]
  IDB[("IndexedDB chaptermind_kb<br/>entries incl. full transcripts")]

  YC -->|"12 allow-listed message types"| HUB
  YC -.->|"VIDEO_STATE_CHANGED every ~900 ms<br/>full state incl. transcript"| SP
  BR -->|"GET_BRIDGE_TASK / IMPORT_BRIDGE_RESPONSE"| HUB
  SP <-->|"~60 RuntimeMessage types"| HUB
  SP -->|"tabs.sendMessage: seek, plan, undo, rate"| YC
  HUB --- AI & Q & SYNC
  SW --- LS & SS & IDB

  AI -->|"Bearer key"| LLM["OpenRouter · Gemini · OpenAI<br/>Anthropic · DeepSeek · custom URL"]
  HUB -->|"hash prefix"| SB["sponsor.ajay.app"]
  SYNC -->|"PAT"| GH["api.github.com<br/>(user's KB repo)"]
  SYNC -->|"Bearer + CF-Access headers<br/>credentials: include"| CF

  subgraph CFW["Cloudflare"]
    CF["Worker cloudflare-rag/src/index.ts (847 lines)<br/>/health /index /search /video/:id<br/>/sync/push /sync/pull"]
    D1[("D1: kb_entries, kb_profile,<br/>video_meta, chunks (int8 blobs),<br/>chunks_fts (FTS5)")]
    WAI["Workers AI<br/>bge-base-en-v1.5"]
    CF <--> D1
    CF --> WAI
  end

  CF -.->|"optional server-side backup"| GH
  GH -.->|"kb-repo-sync.yml Action<br/>second chunker, POST /index"| CF
```

### 1.2 How the parts fit (facts, with references)

| Part | What it does | Evidence |
| --- | --- | --- |
| Manifest | MV3; permissions `storage, sidePanel, tabs, identity, clipboardWrite, contextMenus`; 14 host permissions including `https://*.workers.dev/*` and localhost; strict extension-page CSP; three content-script entries | `manifest.json:7-36`, `:58-79` |
| Service worker | Owns all storage and every third-party network call. One listener feeds one central switch. Senders are checked by extension id; content scripts are limited to an allow-list of 12 message types | `src/background/index.ts:108-121`, `:797-2030`, `:2614-2636` |
| MAIN-world script | Reads `movie_player` / `ytInitialData`, fetches captions with page cookies, falls back to scraping the transcript panel with a stale-DOM guard | `src/content/main-world.ts:94-351`, `:419-520`, `:496-505` |
| Isolated content script | Skip engine, Shadow-DOM strip under the player, pace modes, shortcuts, "+ CM" thumbnail buttons, headless capture mode | `src/content/youtube-content.ts:661-771`, `:902`, `:1877-1922`, `:2036` |
| MAIN ↔ isolated channel | `window.postMessage(..., '*')` identified only by a `source` string and `event.source === window` | `src/content/main-world.ts:672-704`, `src/content/youtube-content.ts:1596-1608`, `:1668-1675` |
| AI bridge | On the three AI sites, pastes the prepared prompt and scrapes the reply back | `src/content/ai-bridge.ts:50-132` |
| Side panel | Pure UI. Talks to the service worker with `runtime.sendMessage` and to the tab with `tabs.sendMessage` | `src/sidepanel/main.ts:190-216` |
| Message contract | One discriminated union, `RuntimeMessage`. Requests are typed; responses are `Promise<unknown>` and cast by each caller | `src/shared/types.ts:344-486`, `src/background/index.ts:792-796` |
| Storage | `chrome.storage.local` holds one settings object with every secret in plaintext, plus logs, queue, usage and sync hashes. `storage.session` holds the bridge task. IndexedDB `chaptermind_kb` holds Library entries with full transcripts | `src/background/index.ts:97-98`, `:282`; `src/shared/types.ts:149-185`; `src/shared/kb-storage.ts:4-15` |
| Extension → Worker | Only `src/shared/rag-client.ts`, called only from the service worker. Bearer key plus optional CF Access service-token headers; `credentials: 'include'` | `src/shared/rag-client.ts:69-84`, `:98-106` |
| Worker | Six routes behind one shared Bearer secret. Embeds with Workers AI, stores int8 vectors as D1 blobs, hybrid search (dense + FTS5 BM25, RRF) computed in JS | `cloudflare-rag/src/index.ts:809-837`, `:351-476` |
| Who chunks | The extension (`chunker.ts`), and separately a GitHub Action with its own, different chunker | `src/shared/chunker.ts:132-250`, `cloudflare-rag/kb-repo-sync.yml:73-148` |
| Who calls the LLM for "Ask" | The extension. The Worker only retrieves passages | `src/background/index.ts:1626-1666`, `src/shared/rag-client.ts:310-333` |

### 1.3 What is structurally wrong today

1. **Three god files.** `background/index.ts` (2636 lines), `sidepanel/main.ts` (4837) and `youtube-content.ts` (2180) hold 46% of all source lines. The analysis pipeline already exists twice with different behaviour (`src/background/index.ts:1355-1419` vs `:2459-2525`).
2. **Three copies of the Library with no single write path.** IndexedDB, D1 (`kb_entries` + `chunks`) and GitHub are each updated by separate call sites. `KB_DELETE` never removes vectors (`src/background/index.ts:858-862`); restore, auto-categorise, auto-tag and global tag delete never re-index (`:1128-1136`, `:983`, `:1077`, `:1099`).
3. **Two chunkers, two hash schemes.** The extension and the GitHub Action produce different chunks and different hashes, so they overwrite and re-embed each other's work (`src/shared/chunker.ts:26-54` vs `cloudflare-rag/kb-repo-sync.yml:156`).
4. **Search does not scale.** Every query selects every chunk row, blobs and text included, and scores in JS (`cloudflare-rag/src/index.ts:379-383`).
5. **The page channel is forgeable.** Any script on youtube.com can post a fake transcript that ends up in prompts and the Library (`src/content/youtube-content.ts:1668-1727`).
6. **Long jobs run inside one message event.** Bulk auto-categorise, auto-tag and "index all" loop AI calls inside a single `onMessage` (`src/background/index.ts:916-1087`, `:1837-1858`); MV3 can kill the worker mid-run.
7. **The service worker is kept awake by playback.** The content script broadcasts full state, transcript included, roughly every 900 ms (`src/content/youtube-content.ts:776-780`, `:1531-1537`).
8. **The plan model contradicts the product principle.** Code uses `keep | fast | skip` with a 1.75x default (`src/shared/watch-plan.ts:5`, `:98`); the spec requires `focus | normal | suggest_skip` (`docs/specs/v0.4-spec.md:65-68`).

## 2. Proposed architecture

### 2.1 Diagram

```mermaid
flowchart LR
  subgraph YT["youtube.com tab"]
    MW2["MAIN-world reader<br/>player data + captions only"]
    subgraph YC2["Isolated content script (split)"]
      PB["playback/ — focus·normal·suggest state machine,<br/>userBaseRate, skip history"]
      HUD["hud/ — strip, toasts, timeline overlay"]
      CAP["capture/ — transcript, heatmap, frame snap"]
    end
    MW2 <-->|"postMessage with per-load nonce<br/>+ payload validation"| CAP
  end

  BR2["ai-bridge.ts<br/>receives prompt only"]

  subgraph SP2["Side panel (split by tab)"]
    V["views/now · transcript · library · settings"]
    ST["state store + typed client"]
  end

  subgraph SW2["Service worker (router + handler modules)"]
    R["router.ts — typed request/response map,<br/>per-origin sender policy"]
    H1["handlers/ai.ts — one analyzeAndSave()"]
    H2["handlers/library.ts — one saveEntry()"]
    H3["jobs/ — persisted job runner<br/>(queue, bulk tag/cat, index-all) on chrome.alarms"]
    OUT["outbox — pending index/delete/push ops,<br/>retried until acknowledged"]
  end

  IDB2[("IndexedDB<br/>entries + outbox + job state")]
  LS2[("storage.local<br/>settings (secrets in a separate key)")]

  PB & HUD & CAP --> R
  YC2 ==>|"long-lived Port: time ticks only;<br/>full state on change"| ST
  BR2 --> R
  ST <-->|"typed messages"| R
  R --- H1 & H2 & H3
  H2 --> OUT
  SW2 --- IDB2 & LS2

  H1 --> LLM2["LLM providers"]
  R --> SB2["SponsorBlock"]
  OUT -->|"POST /entries (raw entry)<br/>DELETE /entries/:id"| CF2
  H1 -->|"POST /search"| CF2

  subgraph CFW2["Cloudflare"]
    CF2["Worker (Hono routes + tests)<br/>auth, rate limit, origin allow-list"]
    CH["shared chunker package<br/>(same code the extension tests)"]
    VEC[("Vectorize index<br/>768-d, metadata: video, category, tags")]
    D12[("D1: entries, chunks (text + hash),<br/>FTS5 external-content, migrations")]
    WAI2["Workers AI: embeddings<br/>(+ vision for frame artifacts)"]
    KV[("KV / Cache API<br/>query-embedding cache")]
    CF2 --> CH --> WAI2
    CF2 <--> VEC & D12 & KV
  end

  CF2 -.->|"single backup writer"| GH2["GitHub KB repo<br/>(backup + Obsidian notes, not an ingest source)"]
```

### 2.2 What changes and why

| # | Change | Why | Replaces |
| --- | --- | --- | --- |
| 1 | **Router + handler modules in the service worker**, with a `ResponseMap` keyed by message type and a per-origin sender policy | The 1,240-line switch is the reason the analyze pipeline forked. Typed responses remove the casts in three hand-rolled wrappers. Per-origin policy stops the AI-site bridge from calling queue/settings messages and trims `GET_BRIDGE_TASK` to the prompt | `src/background/index.ts:797-2030`; wrappers at `src/content/ai-bridge.ts:19`, `src/content/youtube-content.ts:95`, `src/sidepanel/main.ts:190`; `src/background/index.ts:1554-1560` |
| 2 | **One `saveEntry()` / `removeEntry()` plus an outbox** | Every Library write goes through one function that updates IndexedDB and appends an index/delete/push operation to a persisted outbox. The outbox retries until the Worker acknowledges. This removes orphan vectors and stale metadata by construction | Scattered `putEntry` + `maybeAutoIndexRag` / `maybeDeleteFromRag` calls (`src/background/index.ts:735-742`, `:858-862`, `:875`, `:892`, `:1124`) |
| 3 | **Chunking moves to the Worker**, from one shared module | The extension sends the raw entry; the Worker chunks, hashes per chunk, and re-embeds only changed chunks. One chunker, one hash, no client/Action drift, smaller client bundle. The GitHub Action stops ingesting | `src/shared/chunker.ts` as an ingest path; `cloudflare-rag/kb-repo-sync.yml:73-171`; whole-video delete-and-reinsert at `cloudflare-rag/src/index.ts:276-340` |
| 4 | **Vectorize for dense search; D1 keeps text and FTS** | Query cost stops growing with Library size. Metadata filters run in the index. D1 is read only for the winning chunk ids. FTS becomes an external-content table so deletes are by rowid | Full-table scan at `cloudflare-rag/src/index.ts:372-383`; `chunks_fts` delete by unindexed column (`cloudflare-rag/schema.sql:35-43`) |
| 5 | **Persisted job runner on `chrome.alarms`** | Bulk AI work, index-all and the headless queue become resumable jobs with progress events and cancel. No single event runs for minutes; stale-job recovery uses a heartbeat instead of a 90 s timer | `src/background/index.ts:916-1087`, `:1837-1858`, `:2271-2290` |
| 6 | **Port for playback ticks** | The content script opens a port to the side panel and sends `{t, rate, chapterId}`; full state goes only when it changes. The service worker is no longer woken every 900 ms | `src/content/youtube-content.ts:776-780`, `:1531-1537`; drop at `src/background/index.ts:2619` |
| 7 | **Nonce on the page channel + untrusted-input fencing** | The isolated script creates a random nonce at `document_start` and both sides require it; transcripts are schema-checked and fenced as data in prompts | `src/content/main-world.ts:672-704`, `src/content/youtube-content.ts:1668-1727`, `src/shared/rag-client.ts:310-333` |
| 8 | **Content script split into playback / hud / capture** | The v0.4 focus state machine (`userBaseRate`, suggest-then-undo) needs a home that can be unit-tested without the DOM. Today no content code has tests | `src/content/youtube-content.ts` as one file; `docs/specs/v0.4-spec.md:72-76` |
| 9 | **Side panel split by tab with a small store** | 4,837 lines of imperative `document.getElementById` rendering re-render whole lists on each click (`src/sidepanel/main.ts:2217-2221`). Views per tab plus a store make the v0.4 overhaul tractable and testable | `src/sidepanel/main.ts` |
| 10 | **Worker hardening** | Origin allow-list instead of reflecting any origin with credentials; rate-limit binding; pinned embedding model with dimension check; payload caps; generic 500s; migrations; a test suite | `cloudflare-rag/src/index.ts:68-76`, `:232`, `:360`, `:839-844`; no tests under `cloudflare-rag/` |
| 11 | **Narrower manifest** | Drop `tabs`; move `*.workers.dev` and localhost to `optional_host_permissions` and request the user's exact Worker origin, as custom AI URLs already do | `manifest.json:10`, `:24-26`; pattern at `src/sidepanel/main.ts:3059-3069` |
| 12 | **GitHub becomes backup-only, written by one side** | Today the extension (PAT), the Worker (server-side token) and the Action all touch the repo, and trashed videos come back through the Action. One writer, and the repo is never an ingest source | `src/shared/github-sync.ts:244-388`, `cloudflare-rag/src/index.ts:529-626`, `cloudflare-rag/kb-repo-sync.yml:55-62` |

### 2.3 What stays the same

- The side panel has no network or storage access; the service worker remains the only place secrets are read (`src/sidepanel/main.ts:190-216`).
- The sender allow-list and secret redaction before settings reach content scripts (`src/background/index.ts:108-121`, `:286-291`).
- The LLM is called from the extension with the user's own key. The Worker stays a retrieval service, so no provider keys move server-side.
- One Worker deployment per user. Multi-tenancy is not proposed.
- Local keyword search as the offline fallback (`src/shared/kb-storage.ts:168-298`).

### 2.4 Suggested migration order

1. Changes 2 and 7 first: they fix data-integrity and trust bugs without moving files.
2. Change 1 (router) and change 5 (jobs), since the v0.4 playback work lands on top of them.
3. Changes 8 and 9 together with the v0.4 Milestone A UI work.
4. Changes 3, 4, 10 as one Worker release, with a re-index. Change 12 at the same time.
5. Changes 6 and 11 whenever convenient; both are small.

Assumption: the deployed Worker is single-user and can be re-indexed from the extension's Library at any time, so the Vectorize move needs no data migration beyond "push all".
