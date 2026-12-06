<div align="center">

![ChapterMind Banner](docs/hero-banner.svg)

<br />

[![Manifest V3](https://img.shields.io/badge/Chrome%20%7C%20Brave%20%7C%20Edge-Manifest%20V3-10b981?style=for-the-badge)](manifest.json)
[![OpenRouter Auto-Free](https://img.shields.io/badge/OpenRouter-Auto--Free%20%2B%20OAuth-34d399?style=for-the-badge)](src/shared/openrouter.ts)
[![Cloudflare Hybrid RAG](https://img.shields.io/badge/Cloudflare%20RAG-D1%20FTS5%20%2B%20int8-f38020?style=for-the-badge)](cloudflare-rag/README.md)
[![TypeScript](https://img.shields.io/badge/TypeScript-Strict-3178c6?style=for-the-badge&logo=typescript&logoColor=white)](tsconfig.json)
[![Vitest](https://img.shields.io/badge/Tests-860%20Passing-22c55e?style=for-the-badge)](tests)
[![License: MIT](https://img.shields.io/badge/License-MIT-f59e0b?style=for-the-badge)](LICENSE)

[What's New](#-whats-new) • [Screenshots](#-live-screenshots) • [Architecture](#-system-architecture) • [Auto-Skip Pipeline](#-smart-auto-skip-and-ai-pipeline) • [Headless Queue](#-headless-background-queue) • [OpenRouter Free](#-openrouter-auto-free--rate-limit-guard) • [GitHub KB Sync](#-github-knowledge-base-sync) • [Cloudflare RAG](#-1-click-cloudflare-hybrid-rag-0-free-tier) • [Security](#-privacy-security--credits) • [Install](#-installation-chrome--brave--edge)

</div>

---

ChapterMind is built for people who watch **high-density AI & tech videos** on YouTube and want to:
1. **Never sit through sponsor reads or filler** — SponsorBlock skips/mutes ads *and* strips sponsor cues from the transcript before AI ever reads it.
2. **Jump straight to the exact chapter** — clickable chapter pills right under the player, timeline bars, keyboard shortcuts, and AI-split topic chapters when creators don't add them.
3. **Auto-skip topics you don't care about** — tell ChapterMind once (`image models`, `video generation`, `useless small models`, `crypto`, or click **`⊘`** / **`↩`** on any chapter pill or card) to ignore or 1-click un-ignore topics with live sync between the **`Auto-Skip ON/OFF`** + **`Filters (N)`** strip controls and the Side Panel, plus a **`Watch Anyway`** undo toast.
4. **Build a personal, searchable AI Knowledge Base** — transcript-only (zero audio processing), works for **$0 with OpenRouter auto-free models (1-click OAuth PKCE)**, DeepSeek, Gemini, OpenAI, Claude, Ollama, *or* your existing **Claude / ChatGPT / Gemini subscriptions** — with hierarchical categories, inline tag editing, 30-day Recycle Bin, **delta GitHub sync**, and optional **1-click Cloudflare Hybrid RAG**.
5. **Queue videos headlessly without opening them** — right-click any YouTube video (`ChapterMind: Queue & Analyze (Headless)`) or click **`+ CM`** on YouTube feed/sidebar thumbnails to extract transcripts, strip sponsors, analyze, and save to your Knowledge Base and GitHub in the background.

---

## 🆕 What's New

All of these are wired into the Side Panel: the question box and the unsaved-analysis bar on Now, digest, collections and job progress in Library, and the two switches in Settings. The offline end-to-end run covers Ask this video without an AI engine, the unsaved-analysis flow and the playback port.

- **Ask this video** ([ask-video.ts](src/shared/ask-video.ts)): ask a question about the video you are watching and get an answer from its transcript with clickable `[m:ss]` timestamps. Only timestamps that fall inside the transcript passages the model was given are kept; any other cited time is dropped. *Leaves the browser:* your question, the video title and channel, and the transcript windows that best match it (about 45 s each, up to ~8,000 characters) go to your configured AI provider. Needs an API key or a Custom / local endpoint.
- **Try without saving** ([ephemeral-analysis.ts](src/shared/ephemeral-analysis.ts)): turn off `analyzeSavesByDefault` and Analyze shows chapters for this browser session only (kept in `chrome.storage.session`, last 20 videos). Nothing is written to the Library, indexed or synced until you click **Keep in Library**. The transcript still goes to your AI provider, exactly as with a normal Analyze.
- **Topic watchlist** ([watchlist.ts](src/shared/watchlist.ts)): badges YouTube thumbnails that match a topic you starred, touch something already in your Library, or may update a video you saved; muted topics win over starred ones. Scoring is local (title, channel and your Library; no AI call, no network). Toggle with `watchlistBadges`.
- **Weekly digest** ([digest.ts](src/shared/digest.ts)): a Markdown summary of what you saved this week, last week or in the last 30 days, grouped by category, with top takeaways as timestamped links, new entities, and "possible updates" (an entity from an earlier save that comes up again). Built locally from the Library; trashed videos are excluded.
- **Clip collections** ([clip-collections.ts](src/shared/clip-collections.ts)): group saved clips into named lists (with notes and ordering) and export each list as a Markdown file of timestamped YouTube links. Stored in `chrome.storage.local`; nothing is uploaded.
- **"What's New to Me?" through your search index** ([novelty-rag.ts](src/shared/novelty-rag.ts)): when Cloudflare RAG is enabled, the novelty check splits the transcript into ~60 s windows (at most 24), searches your Worker for each, and marks spans you already have with exact cue times and the source video. If RAG is off, unreachable or slower than 12 s, it falls back to the local check. *Leaves the browser:* short transcript windows go to your own Worker's `/search`.
- **Cancellable jobs**: Analyze, Deep Skip Scan and Plan Cut can be stopped mid-run (`CANCEL_JOB`), which aborts the AI request instead of letting it finish in the background.

---

## 📸 Live Screenshots

<table>
  <tr>
    <td width="60%" valign="top">
      <a href="docs/youtube-player-preview.png">
        <img src="docs/youtube-player-preview.png" alt="ChapterMind YouTube In-Page Chapter Strip" />
      </a>
      <br />
      <sub><b>In-Page YouTube Chapter Strip &amp; Timeline Overlay</b> — Mounted below the player in Shadow DOM with SponsorBlock bars, **`Auto-Skip ON/OFF`**, expandable **`Filters (N)`** removable chips, inline **`⊘`** / **`↩`** pill actions, **`+ CM`** thumbnail queue badges, and 1-click Side Panel access.</sub>
    </td>
    <td width="40%" valign="top">
      <a href="docs/sidepanel-preview.png">
        <img src="docs/sidepanel-preview.png" alt="ChapterMind Side Panel" />
      </a>
      <br />
      <sub><b>Side Panel</b> — Obsidian minimalist UI (**Now**, **Transcript**, **Library**, **Settings**, **Limits**) with color-coded scrubber, removable **Auto-Skip Filter** chips, ★ prioritized chapters, ⊘ skipped rows with 1-click **`↩`** un-ignore, **`★`** / **`⊘`** training, and live **Headless Queue** tracking.</sub>
    </td>
  </tr>
</table>

---

## 🏗 System Architecture

![ChapterMind System Architecture](docs/architecture.svg)

---

## 🎯 Smart Auto-Skip & AI Pipeline

![ChapterMind Auto-Skip and AI Pipeline](docs/autoskip-pipeline.svg)

### How "Don't Care" Filtering Works
- **Semantic Alias Engine ([interests.ts](src/shared/interests.ts))**: Ignoring `"image models"` automatically catches `Midjourney`, `Flux`, `DALL-E`, `Stable Diffusion`, `Imagen`, and `Nano Banana`; ignoring `"video generation"` catches `Sora`, `Veo`, `Runway`, `Kling`, and `Luma`; ignoring `"useless small models"` catches `1B–3B / tiny / edge` models — plus exact matching for any custom keyword or topic you add.
- **1-Click Ignore & Un-Ignore**: Click **`⊘`** on any chapter pill or card to add that topic to your ignore list (or **`★`** to boost topics you care about). Click **`↩`** on any ignored chapter to 1-click un-ignore it — adding an exact `topicsAllow` override so semantic aliases won't re-skip that chapter — synced live between the YouTube player strip (**`Auto-Skip ON/OFF`**, **`Filters (N)`**) and the Side Panel.
- **Prompt-Aware**: Both API and Subscription prompts inject your **Viewer Interest Profile**, so the AI tags chapters `must_watch`, `normal`, or `skip` before you even press play.

---

## ⚡ Headless Background Queue

Analyze YouTube videos from Home, Subscriptions, Search, or Watch sidebars without switching tabs or playing video:

- **Thumbnail `+ CM` Button**: Click **`+ CM`** in the corner of any YouTube thumbnail card to queue it immediately. Badges update live across all tabs: `+ CM` → `⏳ Queue` → `⏳ AI` → `✓ KB` (or `! Retry`).
- **Right-Click Context Menu**: Right-click any YouTube video link or page and choose **`ChapterMind: Queue & Analyze (Headless)`**.
- **Sequential Pipeline**:
  1. **Zero-Tab Fast Path**: Fetches watch HTML metadata + caption tracks directly in the background service worker.
  2. **Silent Fallback**: If YouTube PoToken protection leaves captions empty, opens a muted inactive tab (`&cm_headless=1`), extracts the transcript DOM, and closes the tab automatically.
  3. **Process & Sync**: Strips SponsorBlock segments, runs your configured AI API analysis, saves to IndexedDB, pushes to GitHub if auto-push is enabled, and reports live progress under **Library → Headless Queue**.

---

## 🔌 Dual AI Engine (APIs **or** Your Subscriptions)

| Capability | Direct API Mode | AI Subscription Bridge Mode |
| :--- | :--- | :--- |
| **Supported Providers** | **OpenRouter (Auto-Free + OAuth PKCE)**, **DeepSeek (`deepseek-chat` / `deepseek-reasoner`)**, Google Gemini, OpenAI (`gpt-4.1`, `gpt-5*`, `o1`–`o9`), Anthropic Claude, Custom / Ollama | **Claude Pro/Max** (`claude.ai`), **ChatGPT Plus/Pro** (`chatgpt.com`), **Gemini Advanced** (`gemini.google.com`) |
| **Extra Cost** | **$0 with OpenRouter free models** (or pay-as-you-go API / local Ollama) | **$0 extra** — uses your existing web subscription |
| **Workflow** | 1 click (`Analyze`) | 2 clicks via floating **Bridge Pill** (`1. Paste Prompt` → Enter → `2. Capture Reply`) |
| **Transcript Cleaning** | Strips SponsorBlock cues before sending | Strips SponsorBlock cues before sending |
| **Ask Your Knowledge Base** | Instant grounded answer with `[Title @ MM:SS]` citations | Grounded context sent to your AI chat tab & captured back |

### ⚡ OpenRouter Auto-Free & Rate-Limit Guard
- **Live Free-Model Discovery & Ranking ([openrouter.ts](src/shared/openrouter.ts))**: Fetches `/api/v1/models`, filters for text-in/text-out `:free` models with ≥16K context, scores them by context length, JSON support, and model family/size, and sends a native OpenRouter fallback chain (`models: [best1, best2, "openrouter/free"]`) so busy nodes automatically fail over.
- **Hard Free-Only Guard**: Enabled by default (`Free models only`) so ChapterMind refuses to send requests to any paid model ID.
- **Usage Meter & Personal Daily Cap**: Live meter in Settings and the topbar engine chip tracks requests per UTC day (50/day free tier, 1,000/day with $10+ credits), paces to the 20 RPM free limit, respects `Retry-After` / `X-RateLimit-*` cooldowns, and lets you set a lower personal daily cap.
- **Per-Provider Key Vault**: Switching between OpenRouter, Gemini, OpenAI, Claude, and Local preserves each provider's API key separately.

#### Quick Setup (Free, $0)
1. Create a free API key at [openrouter.ai/keys](https://openrouter.ai/keys).
2. Open **ChapterMind → Settings → AI Engine**, select **OpenRouter**, and paste your `sk-or-v1-...` key.
3. Keep **Auto-pick best free models** and **Free models only** enabled, then click **Test connection** and **Save Settings**.

---

## 🐙 GitHub Knowledge Base Sync

Store your entire AI video library in your own private or public GitHub repository so you own your notes in plain JSON & Markdown and can sync across Brave, Chrome, and Edge:

```text
<your-repo>/
└── knowledge-base/
    ├── index.json                           # Video manifest + Care / Don't Care interest profile
    ├── videos/
    │   └── 7n3cZzR0tVE.json                 # Full lossless KnowledgeEntry (for cross-browser Fetch)
    └── notes/
        └── 7n3cZzR0tVE-gemini-5-leaked.md   # Obsidian-ready Markdown with clickable timestamps
```

<details>
<summary><b>Example Generated Obsidian Markdown Note (Click to expand)</b></summary>

```markdown
---
video_id: "7n3cZzR0tVE"
title: "GEMINI 5 LEAKED?! GLM 5.4 Is Out, OpenAI GPT-7 Bel, Nano Banana Pro 2 & MORE! AI NEWS"
channel: "WorldofAI"
url: "https://youtu.be/7n3cZzR0tVE"
duration: "25:03"
sponsor_stripped_sec: 123
saved_date: "2026-11-24"
ai_provider: "openai:gpt-5-mini"
tags:
  - ai-news
  - frontier-llms
---

# GEMINI 5 LEAKED?! GLM 5.4 Is Out...

> **Channel:** WorldofAI | **Watch:** https://youtu.be/7n3cZzR0tVE | **SponsorBlock Stripped:** 123s

## TL;DR
Covers Gemini 5 rumors following Gemini 4 Neon, Z.ai's GLM 5.4 coding release, and OpenAI pre-training scaling data.

## Chapters
- [1:38](https://youtu.be/7n3cZzR0tVE?t=98) **Gemini 5 Teased by DeepMind Researchers** — Early hints about the next frontier pre-training base.
- [5:50](https://youtu.be/7n3cZzR0tVE?t=350) **GLM 5.4 Release** — Open-weight coding & vision benchmarks.
```

</details>

### Connect GitHub Sync in 3 Steps
1. Create a GitHub repo for your notes (e.g. `your-username/chaptermind-kb`, private or public).
2. Generate a [Fine-grained Personal Access Token](https://github.com/settings/personal-access-tokens/new) scoped to that single repo with **Contents: Read and write**.
3. Open **ChapterMind → Settings → GitHub Knowledge Base Sync**, enter `owner/repo` + your token, click **Test Git**, then use **`↑ Push`**, **`↓ Fetch`**, **`Git ↗`**, and the live **`✓ Synced / ↑ N unsynced`** status pill in the **Library** tab.

- **Incremental Delta Push**: Compares SHA-256 `contentHash` against remote `index.json` so pushing 1 new video only uploads that video's JSON + Markdown (skipping unchanged videos).
- **Full Profile Sync (`index.json` v2)**: Syncs hierarchical categories, custom icons/colors (`kbCategoryMeta`), tags, interests (`topicsIgnore`, `topicsCare`, `topicsAllow`), and Recycle Bin Trash state across browsers.

---

## ☁️ 1-Click Cloudflare Hybrid RAG ($0 Free Tier)

Power **"Ask Your Library"** with hybrid **Dense `int8` Cosine + D1 FTS5 BM25 (Reciprocal Rank Fusion)** across verbatim sponsor-free transcripts, chapters, and summaries — running 100% on Cloudflare's free tier (D1 + Workers AI `@cf/baai/bge-base-en-v1.5`):

![ChapterMind architecture: the extension's service worker calls the Cloudflare Worker (Bearer key, optional Access headers, credentials 'include'); the Worker uses D1 and Workers AI; GitHub and AI providers are separate trust zones](docs/rag-architecture.svg)

*Architecture and trust boundaries.* All network calls start in the extension's service worker. The Worker is reached over HTTPS with `Authorization: Bearer RAG_API_KEY`, the Cloudflare Access service-token headers when you set them, and `credentials: 'include'` (so an Access session cookie is reused). The Worker talks to D1 and Workers AI through bindings. Secrets stay in `chrome.storage.local` in the browser, in Worker secrets (`RAG_API_KEY`, optional `GITHUB_TOKEN`) on Cloudflare, and in repo secrets for the optional GitHub Action.

![ChapterMind RAG pipeline: Library save, outbox, chunking, POST /index, embedding with vector reuse, D1; question, POST /search, dense and BM25 search, weighted RRF, fenced prompt, answer with timestamps](docs/rag-pipeline.svg)

*Index and query path.* Each save goes to IndexedDB and a persisted outbox (retried with backoff). At send time the entry is cut into overview, chapter and transcript chunks (windows of up to 75 s / 1400 characters, 15 s overlap) and posted to `/index`. The Worker reuses the stored vector of every unchanged chunk, embeds the rest with `bge-base-en-v1.5` (768-d, stored as int8) and swaps the video's chunks in one D1 transaction. A question goes to `/search`. The Worker embeds it with the bge query prefix and runs dense cosine (floor 0.4, top 32) and FTS5 BM25 (top 32) at the same time. It fuses them with weighted RRF (0.65 / 0.35, k = 60), keeps at most 3 chunks per video and returns `topK` passages (default 10). There is no reranker. The extension fences each passage as untrusted data in the prompt and turns `[Title @ MM:SS]` citations in the answer into seek links.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/liviuxyz-ctrl/chaptermind/tree/main/cloudflare-rag)

- **Worker & Schema**: See [`cloudflare-rag/`](cloudflare-rag/README.md) (`wrangler.jsonc`, `migrations/`, timing-safe Bearer auth, `/health`, `/limits`, `/index`, `/search`, `/video/:id`, `/frame-artifact` preview).
- **Zero-Click GitHub Action**: Copy [`cloudflare-rag/kb-repo-sync.yml`](cloudflare-rag/kb-repo-sync.yml) into your KB repo so any push (even Obsidian edits) automatically updates your D1 index.
- **Graceful Fallback**: If your RAG node is offline or unconfigured, **Ask Your Library** automatically falls back to built-in local keyword search.
- **Snap frame (preview, off by default)**: turn it on in Settings, Search index, then use More, Snap frame on the Now tab. The current video frame (WebP, at most 1280 px wide) is sent to your own Worker's `POST /frame-artifact`, whose Workers AI vision model (`VISION_MODEL`, default `@cf/meta/llama-4-scout-17b-16e-instruct`) reads on-screen code, tables, diagrams or slides. Only the returned text is kept, on the video's Library entry, and indexed at the frame's timestamp so Ask the Library can cite it; the image is not stored by the extension or the Worker. When the frame cannot be read from the page (the browser blocks reading the picture, or a protected video draws black), the panel says so and offers two other ways in: **Screenshot the player** (a screenshot of the visible tab, cropped to the video; Chrome allows it only after you pick *ChapterMind: Snap frame (screenshot)* from the right-click menu on the page beside the player, which is what the `activeTab` permission is for) and **Paste image** (take your own screenshot, then paste, drop or choose it; it is saved at the current video time; also in More). Protected (DRM) videos are usually black in screenshots too; the panel reports that instead of sending a black frame.

---

## 📦 Installation (Chrome / Brave / Edge)

### Option A — Quick Install (Prebuilt ZIP from GitHub Releases)
1. Download the latest **`chaptermind-v*-chrome.zip`** from [**Releases**](https://github.com/liviuxyz-ctrl/chaptermind/releases/latest) and unzip it.
2. Open **`chrome://extensions`** (or **`brave://extensions`** / **`edge://extensions`**).
3. Enable **Developer mode** (top-right).
4. Click **Load unpacked** and select the unzipped folder.
5. Open any YouTube video and click the **ChapterMind** toolbar icon to open the Side Panel.

### Option B — Build from Source
1. **Clone & build `dist/`**:
   ```bash
   git clone https://github.com/liviuxyz-ctrl/chaptermind.git
   cd chaptermind
   npm install
   npm run build
   ```
2. Open **`chrome://extensions`** → **Developer mode** → **Load unpacked** → choose **`dist/`**.

---

## ⌨️ Keyboard Shortcuts (on YouTube)

| Shortcut | Action |
| :---: | :--- |
| `[` | Previous chapter *(restarts current chapter if > 3s in)* |
| `]` | Next chapter |
| `Alt + S` | Skip current SponsorBlock segment / jump to Highlight |
| `Alt + C` | Collapse or expand the in-page chapter strip |

---

## 🧪 Development & Verification

```bash
npm run typecheck   # Strict TypeScript check (tsc --noEmit)
npm run test        # Vitest unit test suite
npm run build       # esbuild bundler + PNG icon generator + manifest check
npm run check       # Runs typecheck (extension + Worker) + unit tests + build
npm run test:e2e:offline  # Playwright E2E against a mocked YouTube page (no network; runs in CI)
npm run test:e2e    # Playwright Chromium live YouTube + Side Panel E2E suite
```

### Project Layout
```text
chaptermind/
├── manifest.json                 # Chrome Extension Manifest V3 definition
├── cloudflare-rag/               # 1-Click Cloudflare Worker (D1 FTS5 + int8 + Workers AI) & KB Action template
├── docs/                         # Vector SVG diagrams & live screenshots
├── scripts/
│   ├── build.mjs                 # Bundles 5 entrypoints + generates icons into dist/
│   ├── e2e-offline.mjs           # Offline E2E: mocked YouTube page + Side Panel (CI)
│   └── e2e-test.mjs              # Live Chromium E2E test against YouTube & Side Panel
├── src/
│   ├── background/index.ts       # Service worker: SponsorBlock cache, headless queue, AI calls, RAG, Bridge, GitHub delta sync
│   ├── content/
│   │   ├── main-world.ts         # MAIN-world extractor (captionTracks, SPA chapters, 2026 transcript drawer fallback)
│   │   ├── youtube-content.ts    # Shadow DOM chapter strip, `+ CM` thumbnail buttons, `&cm_headless=1` capture, auto-skipper & toast
│   │   └── ai-bridge.ts          # Floating Bridge Pill on claude.ai, chatgpt.com, gemini.google.com
│   ├── shared/
│   │   ├── sponsorblock.ts       # SHA-256 prefix API client & transcript ad stripper
│   │   ├── transcript.ts         # JSON3 / XML parsers, cue merger & smart downsampler
│   │   ├── chapters.ts           # Description parser, source merger & adjacent chapter logic
│   │   ├── interests.ts          # Semantic "Don't Care" / "Care" matcher, `topicsAllow` un-ignore overrides & topic extractor
│   │   ├── youtube-url.ts        # Canonical YouTube video ID extractor (watch, shorts, youtu.be)
│   │   ├── prompts.ts            # Interest & category-aware analysis & KB Q&A prompts + JSON recovery parser
│   │   ├── ai-client.ts          # OpenRouter, DeepSeek, Gemini, OpenAI, Anthropic & Ollama client + retries
│   │   ├── openrouter.ts         # Free-model ranker, OAuth PKCE, separate free/paid daily budget guards
│   │   ├── chunker.ts            # Layer A/B contextual chunker, SHA-256 contentHash & scalar int8 quantization
│   │   ├── rag-client.ts         # Hybrid RAG HTTP client (/health, /limits, /index, /search, /video/:id)
│   │   ├── kb-storage.ts         # IndexedDB storage, hierarchical categories, tag counts, 30d Trash & Markdown exporter
│   │   ├── github-sync.ts        # Incremental delta push/fetch sync, full v2 profile & token validator
│   │   ├── settings-export.ts    # Separate non-sensitive & sensitive settings JSON export/import
│   │   ├── ask-video.ts          # "Ask this video": transcript windows, prompt & citation check
│   │   ├── ephemeral-analysis.ts # "Try without saving" session-only analyses
│   │   ├── watchlist.ts          # Local topic watchlist scoring for thumbnail badges
│   │   ├── digest.ts             # Weekly digest builder & Markdown renderer
│   │   ├── clip-collections.ts   # Named clip lists & Markdown export
│   │   ├── novelty-rag.ts        # Novelty check through the search index (local fallback in novelty.ts)
│   │   ├── logs.ts               # Live Activity Logs ring buffer
│   │   └── types.ts              # Shared TypeScript interfaces, defaults & secret redaction
│   └── sidepanel/                # 5-tab Side Panel UI (Now, Transcript, Library, Settings, Limits)
└── tests/                        # Vitest unit tests (1018 tests across 72 files)
```

---

## 🔒 Privacy, Security & Credits
- **SponsorBlock Privacy**: Uses SHA-256 4-char prefixes (`usePrivacyPrefix`) by default so the SponsorBlock server never sees the exact video ID you're watching. Powered by [ajayyy/SponsorBlock](https://github.com/ajayyy/SponsorBlock).
- **Local-First & Redacted Secrets**: API keys, per-provider keys, and GitHub tokens stay in `chrome.storage.local` and are **redacted before ever reaching content scripts** on YouTube tabs. Gemini keys are sent via `x-goog-api-key` header (never in URLs), error messages are scrubbed of keys, and provider `fetch` calls use `credentials: 'omit'`. The one exception is the optional RAG Worker client, which sends `credentials: 'include'` so a Cloudflare Access session can be reused.
- **Strict Message & URL Boundaries**: The background service worker rejects privileged runtime messages from web-page content scripts, enforces strict extension CSP (`script-src 'self'; object-src 'none'; base-uri 'none'`), and requires `https://` for custom endpoints (plain `http://` only for `localhost`).
- **License**: [MIT](LICENSE)
