# ChapterMind

ChapterMind is a browser extension for YouTube. It skips sponsor segments, adds chapters you can jump between, lets you skip topics you don't care about, and keeps the videos you analyze in a searchable personal Library.

Version `1.0.0-alpha` · Manifest V3 · Chrome 116 or later

[![Build](https://github.com/liviuxyz-ctrl/chaptermind/actions/workflows/release.yml/badge.svg?branch=main)](https://github.com/liviuxyz-ctrl/chaptermind/actions/workflows/release.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Manifest V3](https://img.shields.io/badge/manifest-v3-informational.svg)](manifest.json)

<p align="center">
  <img src="docs/screenshot-youtube-strip-skip.png" width="820" alt="A YouTube player with the ChapterMind chapter strip below it. A notice reads: Skipped &quot;Crypto airdrops&quot; (Ignored topic: crypto), with a Watch Anyway button.">
</p>

## What it does

- **Skips sponsors.** Sponsor, self-promo and other segments come from [SponsorBlock](https://sponsor.ajay.app/) and are skipped, muted or shown, per category. By default they are also cut from the transcript before any AI sees it.
- **Gives every video chapters.** It uses the creator's chapters, SponsorBlock chapters, or AI chapters written from the transcript. Jump with `[` and `]`, from the strip under the player, or from the side panel.
- **Skips topics you don't care about.** Add a skip topic such as "crypto" or "image models" once. Matching chapters are marked in every video and can be skipped automatically, with an undo.
- **Answers questions.** Ask about the video you are watching, or about everything in your Library. Answers cite timestamps you can click.
- **Keeps a Library.** Analyzed videos are saved in the browser with chapters, summary and tags. Back them up to your own GitHub repository, or search them through your own Cloudflare Worker.
- **Works without an API key.** Send the prompt to a Claude, ChatGPT or Gemini tab you are already signed in to, and bring the reply back.

<table>
  <tr>
    <td align="center"><img src="docs/screenshot-now.png" width="200" alt="Now tab: video title, speed pill, Analyze button, Plan box and a list of chapters marked Priority or Skip topic"><br><sub>Now</sub></td>
    <td align="center"><img src="docs/screenshot-transcript.png" width="200" alt="Transcript tab: timestamped transcript lines with search, Copy menu and No sponsors / Follow playback toggles"><br><sub>Transcript</sub></td>
    <td align="center"><img src="docs/screenshot-library.png" width="200" alt="Library tab in dark theme: search and Ask box, Sync and Organize menus, category chips and one saved video"><br><sub>Library</sub></td>
    <td align="center"><img src="docs/screenshot-limits.png" width="200" alt="Limits tab in dark theme: rows for the AI engine, GitHub and the Cloudflare Worker, with a D1 database size row marked Nearly out"><br><sub>Limits</sub></td>
  </tr>
</table>

## Install

ChapterMind is not in the Chrome Web Store. Load it as an unpacked extension.

### From a release

1. Open [Releases](https://github.com/liviuxyz-ctrl/chaptermind/releases) and download `chaptermind-v<version>-chrome.zip` from the newest release. `SHA256SUMS.txt` next to it holds the checksum.
2. Unzip it into a folder you will keep.
3. Open `chrome://extensions` (`edge://extensions`, `brave://extensions`) and turn on **Developer mode**.
4. Click **Load unpacked** and pick the unzipped folder.

Releases are cut from version tags, so the newest release can be older than `main`. Build from source to get the current code.

### From source

Needs Node.js 22 or later and Git.

```bash
git clone https://github.com/liviuxyz-ctrl/chaptermind.git
cd chaptermind
npm ci
npm run build
```

Then load the `dist/` folder with **Load unpacked**, as above.

Click the ChapterMind toolbar icon on any page to open the side panel.

## First-run setup

Sponsor skipping, chapters from YouTube and SponsorBlock, and the transcript work as soon as the extension is installed. The Now tab shows a short checklist for the rest.

### 1. Pick an AI engine

AI chapters, summaries, plans, Ask and the Library need one. Open **Settings → AI engine**.

| Engine | What you need |
| --- | --- |
| OpenRouter | **Connect with OpenRouter** (sign in, no key to copy) or paste a key. Free models are picked automatically, and **Free models only** is on by default. |
| DeepSeek | An API key |
| Gemini | A Google AI Studio API key |
| OpenAI | An API key |
| Claude | An Anthropic API key |
| Local / Custom | Any OpenAI-compatible server, for example Ollama or LM Studio. `https://` or `http://localhost` only. |

Click **Test connection**, then **Save**. Each provider keeps its own key, so switching back and forth does not lose them.

**No key?** Use a Claude, ChatGPT or Gemini web subscription instead. On the Now tab, open **More → Send to Claude / ChatGPT / Gemini tab**. ChapterMind opens that site with a sponsor-free prompt. Paste it with the floating Bridge Pill, then use **Capture reply**, or paste the reply back with **More → Paste AI reply**. This is the manual path: it takes two clicks per video and needs the site open in a tab.

<p align="center">
  <img src="docs/screenshot-settings-ai-engine.png" width="260" alt="Settings, AI engine section: provider cards for OpenRouter, DeepSeek, Gemini, OpenAI, Claude and Local / Custom, the OpenRouter key field, Connect with OpenRouter button and the free requests meter">
</p>

### 2. Optional: search index and cloud sync

A Cloudflare Worker you deploy to your own account gives Ask semantic search over the transcripts of your whole Library, and syncs the Library between browsers. It runs on Cloudflare's free tier (D1 and Workers AI).

1. Deploy it: see [`cloudflare-rag/README.md`](cloudflare-rag/README.md).
2. In **Settings → Search index**, enter the Worker URL (`https://<your-worker>.workers.dev`) and its API key. If the Worker is behind Cloudflare Access, also fill in the Access client ID and secret.
3. Click **Test**, **Save**, and grant access when the banner asks for it. Then click **Index Library**.

Without it, Ask searches the Library locally by keyword.

### 3. Optional: GitHub backup

Back up the Library as JSON and Markdown notes to a repository you own.

1. Create a repository, private or public.
2. Create a [fine-grained personal access token](https://github.com/settings/personal-access-tokens/new) for that repository only, with **Contents: Read and write**.
3. In **Settings → Library and sync**, enter `owner/repo`, the token, and optionally a branch and folder (default `knowledge-base`). Click **Test**, then **Save**.

Push and fetch from **Library → Sync**, or turn on automatic push for newly analyzed videos. Pushes upload only what changed.

<details>
<summary>What the backup repository looks like</summary>

```text
knowledge-base/
├── index.json              # list of videos, categories, skip and priority topics, Trash state
├── videos/<videoId>.json   # full entry, used by Fetch in another browser
└── notes/<videoId>-<title>.md   # Markdown note with clickable timestamps
```

</details>

## Features by tab

### On the YouTube page

- A chapter strip below the player: previous/next, chapter pills, a speed control, the auto-skip switch and per-chapter skip (`⊘`) and un-skip (`↩`) buttons.
- Sponsor and chapter marks on the progress bar, and a notice with **Watch Anyway** after each automatic skip.
- A **+ CM** button on thumbnails in feeds, search and the sidebar queues a video without opening it. The right-click menu has **ChapterMind: Queue & Analyze (Headless)**.
- Optional topic badges on thumbnails that match your priority topics or may update a video in your Library. Scored locally, without an AI call.

<details>
<summary>Keyboard shortcuts</summary>

| Key | Action |
| --- | --- |
| `[` / `]` | Previous / next chapter |
| `Alt+S` | Skip the current sponsor segment, or jump to the highlight |
| `Alt+Z` | Undo the last skip |
| `Alt+C` | Collapse or expand the chapter strip |

Turn them off in **Settings → Playback**.

</details>

### Now

The video you are watching.

- **Analyze** writes chapters, a summary and tags, and saves them to the Library. With **Save to Library when I analyze** off, results stay for this browser session until you click **Keep in Library**.
- **Plan**: describe what you want from the video and a target length. Chapters are ranked Focus (played at 1.0x), Normal or Skip?. Skip? only suggests; it never skips on its own.
- **More**: Ask this video, compare it with your Library ("New to me?"), Deep Scan for fluff (rambling, self-promo), and the web-tab engines.
- Speed control: manual speed, Smart Pace from the speaker's words per minute (whole video, rolling window or per chapter), Silence boost, and Crisp voice (equaliser and compression for fast speech).
- **Snap frame** (preview, off by default): reads code, a table or a slide shown on screen and saves the text to the video's Library entry at that timestamp, so Ask can cite it. Needs the search index Worker; the picture itself is never stored. If the frame cannot be captured, the panel says why and offers a screenshot of the player or pasting your own image. Turn it on in **Settings → Search index**.
- Chapter source switch (best available, AI, YouTube, SponsorBlock), chapter filter, skip-topic editor, "Most replayed" peaks when YouTube has them, and the list of sponsor segments.

### Transcript

The full transcript with timestamps. Click a line to seek. Search it, hide sponsor lines, follow playback, copy with or without timestamps, or download a `.txt`.

### Library

Every saved video.

- Search, or type a question and press **Ask** for an answer with `[Title @ m:ss]` citations.
- Categories, tags, filters, Auto-categorize and Auto-tag. Bulk selection. Trash keeps items for 30 days.
- **Queue**: paste YouTube URLs to analyze them in the background, one at a time.
- **Weekly digest**: what you saved in a period, as Markdown with timestamped links.
- **Clip collections**: named lists of moments, exported as Markdown.
- **Sync**: push and fetch to GitHub, push and pull to your Worker, export and import JSON, export Markdown.
- Activity logs, for when something went wrong.

### Settings

AI engine, skip and priority topics, playback (SponsorBlock rules per segment type, strip, Theater mode, shortcuts, Smart Pace target), Library and GitHub backup, search index, privacy, and settings export/import. A search box finds any setting. Theme: system, light or dark.

Settings export leaves out API keys, the GitHub token and the Worker secrets unless you choose **Export with secrets**. Import shows which servers a file would set before applying any secrets.

### Limits

How close you are to each quota ChapterMind uses: OpenRouter daily requests and credit, the GitHub API rate limit, the Worker's D1 size and Workers AI calls, and browser storage. Rows turn "Getting close" at 75 % and "Nearly out" at 90 %. Quotas a service does not report are marked as not reported rather than estimated.

### Coming next

On a preview branch, not on `main`:

- **Vectorize dense store**: an alternative vector store for the Worker, for Libraries too large to scan in D1.

## Privacy and data

There is no ChapterMind server. The extension talks only to the services below, and only to the optional ones if you set them up.

**Stored in your browser**

| What | Where |
| --- | --- |
| Library (saved videos, chapters, summaries, transcripts) | IndexedDB |
| Settings, API keys, tokens, queue, logs | `chrome.storage.local` |
| Analyses you have not kept, pending web-tab tasks | `chrome.storage.session` (cleared when the browser closes) |

API keys and tokens are removed from settings before they reach the scripts that run on YouTube pages.

**Sent out**

| To | What | When |
| --- | --- | --- |
| youtube.com | Normal page and caption requests | Always, from your browser |
| SponsorBlock (`sponsor.ajay.app`) | The first characters of a hash of the video ID, not the ID itself | When SponsorBlock is on (default). The hash prefix can be turned off in Settings → Privacy and data. |
| Your AI engine | Transcript (sponsor segments removed by default), title, channel, your skip and priority topics, your question | When you Analyze, Plan, Ask, Deep Scan or auto-categorize |
| Claude, ChatGPT or Gemini web tab | The same prompt, pasted into the site you opened | Only when you use a web tab |
| Your Cloudflare Worker | Library entries and transcript chunks for indexing and sync; questions for search; one video frame per Snap frame, read by Workers AI and not stored | Only with the search index set up |
| Your GitHub repository | Library JSON and Markdown notes | Only with GitHub backup set up |

Requests to AI providers and GitHub are sent without cookies. Requests to your Worker are sent with cookies, so a Cloudflare Access sign-in in the same browser is reused. Custom AI and Worker URLs must be `https://`, or `http://` on localhost.

## Permissions

| Permission | Why |
| --- | --- |
| `storage` | Settings, queue, logs and session-only analyses |
| `sidePanel` | The side panel UI |
| `identity` | Sign-in flow for **Connect with OpenRouter** |
| `clipboardWrite` | Copy prompts, transcripts and logs |
| `contextMenus` | **Queue & Analyze (Headless)** on right-click, and **Snap frame (screenshot)** while that preview is on |
| `activeTab` | Screenshot of the player for Snap frame, granted only when you pick that right-click item |
| `alarms` | Wake the service worker to continue queued jobs and retry index uploads |
| `https://www.youtube.com/*` | Chapter strip, transcript and playback control on YouTube |
| `https://sponsor.ajay.app/*` | SponsorBlock segments |
| `https://api.github.com/*` | GitHub backup |
| `https://openrouter.ai/*`, `https://api.deepseek.com/*`, `https://generativelanguage.googleapis.com/*`, `https://api.openai.com/*`, `https://api.anthropic.com/*` | The AI engines |
| `https://chatgpt.com/*`, `https://claude.ai/*`, `https://gemini.google.com/*` | The Bridge Pill that pastes prompts and captures replies in web tabs |
| Optional: `https://*/*`, `https://*.workers.dev/*`, `http://localhost/*`, `http://127.0.0.1/*`, `http://[::1]/*` | Asked for at runtime, only for the Worker URL or the custom AI server you enter |

## Architecture

All network calls start in the service worker. The content scripts on YouTube read captions, chapters and the player, and draw the strip; they never see your keys. The side panel renders state and sends messages to the service worker; it does not call the network itself. The Bridge content script runs only on the three AI chat sites.

```mermaid
flowchart LR
  subgraph Browser
    MW[MAIN-world script<br>captions, player data]
    CS[YouTube content script<br>strip, skips, + CM]
    SW[Service worker<br>jobs, AI calls, sync]
    SP[Side panel<br>Now · Transcript · Library · Settings · Limits]
    BR[Bridge content script<br>chatgpt.com · claude.ai · gemini.google.com]
    DB[(IndexedDB and<br>chrome.storage)]
  end
  MW <--> CS
  CS <--> SW
  SP <--> SW
  BR <--> SW
  SW <--> DB
  SW --> SB[SponsorBlock]
  SW --> AI[AI provider APIs]
  SW --> GH[Your GitHub repo]
  SW --> WK[Your Cloudflare Worker<br>D1 + Workers AI]
```

```text
chaptermind/
├── manifest.json        extension manifest
├── src/
│   ├── background/      service worker: router, handlers, queue, sync, limits
│   ├── content/         YouTube content scripts and the AI-site Bridge
│   ├── sidepanel/       side panel HTML, CSS and the five tabs
│   └── shared/          logic used by all of them: transcript, chapters, prompts, storage, clients
├── cloudflare-rag/      optional search-index Worker, D1 migrations, deploy scripts
├── scripts/             build and end-to-end test scripts
├── tests/               Vitest unit tests (extension and Worker)
└── docs/                screenshots, diagrams, review notes, specs
```

More detail: [RAG architecture](docs/rag-architecture.svg), [index and query pipeline](docs/rag-pipeline.svg), [architecture review](docs/review/02-architecture.md).

## Development

Needs Node.js 22 or later. The offline end-to-end test also needs a Chromium build (`npx playwright-core install chromium`, or set `CHROMIUM_PATH`).

```bash
npm ci
npm run build              # typecheck, then bundle into dist/
npm run typecheck          # extension
npm run typecheck:worker   # Cloudflare Worker
npm test                   # Vitest unit tests
npm run test:e2e:offline   # loads dist/ in Chromium against a mocked YouTube page, no network
npm run check              # both typechecks, unit tests and build
```

`E2E_OUT_DIR=<dir> npm run test:e2e:offline` saves screenshots of every step; the ones in `docs/` come from this run. `npm run test:e2e` runs against the live YouTube site.

After rebuilding, reload the extension in `chrome://extensions`, then reload any open YouTube tab.

**CI.** Pull requests run typecheck, unit tests, build and the offline end-to-end test (`.github/workflows/ci.yml`).

**Releases.** Push a tag that matches the manifest's `version_name`, for example `v1.0.0-alpha`. `.github/workflows/release.yml` runs `npm run check`, zips `dist/` as `chaptermind-v<version>-chrome.zip` with `SHA256SUMS.txt`, and publishes a GitHub Release. Versions with a `-` suffix are published as pre-releases. A tag that does not match the manifest fails the build.

## Troubleshooting

**The side panel says to reload the YouTube tab.** After the extension is reloaded or updated, the old content script in open tabs is stopped. Reload the tab once (F5).

**"No transcript is loaded for this video yet."** The video has no captions, or YouTube did not return them. Press Refresh at the top of the panel. Sponsor skipping and YouTube chapters still work without a transcript.

**A Limits row says "Needs redeploy".** Your Worker is older than the `/limits` route. Deploy the current `cloudflare-rag` Worker and apply its D1 migrations (see [`cloudflare-rag/README.md`](cloudflare-rag/README.md)).

**The search index asks for a Cloudflare Access sign-in.** If the Worker is behind Cloudflare Access, add the Access service token (client ID and secret) in Settings → Search index, or open the Worker URL once in the same browser to sign in.

**A banner asks to grant access.** The Worker URL or custom AI server needs a host permission. Click **Grant access**.

**"The AI provider is limiting requests right now."** The provider rate-limited the request. OpenRouter's free models also have a daily request limit that resets at 00:00 UTC. Check the Limits tab, wait and retry, or pick another model.

## Licence

[MIT](LICENSE)
