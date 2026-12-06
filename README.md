<p align="center">
  <img src="docs/hero-banner.svg" width="900" alt="ChapterMind v1.0.0-alpha: skip sponsors, jump between chapters, skip topics you don't care about, ask your Library">
</p>

<p align="center">
  A YouTube extension that skips sponsors, adds chapters, skips topics you don't care about, and answers questions from what you've watched.
</p>

<p align="center">
  <a href="https://github.com/liviuxyz-ctrl/chaptermind/actions/workflows/release.yml"><img src="https://github.com/liviuxyz-ctrl/chaptermind/actions/workflows/release.yml/badge.svg?branch=main" alt="Build"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="License: MIT"></a>
  <a href="manifest.json"><img src="https://img.shields.io/badge/manifest-v3-informational.svg" alt="Manifest V3"></a>
</p>

<p align="center">
  <img src="docs/screenshot-youtube-strip-skip.png" width="820" alt="The ChapterMind chapter strip below a test player, with the notice: Skipped &quot;Crypto airdrops&quot; (Ignored topic: crypto), and a Watch Anyway button">
</p>

<table>
  <tr>
    <td align="center" width="20%"><img src="docs/screenshot-now.png" width="160" alt="Now tab: Analyze, Plan and the chapter list with Priority and Skip topic marks"><br><sub><b>Now</b> · chapters, plan, ask</sub></td>
    <td align="center" width="20%"><img src="docs/screenshot-transcript.png" width="160" alt="Transcript tab: timestamped lines with search and copy"><br><sub><b>Transcript</b> · search, copy, seek</sub></td>
    <td align="center" width="20%"><img src="docs/screenshot-library.png" width="160" alt="Library tab: search and Ask box, categories and a saved video"><br><sub><b>Library</b> · saved videos, Ask</sub></td>
    <td align="center" width="20%"><img src="docs/screenshot-settings-ai-engine.png" width="160" alt="Settings tab: AI engine provider cards and the OpenRouter free request meter"><br><sub><b>Settings</b> · engine, sync, privacy</sub></td>
    <td align="center" width="20%"><img src="docs/screenshot-limits.png" width="160" alt="Limits tab: quota rows for the AI engine, GitHub and the Cloudflare Worker"><br><sub><b>Limits</b> · every quota you use</sub></td>
  </tr>
</table>

## What it does

- **Skips sponsors** with SponsorBlock: skip, mute or show, per category.
- **Chapters for every video**: YouTube, SponsorBlock or AI-written.
- **Skips topics you don't care about**, with Watch Anyway and undo.
- **Plans a video** around your goal: Focus, Normal, Skip?.
- **Answers questions** about a video or your whole Library, with clickable timestamps.
- **Works without an API key** through your ChatGPT, Claude or Gemini tab.

## Architecture

<p align="center">
  <img src="docs/architecture.svg" width="900" alt="System architecture: YouTube tab scripts, the extension's service worker, side panel and storage, and the external services">
</p>
<p align="center"><sub>Every network call starts in the service worker; the page scripts talk over a private MessageChannel and never see keys.</sub></p>

<p align="center">
  <img src="docs/autoskip-pipeline.svg" width="900" alt="Two pipelines: playback skips (SponsorBlock rules, skip topics and Plan, Watch Anyway and undo) and analysis (transcript, clean, AI engine, save)">
</p>
<p align="center"><sub>What gets skipped while you watch, and how a transcript becomes a Library entry.</sub></p>

<table>
  <tr>
    <td align="center" width="50%"><a href="docs/rag-architecture.svg"><img src="docs/rag-architecture.svg" width="420" alt="Trust boundaries: browser, your Cloudflare Worker with D1 and Workers AI, your GitHub repo, and the AI providers, with the credential used on each connection"></a><br><sub>Trust boundaries: who calls whom, with which credential.</sub></td>
    <td align="center" width="50%"><a href="docs/rag-pipeline.svg"><img src="docs/rag-pipeline.svg" width="420" alt="Search index pipeline: save, outbox, chunk, POST /index, embed, D1; then question, POST /search, dense and BM25 search, weighted fusion, cited answer"></a><br><sub>Search index: from a Library save to a cited answer.</sub></td>
  </tr>
</table>

## Install

