<p align="center">
  <img src="docs/hero-banner.svg" width="900" alt="ChapterMind v1.12.0-alpha: Adaptive Spaces Studio, Stance-aware RAG, Local &amp; Tailscale AI nodes, 3-mode Snap, and Work Focus Mode">
</p>

<p align="center">
  A YouTube extension &amp; full-window Knowledge Studio that skips sponsors and fluff (while keeping good jokes), organizes videos into compartmentalized Spaces, routes tasks across cloud or local/Tailscale AI nodes, and answers questions from what you've watched — respecting your stance.
</p>

<p align="center">
  <a href="https://github.com/liviuxyz-ctrl/chaptermind/actions/workflows/release.yml"><img src="https://github.com/liviuxyz-ctrl/chaptermind/actions/workflows/release.yml/badge.svg?branch=main" alt="Build"></a>
  <a href="https://github.com/liviuxyz-ctrl/chaptermind/releases"><img src="https://img.shields.io/badge/version-1.12.0--alpha-10b981.svg" alt="Version 1.12.0-alpha"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="License: MIT"></a>
  <a href="manifest.json"><img src="https://img.shields.io/badge/manifest-v3-informational.svg" alt="Manifest V3"></a>
</p>

<p align="center">
  <img src="docs/screenshot-studio-dev.png" width="880" alt="ChapterMind Adaptive Spaces Studio: compartmentalized Spaces switcher, split Inbox and Brief reader, and My Opinion / Stance bar">
</p>

<table>
  <tr>
    <td align="center" width="50%"><img src="docs/screenshot-studio-mermaid.png" width="420" alt="Rules and Concepts cards with live offline Mermaid SVG pipeline preview and Code toggle"><br><sub><b>Live Mermaid SVG Preview</b> · CSP-safe offline rendering + AGENTS.md export</sub></td>
    <td align="center" width="50%"><img src="docs/screenshot-studio-routes.png" width="420" alt="Per-Task Multi-AI Routing Matrix and Local/Tailscale Custom AI Nodes with Ping and discovered models"><br><sub><b>Multi-AI Routing &amp; Tailscale Nodes</b> · Ping &amp; auto-discover models</sub></td>
  </tr>
  <tr>
    <td align="center" width="50%"><img src="docs/screenshot-studio-focus.png" width="420" alt="Work and Learning Focus Mode YouTube cleaner plus Smart Junk vs Personality filter keeping good jokes"><br><sub><b>Work Focus Mode &amp; Smart Junk</b> · Hide distractions, keep good jokes</sub></td>
    <td align="center" width="50%"><img src="docs/screenshot-studio-mindset.png" width="420" alt="Mindset and Speaking Simple Space hiding code and diagram clutter"><br><sub><b>Adaptive Complexity</b> · Simple Spaces hide Diagrams &amp; code clutter</sub></td>
  </tr>
</table>

<table>
  <tr>
    <td align="center" width="20%"><img src="docs/screenshot-snap-modes.png" width="160" alt="Now tab with 3-mode Snap picker: Photo Note (0 AI), Photo + OCR, and Vector Diagram / Mermaid"><br><sub><b>Now</b> · chapters, plan, 3-mode Snap</sub></td>
    <td align="center" width="20%"><img src="docs/screenshot-transcript.png" width="160" alt="Transcript tab: timestamped lines with search and copy"><br><sub><b>Transcript</b> · search, copy, seek</sub></td>
    <td align="center" width="20%"><img src="docs/screenshot-library.png" width="160" alt="Library tab: visual video cards, watch triage, Space &amp; Opinion controls"><br><sub><b>Library</b> · visual cards, Stance, Ask</sub></td>
    <td align="center" width="20%"><img src="docs/screenshot-settings-ai-engine.png" width="160" alt="Settings tab: AI engine provider cards and OpenRouter free request meter"><br><sub><b>Settings</b> · engine, sync, privacy</sub></td>
    <td align="center" width="20%"><img src="docs/screenshot-limits.png" width="160" alt="Limits tab: quota rows for the AI engine, GitHub and the Cloudflare Worker"><br><sub><b>Limits</b> · every quota you use</sub></td>
  </tr>
</table>

## What it does

