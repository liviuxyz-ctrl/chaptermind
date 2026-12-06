# ChapterMind review — 2026-12-06

A read-only review of the extension (`src/`), the Cloudflare RAG Worker (`cloudflare-rag/`), the UI, and the v0.4 spec, at commit `b21496f`. No source file was changed; everything produced by the review is in this folder.

## Files

| File | What it is |
| --- | --- |
| [01-review-report.md](01-review-report.md) | Findings by area (architecture, code quality, security, RAG, UI/UX, spec gap), each with severity, `file:line`, and a fix |
| [ui-before-after.html](ui-before-after.html) | Seven screens, current next to proposed, with numbered notes. Self-contained; open it in a browser |
| [02-architecture.md](02-architecture.md) | Current and proposed architecture diagrams (Mermaid) and the twelve proposed changes |
| [03-roadmap.md](03-roadmap.md) | Prioritised roadmap with effort, the keep / drop list from the earlier design notes, and five feature ideas |

## Summary

**The extension is in better shape than its size suggests.** Types are strict and pass, 85 unit tests pass, the side panel never touches the network or storage, messages are sender-checked, rendering is DOM-safe, and secrets are redacted before they reach content scripts.

**Four things need attention first:**

1. **Rotate two credentials.** The RAG key and a Cloudflare Access service token are in plaintext in `.local-cf-rag-import.json` (gitignored, never committed) and in local development-tool logs outside the repo. (S-1)
2. **The Library and the search index drift apart.** Permanently deleted videos stay searchable, trashed videos are re-indexed by the GitHub Action, and several edit paths never re-index. (R-1, R-2, R-7)
3. **The code still implements the plan model the spec rejects.** `keep / fast 1.75x / skip` with auto-seek is live and tested; `focus / normal / suggest_skip` does not exist. Of the spec's five phases, only Phase 1 is largely shipped. (G-1, report §6)
4. **Search reads the whole chunk table on every query.** It works at today's size and will not at a few hundred videos. (R-3)

**Counts.** 102 numbered findings: 16 high, 64 medium (including low-med), 22 low. By area: architecture 8, code quality 10, security 15, RAG 24, UI/UX 30, spec gap 15. Report §6.2–6.3 also lists features the spec does not cover and eleven inconsistencies.

## How the review was done

- The review covered five areas (design history, extension code, RAG pipeline, UI/UX, spec gap); every finding cites `file:line`.
- The high-severity findings and a sample of the rest were then checked a second time against the source. All held.
- `npx tsc --noEmit` and `npx vitest run` were run and pass. The build, the e2e script and the live Worker were not run.

## Limits

- Cloudflare platform limits (CPU time, D1 daily reads, batch sizes, bge token cap) are quoted from memory and marked "verify" in the report.
- The deployed Worker and the Cloudflare Access configuration were not inspected; findings about them come from the repo and the earlier design notes.
- The "current" side of the UI mock is rebuilt from source, not captured from a running extension. The two PNGs in `docs/` are out of date and were not used as the reference.
- The mock is static. The earlier mock (`docs/specs/v0.4-ui-mocks.html`) was clickable; if a clickable version is wanted, it is a follow-up.
- Three side discussions referenced from the design notes were not reviewed.
