<p align="center">
  <img src="docs/hero-banner.svg" width="900" alt="ChapterMind play icon above a video timeline with chapters and a sponsor segment">
</p>

<h1 align="center">ChapterMind</h1>

<p align="center"><strong>Your AI research assistant for YouTube.</strong></p>

<p align="center">
  <img src="docs/tech-stack.svg" width="380" alt="Chrome extension built with Manifest V3, TypeScript and optional Cloudflare D1">
</p>

<p align="center">
  <strong>Watch</strong> · Get AI chapters tailored to your interests and a plan for the time you have.<br>
  <strong>Compare</strong> · See which sections overlap with saved videos and jump to what looks new.<br>
  <strong>Studio</strong> · AI groups videos by topic and drafts cards with rules, risks and trade-offs.<br>
  <strong>Ask</strong> · Mark videos <em>Adopt</em> or <em>Disagree</em> to guide AI answers across your library.
</p>

<p align="center"><a href="#reference">Choose models by task</a> · Try Ollama for chapters and Gemini for answers.</p>

<p align="center">
  <a href="#quick-start">Install</a> ·
  <a href="https://github.com/liviuxyz-ctrl/chaptermind/releases">Get alpha</a> ·
  <a href="#how-it-works">Architecture</a> ·
  <a href="#privacy-and-permissions">Privacy</a>
</p>

<a name="install"></a>

## Quick start

