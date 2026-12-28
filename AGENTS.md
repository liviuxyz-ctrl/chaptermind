# Notes for agents

ChapterMind is a Chrome extension (Manifest V3, TypeScript) that adds chapters, skipping and a searchable Library to YouTube. Two optional Cloudflare Workers handle search and accounts. The [README](README.md) explains what it does for users.

## Working in Orca

We work in [Orca](https://github.com/stablyai/orca). Each task gets its own git worktree, and other agents may be working in the others right now.

**Pick the command.** Use `$ORCA_CLI_COMMAND` if it is set, otherwise `orca`. On Linux outside an Orca terminal use `orca-ide`, because plain `orca` can start the screen reader. Before your first Orca command, read the guide that matches the installed version:

```bash
orca skills get orca-cli
```

**Stay in your worktree.**

- Edit and run commands only in your own worktree. Leave the main checkout and other worktrees alone.
- All worktrees share one `git stash`. Set work aside with a WIP commit. Never run a bare `git stash pop`, `drop` or `clear`.
- A new worktree has no `node_modules` or `dist`. Run `npm ci` first.
- Ports are shared too. Run `orca ports --json` to see what is running, and stop only servers you started.

**Common jobs.**

| Job | Command |
| --- | --- |
| See all worktrees | `orca worktree ps --json` |
| Start separate work | `orca worktree create --name <name> --no-parent --json` |
| Start related work | `orca worktree create --name <name> --parent-worktree active --json` |
| Update your card | `orca worktree set --worktree active --comment '<status>' --json` |
| Show a page to the user | `orca browser tab create --url <url> --json` |
| Check a page yourself | `orca browser snapshot --json` or `orca browser screenshot --json` |
| Message another agent | `orca orchestration send --to <handle> --type question --subject '<topic>' --body '<text>' --json` |

- Update the card after a fix, a check, a handoff or a blocker.
- Never type into another agent's terminal or answer its permission prompts.
- Ask the user before removing a worktree, using `--force`, running `orca workspace cleanup` or publishing with `orca artifacts`.
- In an Orca chat, `ORCA_CHAT_SCRATCH_DIR` is set. Put screenshots and one-off pages there, not in the repo.

## Commands

| Command | What it does |
| --- | --- |
| `npm ci` | Install dependencies |
| `npm run check` | Both typechecks, unit tests and build. Run it before every push |
| `npm test -- tests/<name>.test.ts` | Run one test file |
| `npm run build` | Build the extension into `dist/` |
| `npm run test:e2e:offline` | Test the built `dist/` in Chromium. Build first |
| `npm run mock` | Open the side panel on sample data |

The browser commands need Chromium: `npx playwright-core install chromium`. To try a build in Chrome, reload the unpacked `dist/` extension, then refresh open YouTube tabs.

## Where things are

| Path | Contents |
| --- | --- |
| `src/background/` | Service worker: `router.ts`, message `handlers/`, and `services/` for analysis, AI calls, queue and sync |
| `src/content/` | YouTube page: caption reading in `main-world/`, player controls in `hud/`, skipping and speed in `playback/` |
| `src/sidepanel/` | Side panel: `tabs/`, `components/`, `strings.ts`, `sidepanel.css` |
| `src/studio/` | The full-page Studio |
| `src/shared/` | Logic used by several parts. Put testable logic here |
| `cloudflare-rag/`, `cloudflare-auth/` | Search Worker and account Worker |
| `mocks/` | Mock tool |
| `tests/` | Vitest tests |

`docs/review/` and `docs/specs/` describe old versions. Trust the code over them.

## Code rules

- **Messages:** add the type to `RuntimeMessage` in `src/shared/types.ts` and one handler in `src/background/handlers/`. A missing or duplicate handler fails the typecheck. If a content script sends it, also allow it in `src/shared/sender-policy.ts`.
- **Settings:** add the default in `src/shared/types.ts` and check how `src/background/services/settings-store.ts` loads and saves it.
- **Library entries:** a new field also affects sync, export and import checks. Keep browser-only data in its own `chrome.storage.local` key.
- **Analyzing again:** never lose the user's notes, bookmarks, cards or progress.
- **Prompts:** titles, captions and web text are untrusted. Wrap them in `fenceUntrusted()`, and validate the model's reply before saving it.
- **Secrets:** never log, export or commit API keys and tokens.
- **Text:** side panel wording goes in `src/sidepanel/strings.ts`. Say Library, not "KB".
- **Styling:** use the CSS variables in `sidepanel.css`, and check both dark and light themes.
- **Large files:** `now.ts`, `library.ts`, `settings.ts` and `studio.ts` are already very long. Put new interface parts in `src/sidepanel/components/`.
- **Tests:** add one for each behavior change or bug fix. Tests must not use the network or real accounts.

## Mock UI ideas before building them

Use the mock tool when someone wants to see a side panel change, or when a design needs approval. It runs the real side panel on sample data, so nothing in `src/` has to change.

1. Write the idea in `mocks/ideas/<name>.ts`, with one variant per version, and list it in `mocks/ideas/index.ts`. A variant's `mount()` edits the rendered panel.
2. Run `npm run mock` in the background and open `http://127.0.0.1:4173` in an Orca browser tab for the user. Set `PORT` if another worktree has that port.
3. Run `npm run mock:shot -- <folder outside the repo>` and look at the screenshots yourself. It fails if the panel throws an error.
4. Wait for approval before changing `src/`. Say which numbers in the mock are invented.
5. Once the idea is built, delete its file and its entry. The mock then shows the real feature.

The page can switch video state, theme, size and width. It marks additions NEW and repeats scrolls and clicks across versions.

- Sample data is in `mocks/sample-data.ts`. Keep it invented: no real accounts, keys or videos.
- Fake replies to panel messages are in `mocks/chrome-mock.ts`. Add a case there when a feature needs a new message.
- A mock shows the interface only. It does not replace `npm run check` or `npm run test:e2e:offline`.

## Git and pull requests

- Never commit to `main`. Use a branch such as `feature/<topic>` or `fix/<topic>`.
- Write commit titles as plain sentences that say what changed: "Keep GitHub approval alive across transient session checks".
- Commit, push, open a PR or merge only when the user asks. When work is finished, end by asking whether to open a PR.
- In the PR, say what changed, what you tested and what you did not test.
- Merge with a merge commit once all checks pass. For stacked PRs, merge the lower one first, then point the next at `main`.
- Pushing a `v*` tag publishes a release. Do it only when asked. The tag must match the version in `manifest.json`.