- **Full-Window Adaptive Spaces Studio (`studio.html`)**: Launch from the Side Panel into compartmentalized Spaces — **Full** spaces (`Dev, Agents & Infra`: Rules, Code, Diagrams Vault, Mermaid SVG) and **Simple** spaces (`Finance & Business`, `Mindset & Speaking`: clean summaries & principles with zero code/diagram clutter).
- **My Opinion / Stance-Aware RAG**: Mark videos as **Adopt**, **Caveat**, **Disagree** (strictly counter-example — never promoted into a DO rule), or **Low Signal** (`0x` RAG weight), right from Studio or Side Panel Library cards.
- **Per-Task Multi-AI Routing & Local / Tailscale Nodes**: Assign separate models per task (`chapters`, `deepScan`, `visionOcr`, `diagramSvg`, `ragSynthesis`), add Ollama / LM Studio / Tailscale GPU boxes (`http://localhost:11434/v1`, `http://100.x.y.z:11434/v1`, `*.ts.net`), **Ping & auto-discover models**, and auto-fallback to cloud when a local box is asleep.
- **3-Mode Interactive Snap Picker (`Alt+V`)**: Capture slides right from the YouTube player strip or Side Panel as **Photo Note (0 AI · Local)** (works with no Worker/API key), **Photo + OCR (Vision)**, or **Vector Diagram / Mermaid** (via your dedicated SVG route).
- **Work / Learning Focus Mode (`Alt+W`) & Smart Junk Filter**: Opt-in YouTube recommendation cleaner (`Off` / `Soft` dim / `Strict` hide + 1-click `Peek`, Hide Shorts) plus granular Deep Scan rules that skip fake retention hooks and boilerplate while **keeping good jokes** by default.
- **Most Replayed Peaks, Hover Storyboard & Big Frame Preview**: Jump to crowd-replayed moments, auto-slow to `1.0x` during peaks (`Alt+F`), play a **Play Peaks** highlight reel, hover timestamps for storyboard frames without seeking, and auto-classify Spaces + knowledge cards during Analyze.
- **Skips sponsors & ignored topics** with SponsorBlock, Watch Anyway, and `Alt+Z` undo — and works without any API key via ChatGPT, Claude, or Gemini web tabs.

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