1. Under **Assets** on [Releases](https://github.com/liviuxyz-ctrl/chaptermind/releases), download `chaptermind-v<version>-chrome.zip` from the newest prerelease. Skip GitHub’s **Source code** archives.
2. Extract the ZIP. Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked** and select the folder containing `manifest.json`.
3. Open a captioned YouTube video. Reload the tab if it was open during installation. Click the ChapterMind toolbar icon (**Open ChapterMind Side Panel**).
4. Select **Transcript**, type a word you just heard in **Search transcript** and click a matching line. Playback jumps to that moment. No account, API key or deployment needed.

<p align="center">
  <a href="docs/screenshot-transcript.png"><img src="docs/screenshot-transcript.png" width="510" alt="ChapterMind finds four transcript lines for backoff. The highlighted line at 2:35 explains how the delay doubles."></a><br>
  <em>Offline demo with synthetic captions</em>
</p>

No lines? Try **Show transcript** in YouTube’s description, then **Refresh active video** in the panel. Some videos lack captions, and YouTube layout changes can interrupt capture.

Use a current version of Chrome. The [manifest](manifest.json) requires Chrome 116 or newer. The [build](scripts/build.mjs) targets Chrome 120. Offline tests cover Chromium. Edge (`edge://extensions`) and Brave (`brave://extensions`) are untested by this suite.

## Setup

### Decide what skips

New installations suggest skips. In **Settings → Playback**, turn on **AI auto-skip** to skip eligible AI ranges. **SponsorBlock rules** control community ranges independently. Select **Suggest** to see a choice, **Mute** to silence a range, or **Auto-skip** to jump. **Off** also stops AI actions for that category. Topic-based chapter skips have their own switch in **Skip topics and interests**. Use **Undo** or **Alt+Z** to reverse a jump.

Earlier builds used the same preference for community filler and AI skips. If that preference was set to skip, both return to suggestions until you choose separately. Other category rules stay in place. A highlight is a point on the timeline, so it only has **Show** and **Off**.

If an unpacked update prompts you to reload, finish any running analysis, select **Reload extension**, reopen the panel and refresh open YouTube tabs. If the panel won’t open, restart your browser. You can keep your existing installation and saved Library.

| Goal | Required setup | What leaves the browser |
| --- | --- | --- |
| Find saved captions by meaning | A signed-in account Library with a synced OpenAI connection in API mode | After review, your question and selected uncached captions go directly to OpenAI |
| Search and skip | None | YouTube requests and a video ID hash prefix to SponsorBlock by default |
| Analyze or ask by API | **Settings → AI engine** and a provider key | Video details, captions or your question and selected context go to the provider |
| Run a local model | **Local / Custom** and a running server | Prompts go to that server or the default engine on fallback |
| Use a chat tab (off by default) | **Settings → AI engine → Advanced → Enable web tabs**, allow site access and sign in to a web app | The prompt you paste, including captions or Library context |
| Add semantic search | [Deploy a Worker](cloudflare-rag/README.md) and index the Library | Passages, metadata and questions go to your Worker. Workers AI embeds text |
| Back up videos | Optional GitHub App on a compatible account service, or manual repository and token | Library JSON and Markdown go to GitHub. Manual photo sync is separate |

**Check the default engine before choosing a local override.** If the node is missing, disabled or fails its health check, ChapterMind can send the prompt to your default provider without another confirmation. Provider quotas and charges may apply.

### Find a passage by meaning

In **Library → Account Library → Find by meaning**, enter a question and select original caption passages from synced videos in the active Space. Trash, excluded videos and unsynced edits stay out of the picker. You can review up to 31 passages from 12 videos in one request. Check the text and estimated maximum charge before choosing **Send one paid request**.

Choose OpenAI in API mode and sync that connection to your account. After approval, ChapterMind sends your question and the selected uncached captions to `text-embedding-3-small`. It leaves out saved notes, translations and titles. Matches are ranked by similarity. Open a timestamp to check the source.

Each question uses one request. The panel reuses vectors until you close it. Reopening it or searching on another device can incur new charges. Stopping a sent request may still cost money. The optional Worker index for Ask is configured separately.

### Ask about two saved talks

Try this example with two talks about retries. A Space is a collection of videos about a topic. The Worker is optional.

1. With an engine configured, choose **Now → Analyze** on each talk. Analyses save by default. In **Library**, assign both videos to the same Space.
2. Open **Studio**, select the Space in the sidebar, open **Ask Space** and check that **Only** shows its name. Ask “Which speaker recommended exponential backoff, and when did they say to stop retrying?”
3. Pick a video under **Cited Sources**, choose **Open Video** and search its transcript for `backoff`. Listen around each match. These cards list candidate videos. The model can misattribute a quote or timestamp.

<details>
<summary>See the example in Studio</summary>

[![Studio showing two sample talks, a saved note, two rules and the Open Video button](docs/screenshot-studio-dev.png)](docs/screenshot-studio-dev.png)

Offline example with synthetic Library entries. The highlighted talk corresponds to the transcript above.

</details>

<a name="architecture"></a>

## How it works

[![YouTube content scripts, the extension service worker, side panel, Studio, browser storage and external services.](docs/architecture.svg)](docs/architecture.svg)

**Playback and analysis.** YouTube content scripts [read captions](src/content/main-world/transcript.ts) and control playback. The extension service worker coordinates [analysis](src/background/services/analysis.ts), background jobs and saves. By default, analysis removes identified sponsor cues before prompting the model and stores the cleaned transcript and validated results in IndexedDB.

**Finding evidence.** Without a Worker, Ask ranks Library entries by keywords. For the optional index, the extension splits transcripts into overlapping, timestamped passages before upload. D1 full-text search favors terms like `Retry-After`. Cosine similarity can find paraphrases like “wait before trying again.” The Worker combines rank positions and returns at most three passages per video. That leaves room for other talks but can omit useful detail from one.

**When search fails.** Keyword search errors still allow semantic hits. If the Worker fails or returns no usable hits, Ask searches browser storage. Even without a keyword match, it can send a few eligible entries to the answer model. A high ranking doesn’t imply a reliable answer.

**Keeping saves responsive.** A persistent queue retries failed index updates using the latest saved entry. Your Library can be ahead of the index while retries are pending.

### Architecture deep dive

[Open the retrieval pipeline](docs/rag-pipeline.svg) · [Ranking formula and trade-offs](cloudflare-rag/README.md#how-search-works)

<details>
<summary>Trace a save and a question through D1 and Workers AI</summary>

[![Indexing, parallel query steps, reciprocal rank fusion, prompt construction and local fallback](docs/rag-pipeline.svg)](docs/rag-pipeline.svg)

Follow the blue boxes for the extension, orange for Cloudflare and purple for answer generation. In step 6 the Worker caps results per video. In step 8 the extension applies the selected Space and stance rules to API results. A narrowly scoped question can therefore run out of eligible passages even when the Worker found matches.

</details>

<details>
<summary>Inspect service boundaries, credentials and storage</summary>

[![Connections between browser storage, the extension service worker, Cloudflare, GitHub and model providers](docs/rag-architecture.svg)](docs/rag-architecture.svg)

[Open the connections diagram](docs/rag-architecture.svg) to trace which credentials accompany each request.

</details>

<details>
<summary>Compare playback decisions with transcript analysis</summary>

[![Playback checks and skip rules alongside transcript preparation, analysis and saving](docs/autoskip-pipeline.svg)](docs/autoskip-pipeline.svg)

[Open the playback diagram](docs/autoskip-pipeline.svg) or inspect the [player shortcuts](src/content/shortcuts.ts).

</details>

### Explore the code

| Question | TypeScript | Tests |
| --- | --- | --- |
| Which browser messages are allowed? | [Sender policy](src/shared/sender-policy.ts) | [Senders](tests/sender-policy.test.ts) |
| What happens when a node is asleep? | [Routing](src/shared/ai-routing.ts) · [Caller](src/background/services/ai.ts) | [Fallback](tests/deepseek-and-routing.test.ts) |
| What gets indexed after a save? | [Chunker](src/shared/chunker.ts) · [Sync](src/shared/kb-rag-sync.ts) | [Retries](tests/kb-rag-sync.test.ts) |
| How are matches combined? | [Search handler](cloudflare-rag/src/index.ts) · [Ranking](cloudflare-rag/src/lib.ts) | [Fusion](tests/worker-lib.test.ts) |
| What goes into an answer? | [Ask](src/background/handlers/rag.ts) · [Prompts](src/shared/rag-client.ts) | [Stances](tests/stance-rag.test.ts) |

## Privacy and permissions

Library entries are stored in the browser by default. The extension requests access to YouTube, supported AI sites, SponsorBlock and GitHub at install time. A configured Worker or custom model can require additional host access.

### Sync with Android

Sign in with the same ChapterMind account on both devices. A configured browser opens the account Library automatically. Edits to those videos sync both ways. An intentional pause stays paused. If another account used the profile, choose a separate profile to keep the Libraries apart.

The optional checkbox at sign-in or **Settings → ChapterMind account → Include local data and AI keys** also shares this profile’s local videos, topics, chapter pins, future collections, built-in AI keys and selected model. Existing collections require their own choice.

- While the side panel is open, it checks for changes when the account connects and every 45 seconds. **Library → Refresh** checks immediately. **Library → Sync settings** opens the current status, pause and resume controls. A failed provider check leaves Library sync running. When both copies changed, review each conflict before choosing a copy.
- Library sync includes saved videos, notes, captions, analysis, progress and Trash state. Open **Phone analysis** on a saved video to follow the phone’s translated lines and jump to their timestamps. A missing video title can trigger a YouTube metadata request with the video ID.
- **Move to Trash** marks a previously synced video as trashed on the account when sync is enabled. **Delete** and **Empty Trash** permanently remove only the browser copies. A pending move to account Trash survives that removal. If the account copy has changed, review it first. New bookmarks leave a video in Trash until you restore it.
- Reanalyzing a saved video keeps phone analysis, translated cues, notes, bookmarks, viewer cards and playback progress. An intervening edit or deletion wins over an older analysis result.
- **Direct AI** shows the selected provider and model. Choose a provider, save its settings, then use **Test connection** to send a short prompt. Provider charges may apply. OpenRouter’s **Free models only** setting stays local. If an older OpenRouter selection has an invalid model ID, new keys stay in the account vault and uploads pause until you confirm a valid selection. Existing local keys remain available. Repairing the selection sends no AI prompt.
- The account service encrypts built-in provider keys and can unlock them on signed-in devices. Changes to a saved key, including removal, sync across those devices. Custom endpoints, custom keys and GitHub credentials stay out of automatic account sync. The optional recovery-code backup is separate.
- Sign-out leaves Library data and keys on this browser profile. Enabled sync resumes when the same account reconnects. To stop sharing, pause sync before signing out. Use separate browser profiles on shared devices.

<details>
<summary>Permissions, storage, exports and retention</summary>

**Installed permissions** in [manifest.json](manifest.json)

| Permission | Use |
| --- | --- |
| `storage` | Settings, credentials, queue, jobs and logs |
| `sidePanel` | Open the panel alongside a video |
| `identity` | Connect with OpenRouter or sign in to a configured ChapterMind account service |
| `clipboardWrite` | Copy transcripts, prompts and exports |
| `contextMenus` | Queue a video or capture a screenshot |
| `activeTab` | Capture the visible tab for the screenshot command |
| `alarms` | Resume jobs and retry uploads |

**Installed host access**

- `www.youtube.com` for playback and captions. Thumbnail requests to `i.ytimg.com` can include video IDs.
- `sponsor.ajay.app` for SponsorBlock. Turning off the hash prefix in **Settings → Privacy and data** sends the full video ID.
- `api.github.com` for backup and restore.
- `openrouter.ai`, `api.openai.com`, `api.anthropic.com`, `generativelanguage.googleapis.com` and `api.deepseek.com` for provider requests. The panel can fetch OpenRouter’s model catalog even without a key.

**Runtime access.** The manifest allows optional HTTP and HTTPS hosts, including Workers and loopback addresses. The extension requests a pattern for the configured scheme and hostname. It can cover multiple ports and paths. Check the destination before granting access.

**Optional web tabs.** Enabling web tabs requests `scripting` and site access to `chatgpt.com`, `claude.ai` and `gemini.google.com`. This choice starts off even on profiles that used chat tabs before. It stays local to the browser. Direct API requests never fall back to a chat tab. Turning the option off cancels pending handoffs and removes the floating controls. It leaves open tabs, saved analyses, API keys and provider preferences in place. It cannot retract text already pasted or sent.

**Storage and retention**

- The optional [encrypted connection backup](cloudflare-auth/README.md#encrypted-connection-backup) requires a configured account service. Choose connections and confirm each backup in Account settings. Sign-in never enables automatic backup. Keep the recovery code separately.

- IndexedDB holds Library entries, including cleaned captions, analysis, notes and progress, plus a separate database for frame images. Trash defaults to 30 days. Removing a local entry need not erase synced copies, photos or Git history.
- `chrome.storage.local` holds settings, Spaces, keys, tokens, logs and queued work. Session storage holds pending chat tasks and unsaved analyses. To review **Now → Analyze** results before saving, turn off **Settings → Library and sync → Save after analysis**, then choose **Keep in Library** for results you want. Queued and captured chat analyses save directly.
- **Treat both settings exports as sensitive.** **Export settings** omits saved provider keys, custom node keys, GitHub tokens, Worker keys and Access credentials. **Export with secrets** includes credentials in plaintext. Inspect and redact files before sharing.
- The [Worker guide](cloudflare-rag/README.md) distinguishes indexed text in D1 from full Library sync and optional photo storage. Provider and chat histories follow the policies of the services you use.

</details>

## Reference

<details>
<summary>Choose a model for each task</summary>

Set the default in **Settings → AI engine** first. **Now → Set up AI** checks that default even if you have assigned individual tasks.

- Choose **Connect with OpenRouter** or enter a key for OpenRouter, DeepSeek, Gemini, OpenAI or Claude. Keys are saved per provider. OpenRouter defaults to **Free models only**. Check any paid overrides in Studio.
- For an OpenAI-compatible server such as Ollama, choose **Local / Custom**, enter its base URL (for example `http://localhost:11434/v1`) and a model served there. Use HTTPS for remote servers. The client also accepts HTTP for loopback, supported LAN and Tailscale hosts.
- In **Studio → AI Routes & Nodes**, choose **Add Node**, then **Ping & Models** to check access and discover models. For example, assign chapters to Ollama and answers to Gemini with its own key and model. Deep Scan and diagram generation have separate routes. **Ask this video** uses the default engine.
- The [resolver](src/shared/ai-routing.ts) can revert to the default before sending a task, including when a vision override lacks the required capability. See **Library → Organize → Activity logs** for fallback warnings. A later model request can still fail. For Snap OCR, see the separate Worker path below.
- To use a web app, turn on **Settings → AI engine → Advanced → Enable web tabs** and grant access. Your preferred app appears first in **Now → More** and **Library → Organize**. Choose a tab, then **Paste Prompt**, review and send it, then **Capture Reply**. The prompt may also be copied to the clipboard. If you hide the capture button, you can import a video analysis from **Now → More → Paste AI reply**.

</details>

<details>
<summary>Search scope, notes and playback controls</summary>

- **Library → Ask** searches across Spaces. A recognized title and time in the model’s reply can become a jump button. Check the video it opens. Studio shows the answer as text.
- In [indexed API answers](src/shared/spaces.ts), **Adopt** boosts a match, **Caveat** keeps its weight and can add your note, **Disagree** lowers it and asks the model to treat it as a counterexample, and **Low Signal** drops known matches. The model may ignore instructions. The [chat tab path](src/background/handlers/bridge.ts) can query the index without Studio’s Space and stance filtering. These controls are unsuitable for isolating sensitive material.
- **Studio → Inbox & Brief** lets you change Spaces, save a counter-rule, export Markdown or use **Auto-Extract Cards** on older videos. Full Spaces include **Diagrams & Slides**. Simple Spaces hide that view.
- **Now** offers Deep Scan and **Play Peaks** when replay data is available. To set a viewing goal and time budget, turn on **Settings → Playback → Show Plan in Now**. Plan starts off. Turning it off again cancels planning and stops active plans while keeping your chapter pins.
- Use **Settings → Skip topics and interests** to review the initial skip list and automatic skipping. **Studio → Work Mode & Junk** can dim or hide distractions.
- **Library** includes the queue, digest, clip collections and Trash. **Limits** shows available usage information for connected services.

</details>

<details>
<summary>Frame capture, OCR and diagrams</summary>

Enable **Settings → Search index → Snap frame (preview)**, then open **Now → Snap**.

- **Photo Note** saves a frame in the browser without OCR or a Worker. Saved note text can still be indexed or backed up.
- **Photo + OCR** sends the image, video ID, time and title to your enabled Worker. Workers AI reads the image using the Worker’s vision model. The Studio vision setting doesn’t route this call.
- **Vector Diagram / Mermaid** also sends extracted text and a summary or caption to the diagram model. If generation fails or the reply lacks a recognized flowchart prefix, the capture keeps the OCR result. Studio renders a [subset of Mermaid](src/shared/mermaid-mini.ts) and offers **Generate Mermaid** on older frames with text.
- **Snapped photo sync across devices** is off by default. Enabling it can upload photos from any mode to GitHub, Cloudflare R2 or both. See the [capture handler](src/background/handlers/frame-artifact.ts).

[Open the Snap menu screenshot from the offline test](docs/screenshot-snap-modes.png)

</details>

<details>
<summary>Keyboard shortcuts</summary>

| Where | Keys | Action |
| --- | --- | --- |
| YouTube | `[` / `]` | Previous / next chapter |
| YouTube | `Alt+S` | Skip current segment or jump to highlight |
| YouTube or panel | `Alt+Z` | Undo last skip |
| YouTube | `Alt+C` | Collapse or expand the strip |
| YouTube | `Alt+V` | Quick Snap when enabled. Uses OCR with an enabled index and URL, otherwise a photo note |
| Transcript list | `↑` / `↓`, `Enter` | Select a match and seek |
| Studio | `Ctrl+K` / `Cmd+K`, `?` | Command palette, shortcuts |
| Studio | `Alt+1` to `Alt+9` | Switch Spaces |
| Studio | `1` to `6` | Inbox, cards, diagrams, Ask, focus, routes |
| Studio Inbox | `W` / `D` / `T` | Want, Watched, TL;DR |

The player’s `Alt+W` and `Alt+F` toggles may show a notice without saving the change. Use **Work Mode & Junk** and the **1.0x peaks** control in **Now** instead.

</details>

<details>
<summary>GitHub backup and restore</summary>

**Account backup** is optional and requires a compatible account service with its GitHub App enabled. In **Settings → Library and sync**, the top status describes account sync. GitHub has a separate backup status. Sign in, choose **Connect GitHub** and review the permissions on GitHub. A first installation can require a second approval. The service creates a new private repository for your account videos, notes, transcripts and bookmarks. If the name is taken, choose a new name or cancel. Existing repositories stay untouched.

The service backs up future account changes automatically. Local-only items, photos and API settings stay out. An older success can remain visible during a pending or failed backup. Disconnect stops future backups and keeps the repository. Git history can retain deleted items. Remove App access in GitHub settings to revoke permission. The GitHub App does not restore items.

**Advanced · Manual GitHub setup** keeps the existing browser workflow available independently. Enter an existing repository (`owner/repo`), branch, folder and fine-grained token with Contents read and write access. Anyone with read access to that repository can see the backup. Use a separate destination from the GitHub App. After saving, choose **Import from saved repository** or use **Library → Sync → Push to manual repository** or **Fetch from manual repository**. A fetch can apply newer videos, Trash changes and profile settings. Automatic push after analysis is off by default.

If your account service advertises a separate existing repository, **Check backup** under Advanced lets you review missing items before restoring them.

The [extension backup](src/shared/github-sync.ts) uses this layout by default.

```text
knowledge-base/
  index.json
  videos/<videoId>.json
  notes/<videoId>-<title>.md
  frames/<videoId>/<artifactId>.webp
```

The index includes categories, topics and Trash state. JSON holds entries for restore. Markdown has timestamp links. Photos use the separate sync setting.

</details>

<details>
<summary>Troubleshooting</summary>

- **No matches** — Search for a single word within one caption. Turn off **No sponsors** to include hidden lines.
- **Grant access** — Check the URL, then allow the host. For a node, retry **Ping & Models**. For a Worker, save and run **Test** again.
- **Needs redeploy** — Check the [Worker migrations](cloudflare-rag/README.md#schema-migrations) and redeploy. For Cloudflare Access, enter the client ID and secret under **Search index**.
- **Rate limit** — Check **Limits**, wait or change models. If a chat page changes, you may need to paste the prompt manually.

</details>

## Development

Use Node.js 24 and npm from the repository root.

```sh
npm ci
npm run check
npx playwright-core install chromium
npm run test:e2e:offline
```

`npm run check` type-checks both projects, runs Vitest and builds `dist/`. Load that folder unpacked. For extension changes alone, use `npm run build`, reload the extension and refresh open YouTube tabs.

### Mock a UI idea

`npm run mock` shows the real side panel with sample data at `http://127.0.0.1:4173`, with each version of an idea side by side. Ideas live in [`mocks/ideas`](mocks/ideas/index.ts) and never ship in the extension. Additions are enlarged and marked NEW; switch **Changes** to **As designed** to see the real look. Scrolling or clicking in one panel repeats in the others. Edit an idea and refresh the page. `npm run mock:shot -- <folder>` saves screenshots of every version in both themes.

<details>
<summary>Moving a private staging gateway between Tailscale networks</summary>

Only use this for the same operator-controlled computer, account service, database and WorkOS client. Verify the destination host and its owner in Tailscale first. A matching public client ID alone cannot establish trust.

For a private build, keep the same `CHAPTERMIND_WORKOS_CLIENT_ID`, set `CHAPTERMIND_PIN_ACCOUNT_HOST=1`, set `CHAPTERMIND_AUTH_ORIGIN` to the new HTTPS origin and set `CHAPTERMIND_STAGING_MOVE_FROM` to the original HTTPS origin. Both must be bare machine origins under different tailnets with the same machine label. Leave `CHAPTERMIND_AUTH_ACCESS` unset. Keep the staging gateway protected behind Tailscale and Cloudflare Access.

The original origin identifies the local storage partition. Keep it in subsequent private builds. The extension requests host access only for the new service and checks its public configuration before sending a credential. An unavailable or incompatible service leaves the saved sign-in intact. Reload the existing unpacked extension from the same directory to preserve the registration. For a different account service, omit the move option and sign in afresh. Keep the private package out of release artifacts.
</details>

[Pull request CI](.github/workflows/ci.yml) also runs the [offline Chromium suite](scripts/e2e-offline.mjs). Set `CHROMIUM_PATH` to use an existing binary and `E2E_OUT_DIR` to save screenshots. Fixtures exercise the interface without validating live providers, YouTube compatibility or answer quality.

[Pushes to main](.github/workflows/release.yml) run checks and package a ZIP and checksum as build artifacts. Matching `v*` tags publish them on GitHub Releases. Hyphenated versions become prereleases.

## Licence

[MIT](LICENSE)
