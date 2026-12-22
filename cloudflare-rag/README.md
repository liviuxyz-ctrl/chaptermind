# ChapterMind search index

This optional Cloudflare Worker adds passage search to [ChapterMind](../README.md). Ask can already search saved videos by keyword in the browser. Deploy the Worker if you want to retrieve passages by meaning as well. You operate the endpoint, D1 database and Workers AI binding in your own account. Check your account’s allowances before indexing a large Library. Storage, requests and model usage can incur charges.

[Setup](#setup) · [Ranking](#how-search-works) · [Connections](../docs/rag-architecture.svg) · [Index and query diagram](../docs/rag-pipeline.svg)

## Setup

For a new deployment, start at the repository root with Node.js, npm and a Cloudflare account. For an existing database, see [upgrades](#upgrades).

```sh
cd cloudflare-rag
npm install
npx wrangler login
npx wrangler d1 create chaptermind-rag-db
```

Replace the placeholder `database_id` in your local [wrangler.jsonc](wrangler.jsonc) with the returned ID. Keep the `DB` and `AI` bindings. In the same directory, run the following commands. Enter a new secret when Wrangler prompts and keep it for the extension.

```sh
npm run db:init:remote
npx wrangler secret put RAG_API_KEY
npm run deploy
```

1. In **Settings → Search index**, enter the deployed **Worker URL** and the same **API key (Bearer secret)**. If you placed Cloudflare Access in front of the Worker, configure the optional Access credentials as needed.
2. Enable **Use the search index for Ask**. Review **Index newly analyzed or edited videos automatically**, which is on by default. Click **Save**, allow the host and run **Test**.
3. Choose **Index Library** for existing videos. Check job progress in **Library** and test again. Look for indexed chunks. A count of zero synced videos is possible when you use indexing alone.
4. Configure an answer model under **Settings → AI engine**. Ask a question with **Library → Ask** or narrow it to a collection in **Studio → Ask Space**.

## What you send

- **Index Library** and background indexing send derived chunks to `POST /index`. These can include transcript text, summaries, frame text, saved notes, titles, video IDs, channel names, timestamps, categories and tags. D1 stores text and vectors. The Worker sends embedding inputs to Workers AI.
- **Ask** sends a question and any search filters to `POST /search`. The extension sends the question and selected evidence to the answer model or prepares a prompt for your chat tab. The Worker returns search results.
- **Library → Sync → Push to Cloudflare and index** also sends full entries, including Trash, plus topic and category settings to `POST /sync/push`. D1 keeps these for `GET /sync/pull`. This is separate from index maintenance. `DELETE /video/:id` removes chunks and index metadata only. It leaves synced entries, photos and backups in place.
- Requests use the Worker’s bearer secret and can include Access cookies or service token headers. Treat the key as access to the whole database. Spaces and stance preferences are extension-side filters.
- [Frame processing and photo storage](#frames-and-photos) are separate options.

## How search works

The [extension chunker](../src/shared/chunker.ts) builds overview, chapter, overlapping transcript and frame chunks when available. It adds context such as chapter titles to the text used for embedding. Automatic updates go through a [persisted queue](../src/shared/kb-rag-sync.ts). A retry reads the latest Library entry, so edits can supersede earlier work.

The [Worker](src/index.ts) skips unchanged videos based on the submitted content hash and model. The extension hashes selected fields and samples transcript cues, so a change to an unsampled cue alone can be missed. On reindex, the Worker reuses stored vectors for matching model and input within that video. It replaces the chunks and metadata in one D1 batch. Database triggers maintain the contentless FTS5 table.

For each query, `handleSearch` starts query embedding, vector loading and keyword search concurrently. Category (including children), tag and entity type filters apply to both rankings.

1. **Semantic search.** Workers AI embeds the prefixed question. [rankDense](src/lib.ts) scans matching D1 rows of the configured dimension, computes cosine similarity on quantized `int8` vectors and drops scores below the floor. Search work grows with the filtered row count. There is no separate vector index.
2. **Keyword search.** FTS5 ranks by BM25. The Worker removes stopwords and quotes up to 12 distinct tokens joined by OR. If FTS fails or there are no searchable tokens, dense results can still be returned. If query embedding fails, the request fails too.
3. **Weighted reciprocal rank fusion.** Each list supplies up to 32 candidates. [fuseRrf](src/lib.ts) uses one-based positions. A chunk absent from one list gets zero from that list.

```text
0.65 / (60 + denseRank)
+ 0.35 / (60 + keywordRank)
```

The Worker takes the best combined ranks, with a fixed maximum of three chunks per video. Clients can set `topK` (default 10, range 1–50) but cannot raise that cap. Text and metadata are fetched for the selected IDs. No matches yield an empty `hits` array.

The [API answer path](../src/background/handlers/rag.ts) requests 12 results, filters by Space when selected, applies [stance weights](../src/shared/spaces.ts) and uses up to 10 passages. The [prompt](../src/shared/rag-client.ts) marks passages as untrusted text and asks for title and time citations. If **Use the search index for Ask** is off, search fails or no usable hits remain, the extension uses up to six [local matches](../src/shared/kb-storage.ts) or the first five eligible entries if nothing matches. This can include material outside the query filters. A model is still needed for the answer.

The [web tab path](../src/background/handlers/bridge.ts) requests 10 results and skips that Space and stance reranking. Marking a video **Low Signal** stops the extension chunker from producing new chunks for it. It does not erase previously indexed passages.

[Ranking tests](../tests/worker-lib.test.ts) exercise fusion and the cap. [Handler tests](../tests/worker-handler.test.ts) use SQLite to exercise filters, reuse and rollback. Neither measures retrieval relevance or factual accuracy.

## GitHub integration

Use [the extension’s GitHub backup](../README.md#reference) to save files directly. The Worker can also queue a server-side backup when a single push request both changes entries and requests backup. The [bulk sync job](../src/background/services/bulk-jobs.ts) sends its backup flag in a final request with no entries, so use **Push to GitHub** separately.

For indexing from a backup repository, copy [kb-repo-sync.yml](kb-repo-sync.yml) to `.github/workflows/sync-rag.yml` there and set repository secrets `RAG_ENDPOINT_URL` and `RAG_API_KEY`. It runs manually or on pushes to `main` touching the configured videos, notes or index paths. It reads existing video JSON using its own chunker. Editing Markdown can trigger the job but does not feed that text into the index. Deleted files do not remove indexed videos.

## Configuration, limits and security

Set optional variables in [wrangler.jsonc](wrangler.jsonc).

- `EMBEDDING_MODEL` defaults to `@cf/baai/bge-base-en-v1.5` (768 dimensions). The small and large variants use 384 and 1,024 dimensions. See the [allowlist](src/lib.ts). Reindex after changing models. Check `staleDimChunkCount` in `/health`. The dimension filter applies to dense results only.
- `MIN_DENSE_SIMILARITY` defaults to 0.4. Keyword hits can still qualify below this cosine floor.
- `ALLOWED_ORIGINS` adds comma-separated exact origins alongside Chrome extension origins. Wildcards are ignored. Other supplied origins get 403. Requests without an Origin header still need authentication.
- `VISION_MODEL` selects a Workers AI vision chat model for OCR. See the [adapter and default](src/frame-artifact.ts) for the expected image input format.

### Request limits

- Write bodies may be up to 10 MiB for `/index` and `/sync/push`. Allow up to 1,000 chunks per video and 25 entries per push. The Worker truncates each chunk’s `text` and `embedText` to 16,000 characters, and uses up to 2,000 characters for embedding.
- Video IDs must match `^[A-Za-z0-9_-]{4,32}$`. Chunk IDs must start with `<videoId>:`. Check `rejected` and `notIndexed` in push results. An entry with invalid chunks can sync without being indexed.
- Search bodies may be up to 64 KiB. Questions are truncated to 2,000 characters. Supplied vectors must match the model dimension and any supplied embedding model must match the server setting.
- `GET /sync/pull` returns entries newest first by default. With `?limit=N` (1–500), it pages in ascending update time and video ID order. Pass `nextCursor` as `?cursor=` until it is null.
- Unexpected failures return a request ID for matching the error in Worker logs. Check logs separately for background backup failures.

### Frames and photos

**Snap frame (preview)** starts off. **Photo Note** bypasses vision. For OCR or diagram capture, `POST /frame-artifact` takes a video ID, time, optional title and a WebP, PNG or JPEG data URL. The body limit is 2 MiB and the decoded image limit is 1,500,000 bytes. The handler passes the frame and title to Workers AI and returns structured text. A missing AI binding yields 503 and a model failure or unreadable reply yields 502. [Vision tests](../tests/worker-frame-artifact.test.ts) use a fake binding.

This endpoint does not write the image to D1. The [extension](../src/background/handlers/frame-artifact.ts) saves a browser copy and can send OCR text to a separate diagram model. Photo sync can also upload frames, including Photo Notes, to GitHub or R2. To use R2, create the bucket described in [wrangler.jsonc](wrangler.jsonc), enable the `FRAMES_BUCKET` binding and redeploy. The separate `/frame-image/:videoId/:artifactId` route supports PUT, GET and DELETE.

### Cloudflare usage in the Limits tab (optional)

`GET /limits` reports D1 size, Library and index counts, daily Workers AI calls and the GitHub core rate limit if a Worker token is set. The call counter is distinct from billable usage. For account-wide analytics, including other applications, configure both settings below.

1. In the dashboard, open **Account API tokens** → **Create Token** → **Custom token**, and give it one permission: **Account** · **Account Analytics** · **Read** ([how](https://developers.cloudflare.com/analytics/graphql-api/getting-started/authentication/api-token-auth/)).
2. `npx wrangler secret put CF_ANALYTICS_TOKEN` and paste the token.
3. Set `CF_ACCOUNT_ID` to your account ID ([where to find it](https://developers.cloudflare.com/fundamentals/account/find-account-and-zone-ids/)), as a var in `wrangler.jsonc` or in the dashboard, and deploy.

The Worker caches results for 60 seconds and times out each request after five seconds. Neuron data uses the [Cloudflare notebook example](https://github.com/cloudflare/notebook-examples/blob/ba52f8f689ef75dc215146c6c4b23e90878f518c/notebooks/compute_ai.py#L301-L317) as a reference. A failed analytics request leaves other measurements available.

## Schema migrations

Wrangler tracks applied [migrations](migrations/) in `d1_migrations`. The first creates the original schema, the second adds sequence keys, embedding reuse and FTS triggers, and the third adds daily AI call counts. From `cloudflare-rag/` use `npm run db:migrations:list:remote` to check pending changes or `npm run db:init:local` for local development.

## Upgrades

Back up D1 and pause sync during schema changes. The Worker needs migration 0002 for indexing and 0003 for the usage counter. Versions predating the FTS triggers can fail against the newer schema. For a database originally created with `schema.sql`, the [deployment script](scripts/deploy.mjs) can register the baseline before applying newer migrations.

For a database already managed by Wrangler, run these commands from the repository root.

```sh
cd cloudflare-rag
npm install
npm run db:migrations:list:remote
npm run db:init:remote
npm run deploy
```

Check **Test** in the extension and rerun any interrupted sync. For an authenticated health check from a shell with the URL and key set in the environment, use the following command.

```sh
curl -fsS "$RAG_ENDPOINT_URL/health" \
  -H "Authorization: Bearer $RAG_API_KEY"
```

### Worker credentials

Keep `RAG_API_KEY`, `GITHUB_TOKEN` and `CF_ANALYTICS_TOKEN` in Wrangler secrets. Only the first is required. For server-side GitHub backup, also set `GITHUB_REPO` and optionally `GITHUB_BRANCH` and `GITHUB_FOLDER` (defaults `main` and `knowledge-base`). See [GitHub integration](#github-integration).

## One-command deploy

For subsequent deployments, install the Worker dependencies and sign in to Wrangler as described in [Setup](#setup). From the repository root run the deployment script. Omit the smoke configuration for an empty index.

```sh
node cloudflare-rag/scripts/deploy.mjs \
  --smoke-config .local-cf-rag-import.json
```

The [script](scripts/deploy.mjs) checks the Wrangler login, builds with a dry run, then backs up D1 under `cloudflare-rag/backups/`. It verifies export row counts and writes a companion restore script that rebuilds FTS. Avoid writes during the backup. A database with no tables requires `--allow-empty`. The script lists migrations, asks for confirmation unless given `--yes`, applies migrations and deploys.

Use a gitignored JSON file with `ragEndpointUrl`, `ragApiKey` and, for Access, `ragCfAccessClientId` and `ragCfAccessClientSecret`. Set `smokeQuery` to a phrase in your Library. With this file, the script tests health and search before and after deployment, checks counts and dimensions, and expects a 401 for a wrong key. Review the printed restore commands if verification fails. Use `--dry-run` to inspect commands without executing them.

### Rotate the API key

```sh
script=cloudflare-rag/scripts
node "$script/rotate-rag-key.mjs" \
  .local-cf-rag-import.json
```

The [rotation script](scripts/rotate-rag-key.mjs) prepares a 32-byte key in a temporary JSON file, updates the Wrangler secret, then replaces the config file. Both files must be gitignored. If the final move fails, the new key is already active. The script identifies the temporary file containing it. Update **Settings → Search index** and other callers. Rotate Cloudflare Access service tokens separately.

### Local Worker checks

With the Worker dependencies installed, run these from the repository root. The [local verifier](test-local/verify-local.mjs) checks migrations, backup, restore and the local Worker runtime. The [deployment tests](test-local/deploy-dry-run.mjs) use a stub Worker and Wrangler.

```sh
checks=cloudflare-rag/test-local
node "$checks/verify-local.mjs"
node "$checks/deploy-dry-run.mjs"
```