1. Download `chaptermind-v1.12.0-alpha-chrome.zip` from [Releases](https://github.com/liviuxyz-ctrl/chaptermind/releases) and unzip it, or build from source:
   ```bash
   git clone https://github.com/liviuxyz-ctrl/chaptermind.git && cd chaptermind
   npm ci && npm run build      # output in dist/
   ```
2. Open `chrome://extensions` (Chrome 116+, Edge, or `brave://extensions`) and turn on **Developer mode**.
3. Click **Load unpacked** → pick the unzipped folder or `dist/`.

## Setup

Sponsor skipping, YouTube chapters, transcripts, Work Focus Mode, and 0-AI Photo Notes work right away.

1. **AI engine** (Settings → AI engine): **Connect with OpenRouter** for free models, paste a DeepSeek / Gemini / OpenAI / Claude key, or add a local/Tailscale node in **Studio → AI Routes & Nodes**. No key? Use **More → Send to … tab**.
2. **Search index** (optional): deploy your own Cloudflare Worker ([guide](cloudflare-rag/README.md)), then enter its URL and key in Settings → Search index.
3. **GitHub backup** (optional): a repo plus a fine-grained token with Contents read/write, in Settings → Library and sync.

## Reference

<details>
<summary><b>AI engines &amp; Per-Task Routing</b></summary>

| Engine | You need |
| --- | --- |
| OpenRouter | **Connect with OpenRouter** or a key. Free models auto-picked; **Free models only** is on by default (with optional per-slot paid override for Diagram SVG). |
| DeepSeek | API key (`deepseek-chat` V3 and `deepseek-reasoner` R1) |
| Gemini | Google AI Studio key |
| OpenAI | API key |
| Claude | Anthropic API key |
| Local / Tailscale Nodes | OpenAI-compatible server (Ollama, LM Studio, vLLM) over `https://`, `http://localhost`, Tailscale (`http://100.64–127.x.x`, `*.ts.net`), or private LAN — with live **Ping & Models** discovery and automatic cloud fallback if asleep. |
| ChatGPT, Claude, Gemini web tab | Your signed-in tab. The Bridge Pill pastes the prompt and captures the reply. |

Each provider keeps its own key. Per-task slots (`chapters`, `deepScan`, `visionOcr` [vision-only], `diagramSvg`, `ragSynthesis`) are configured in **Studio → AI Routes & Nodes**.

</details>

<details>
<summary><b>Features by surface</b></summary>

**On YouTube**
- Chapter strip: prev/next, **Peak** jump, 3-mode **Snap** (`0-AI Note` / `OCR` / `Diagram SVG`), speed menu, auto-skip switch, `⊘` skip / `↩` un-skip.
- Sponsor, chapter, and Most Replayed peak marks on the progress bar.
- **Work / Learning Focus Mode (`Alt+W`)**: dims (`Soft`) or collapses with 1-click `Peek` (`Strict`) distracting homepage/sidebar cards & Shorts based on your active Space.
- **+ CM** on thumbnails, **Queue & Analyze (Headless)** on right-click, and local topic watchlist badges.

**Adaptive Spaces Studio (`studio.html`)**
- Left Spaces Switcher (`Alt+1..9` + `+ New Space`) with **Adaptive Complexity** (`FULL` vs `SIMPLE`).
- **Inbox & Brief**: Split/Grid view, keyboard triage (`W`/`D`/`T`), **My Opinion / Stance** bar (`Adopt` / `Caveat` / `Disagree` / `Low Signal` + `Save Counter-Rule`), extracted cards, and 1-click Markdown export (`AGENTS.md` / `SKILL.md` / `.md`).
- **Rules & Concepts / Theses / Principles**: live offline **Mermaid SVG Preview** (`Preview` | `Code` toggle).
- **Diagrams & Slides Vault** (`FULL` spaces): local snapped frame photos with `Vector SVG` ↔ `Original Frame` lightbox.
- **Ask Space**: scoped to active Space (or All Spaces), respecting your Stance ratings.
- **Work Mode & Junk** + **AI Routes & Nodes**, global `Ctrl+K` Command Palette, `?` shortcuts map, Dark/Light toggle.

**Side Panel (Now / Transcript / Library / Settings / Limits)**
- **Now**: Analyze (auto-Space + auto-Cards), pinned 3-mode **Snap** picker, Plan (`Focus 1.0x`, `Normal`, `Skip?`), Most Replayed peaks & **Play Peaks** reel, hover storyboard & clickable **Big Frame Preview**, Smart Pace / Silence boost / Crisp voice, Deep Scan (with optional save).
- **Transcript**: search, hide sponsors, follow playback, copy, `.txt`.
- **Library**: visual cards with thumbnails, duration, TL;DR preview, watch triage (`Want` / `Watched` / `TL;DR`), **Space** selector, **Opinion / Stance** pills, Ask, Queue, Weekly digest, Clip collections, Trash (30 days), GitHub & Worker sync.
- **Settings**: AI engine, routing summary link to Studio, skip topics, playback, sync, search index, privacy, export/import, theme.
- **Limits**: OpenRouter, GitHub API, D1 size, Workers AI calls/neurons, browser storage.

**Preview branch, not on `main`**: Vectorize dense store for the Worker (`preview/worker-v2-vectorize`, PR #7).

</details>

<details>
<summary><b>Keyboard shortcuts</b></summary>

**YouTube Player**

| Key | Action |
| --- | --- |
| `[` / `]` | Previous / next chapter |
| `Alt+V` | Quick-Snap current slide / frame |
| `Alt+W` | Toggle Work / Learning Focus Mode (`Off` ↔ `Strict`) |
| `Alt+F` | Toggle Focus `1.0x` slowdown on Most Replayed peaks |
| `Alt+S` | Skip the current sponsor/fluff segment, or jump to highlight |
| `Alt+Z` | Undo the last skip (works on YouTube and in the Side Panel) |
| `Alt+C` | Collapse or expand the chapter strip |

**Adaptive Spaces Studio**

| Key | Action |
| --- | --- |
| `Ctrl+K` | Command Palette (search videos, switch Spaces, jump views) |
| `Alt+1..9` | Switch active Space |
| `1` – `6` | Switch Studio view |
| `W` / `D` / `T` | Mark selected video as Want / Watched / TL;DR |
| `?` | Open Keyboard Shortcuts map |

</details>

<details>
<summary><b>Privacy and data</b></summary>

There is no ChapterMind server.

| Stored | Where |
| --- | --- |
| Library (videos, chapters, summaries, transcripts, cards, stances) | IndexedDB (`ChapterMindKB`) |
| Snapped frame thumbnails (local-only, never uploaded) | IndexedDB (`chaptermind_frame_thumbs_db`) |
| Spaces, settings, keys, tokens, queue, jobs, logs | `chrome.storage.local` |
| Unsaved analyses, pending web-tab tasks | `chrome.storage.session` |

| Sent to | What | When |
| --- | --- | --- |
| youtube.com | Page and caption requests | Always |
| SponsorBlock | A hash prefix of the video ID | SponsorBlock on (default) |
| Your AI engine / Local or Tailscale node | Transcript (sponsors removed by default), title, channel, your topics/Spaces, your question | Analyze, Plan, Ask, Deep Scan, Diagram SVG, auto-categorize |
| ChatGPT / Claude / Gemini tab | The same prompt | Only when you use a web tab |
| Your Cloudflare Worker | Library entries, transcript chunks, questions; one frame per Vision OCR Snap (not stored) | Only with the search index set up (0-AI Photo Notes never leave your browser) |
| Your GitHub repo | Library JSON and Markdown | Only with backup set up |

- Keys and tokens (including custom node API keys) are redacted before settings reach YouTube content scripts.
- AI and GitHub requests carry no cookies; Worker requests do, to reuse a Cloudflare Access sign-in.
- Custom AI node URLs require `https://`, or `http://` restricted to localhost, Tailscale (`100.64.0.0/10`, `*.ts.net`), or private LAN hosts. Public plaintext `http://` is always rejected.
- Settings export leaves out secrets unless you pick **Export with secrets**.

</details>

<details>
<summary><b>Permissions</b></summary>

| Permission | Why |
| --- | --- |
| `storage` | Spaces, settings, queue, jobs, logs |
| `sidePanel` | The side panel |
| `identity` | **Connect with OpenRouter** sign-in |
| `clipboardWrite` | Copy prompts, transcripts, Markdown exports, logs |
| `contextMenus` | **Queue & Analyze (Headless)**, and **Snap frame (screenshot)** while that preview is on |
| `activeTab` | Player screenshot for Snap frame, only when you pick that right-click item |
| `alarms` | Resume queued jobs, retry index uploads |
| `youtube.com` | Strip, transcript, playback, opt-in Focus Mode |
| `sponsor.ajay.app` | SponsorBlock |
| `api.github.com` | GitHub backup |
| `openrouter.ai`, `api.deepseek.com`, `generativelanguage.googleapis.com`, `api.openai.com`, `api.anthropic.com` | AI engines |
| `chatgpt.com`, `claude.ai`, `gemini.google.com` | The Bridge Pill in web tabs |
| Optional: `https://*/*`, `http://*/*`, `*.workers.dev`, localhost | Asked at runtime **only for the exact host** you configure for your Cloudflare Worker or Local / Tailscale AI node |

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
npm test                   # Vitest unit tests (1,088 tests)
npm run typecheck:worker   # Cloudflare Worker types
npm run test:e2e:offline   # dist/ in Chromium against mocked YouTube + Studio (30 steps)
npm run check              # typecheck + worker typecheck + unit tests + build
```

- `E2E_OUT_DIR=<dir>` saves e2e screenshots; the ones in `docs/` come from it.
- After a rebuild, reload the extension, then any open YouTube tab.
- CI runs on every pull request (`.github/workflows/ci.yml`).
- Release: push a tag equal to the manifest `version_name` (e.g. `v1.12.0-alpha`). `release.yml` builds, zips `dist/` with `SHA256SUMS.txt` and publishes a GitHub Release; `-` versions are pre-releases.

```text
src/background/   service worker: router, handlers, jobs, sync, limits
src/content/      YouTube scripts, Focus Mode, HUD strip, AI-site Bridge
src/sidepanel/    side panel and its five tabs
src/studio/       full-window Adaptive Spaces Studio (studio.html)
src/shared/       spaces, ai-routing, mermaid-mini, focus-filter, prompts, storage
cloudflare-rag/   optional search-index Worker and D1 migrations
scripts/          esbuild bundler and offline Chromium e2e suite
tests/            Vitest unit tests
```

</details>

<details>
<summary><b>Troubleshooting</b></summary>

| You see | Do this |
| --- | --- |
| "Reload the YouTube tab" | Reload the tab once (F5) after reloading the extension. |
| "No transcript is loaded for this video yet." | Press Refresh in the panel. The video may have no captions; skips still work. |
| Local / Tailscale node shows "Needs Access" | Click **Ping & Models** in Studio → AI Routes & Nodes and approve Chrome's single-host permission prompt. |
| **Needs redeploy** in Limits | Deploy the current [Worker](cloudflare-rag/README.md) and apply its migrations. |
| Cloudflare Access sign-in request | Add the Access client ID and secret in Settings → Search index. |
| **Grant access** banner | Click it: your Worker or custom AI URL needs a host permission. |
| "The AI provider is limiting requests" | Wait and retry, or pick another model. OpenRouter free limits reset at 00:00 UTC. |

</details>

## Licence

MIT — see [LICENSE](LICENSE).
