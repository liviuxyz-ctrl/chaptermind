# Notes for agents

## Mock UI ideas before building them

Use the mock tool when someone wants to see a side panel change, or when a design needs approval. It runs the real side panel on sample data, so nothing in `src/` has to change.

1. Write the idea in `mocks/ideas/<name>.ts`, with one variant per version, and list it in `mocks/ideas/index.ts`. A variant's `mount()` edits the rendered panel.
2. Run `npm run mock` in the background and share `http://127.0.0.1:4173`. Set `PORT` if that port is taken.
3. Run `npm run mock:shot -- <folder outside the repo>` and look at the screenshots yourself. It fails if the panel throws an error. It needs Chromium: `npx playwright-core install chromium`.
4. Wait for approval before changing `src/`. Say which numbers in the mock are invented.
5. Once the idea is built, delete its file and its entry. The mock then shows the real feature.

The page can switch video state, theme, size and width. It marks additions NEW and repeats scrolls and clicks across versions.

- Sample data is in `mocks/sample-data.ts`. Keep it invented: no real accounts, keys or videos.
- Fake replies to panel messages are in `mocks/chrome-mock.ts`. Add a case there when a feature needs a new message.
- A mock shows the interface only. It does not replace `npm run check` or `npm run test:e2e:offline`.