1. Download `chaptermind-v<version>-chrome.zip` from [Releases](https://github.com/liviuxyz-ctrl/chaptermind/releases) and unzip it, or build from source:
   ```bash
   git clone https://github.com/liviuxyz-ctrl/chaptermind.git && cd chaptermind
   npm ci && npm run build      # output in dist/
   ```
2. Open `chrome://extensions` (Chrome 116+, also Edge and Brave) and turn on **Developer mode**.
3. **Load unpacked** → pick the unzipped folder or `dist/`.

Releases come from version tags, so the newest one can be older than `main`.

## Setup

Sponsor skipping, YouTube chapters and the transcript work right away.

1. **AI engine** (Settings → AI engine): **Connect with OpenRouter** for free models, or paste a key. No key? Use **More → Send to … tab**.
2. **Search index** (optional): deploy your own Worker ([guide](cloudflare-rag/README.md)), then enter its URL and key in Settings → Search index.
3. **GitHub backup** (optional): a repo plus a fine-grained token with Contents read/write, in Settings → Library and sync.

## Reference

<details>
<summary><b>AI engines</b></summary>

| Engine | You need |
| --- | --- |
| OpenRouter | **Connect with OpenRouter** or a key. Free models auto-picked; **Free models only** is on by default. |
| DeepSeek | API key |
| Gemini | Google AI Studio key |
| OpenAI | API key |
| Claude | Anthropic API key |
| Local / Custom | OpenAI-compatible server (Ollama, LM Studio); `https://` or `http://localhost` |
| ChatGPT, Claude, Gemini web tab | Your signed-in tab. The Bridge Pill pastes the prompt and captures the reply. |

Each provider keeps its own key.

</details>

<details>
<summary><b>Features by tab</b></summary>

**On YouTube**
- Chapter strip: prev/next, speed, auto-skip switch, `⊘` skip / `↩` un-skip.
- Sponsor and chapter marks on the progress bar.
- **+ CM** on thumbnails and **Queue & Analyze (Headless)** on right-click.
- Topic badges on thumbnails, scored locally.

**Now**
- Analyze: chapters, summary, tags; saved, or kept for the session only.
- Plan: Focus at 1.0x, Normal, Skip? (suggestions only).
- More: Ask this video, New to me?, Deep Scan for fluff.
- Speed: Smart Pace, Silence boost, Crisp voice.
- Chapter source switch, Most replayed peaks, sponsor list.
- **Snap frame (preview, off by default):** reads code, a table or a slide on screen and saves the text at that timestamp, so Ask can cite it. Needs the search index Worker; the picture is never stored. Turn it on in Settings → Search index.

**Transcript**: search, hide sponsors, follow playback, copy, `.txt`.

**Library**
- Search, or **Ask** for an answer with `[Title @ m:ss]` citations.
- Categories, tags, filters, Auto-categorize, Auto-tag, bulk edit.
- Queue, Weekly digest, Clip collections, Activity logs.
- Trash keeps items 30 days.
- Sync: GitHub, your Worker, JSON and Markdown export.

**Settings**: engine, topics, playback, sync, search index, privacy, export/import, theme.

**Limits**: OpenRouter, GitHub API, D1 size, Workers AI calls, browser storage. Close at 75 %, nearly out at 90 %.

**Preview branch, not on `main`**: Vectorize dense store for the Worker, for Libraries too large to scan in D1.

</details>

<details>
<summary><b>Keyboard shortcuts</b></summary>

| Key | Action |
| --- | --- |
| `[` / `]` | Previous / next chapter |
| `Alt+S` | Skip the current sponsor segment, or jump to the highlight |
| `Alt+Z` | Undo the last skip |
| `Alt+C` | Collapse or expand the chapter strip |

</details>

<details>
<summary><b>Privacy and data</b></summary>

There is no ChapterMind server.

| Stored | Where |
| --- | --- |
| Library (videos, chapters, summaries, transcripts) | IndexedDB |
| Settings, keys, tokens, queue, jobs, logs | `chrome.storage.local` |
| Unsaved analyses, pending web-tab tasks | `chrome.storage.session` |

| Sent to | What | When |
| --- | --- | --- |
| youtube.com | Page and caption requests | Always |
| SponsorBlock | A hash prefix of the video ID | SponsorBlock on (default) |
| Your AI engine | Transcript (sponsors removed by default), title, channel, your topics, your question | Analyze, Plan, Ask, Deep Scan, auto-categorize |
| ChatGPT / Claude / Gemini tab | The same prompt | Only when you use a web tab |
| Your Cloudflare Worker | Library entries, transcript chunks, questions; one frame per Snap frame, read by Workers AI and not stored | Only with the search index set up |
| Your GitHub repo | Library JSON and Markdown | Only with backup set up |

- Keys and tokens are removed before settings reach the YouTube page scripts.
- AI and GitHub requests carry no cookies; Worker requests do, to reuse a Cloudflare Access sign-in.
- Custom AI and Worker URLs must be `https://`, or `http://` on localhost.
- Settings export leaves out secrets unless you pick **Export with secrets**.

</details>

<details>
<summary><b>Permissions</b></summary>

| Permission | Why |
| --- | --- |
| `storage` | Settings, queue, jobs, logs |
| `sidePanel` | The side panel |
| `identity` | **Connect with OpenRouter** sign-in |
| `clipboardWrite` | Copy prompts, transcripts, logs |
| `contextMenus` | **Queue & Analyze (Headless)**, and **Snap frame (screenshot)** while that preview is on |
| `activeTab` | Player screenshot for Snap frame, only when you pick that right-click item |
| `alarms` | Resume queued jobs, retry index uploads |
| `youtube.com` | Strip, transcript, playback |
| `sponsor.ajay.app` | SponsorBlock |
| `api.github.com` | GitHub backup |
| `openrouter.ai`, `api.deepseek.com`, `generativelanguage.googleapis.com`, `api.openai.com`, `api.anthropic.com` | AI engines |
| `chatgpt.com`, `claude.ai`, `gemini.google.com` | The Bridge Pill in web tabs |
| Optional: `https://*/*`, `*.workers.dev`, localhost | Asked at runtime, only for your Worker or custom AI URL |

</details>

<details>
<summary><b>GitHub backup layout</b></summary>

```text
knowledge-base/
├── index.json                    # videos, categories, topics, Trash state
├── videos/<videoId>.json         # full entry, for Fetch in another browser
└── notes/<videoId>-<title>.md    # Markdown note with clickable timestamps
```

Pushes upload only what changed.

</details>

<details>
<summary><b>Development</b></summary>

Node.js 22+. The offline e2e test needs Chromium (`npx playwright-core install chromium`, or `CHROMIUM_PATH`).

```bash
npm ci
npm run build              # typecheck + bundle into dist/
npm test                   # unit tests
npm run typecheck:worker   # Cloudflare Worker types
npm run test:e2e:offline   # dist/ in Chromium against a mocked YouTube page
npm run check              # all of the above except e2e
```

- `E2E_OUT_DIR=<dir>` saves e2e screenshots; the ones in `docs/` come from it.
- After a rebuild, reload the extension, then any open YouTube tab.
- CI runs on every pull request (`.github/workflows/ci.yml`).
- Release: push a tag equal to the manifest `version_name` (e.g. `v1.0.0-alpha`). `release.yml` builds, zips `dist/` with `SHA256SUMS.txt` and publishes a GitHub Release; `-` versions are pre-releases.

```text
src/background/   service worker: router, handlers, jobs, sync, limits
src/content/      YouTube scripts and the AI-site Bridge
src/sidepanel/    side panel and its five tabs
src/shared/       transcript, chapters, prompts, storage, clients
cloudflare-rag/   optional search-index Worker and D1 migrations
scripts/          build and e2e scripts
tests/            Vitest unit tests
```

</details>

<details>
<summary><b>Troubleshooting</b></summary>

| You see | Do this |
| --- | --- |
| "Reload the YouTube tab" | Reload the tab once (F5) after reloading the extension. |
| "No transcript is loaded for this video yet." | Press Refresh in the panel. The video may have no captions; skips still work. |
| **Needs redeploy** in Limits | Deploy the current [Worker](cloudflare-rag/README.md) and apply its migrations. |
| Cloudflare Access sign-in request | Add the Access client ID and secret in Settings → Search index. |
| **Grant access** banner | Click it: your Worker or custom AI URL needs a host permission. |
| "The AI provider is limiting requests" | Wait and retry, or pick another model. OpenRouter free limits reset at 00:00 UTC. |

</details>

## Licence

[MIT](LICENSE)
