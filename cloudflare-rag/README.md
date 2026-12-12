# ChapterMind Cloudflare RAG Worker ($0 Free Tier)

A zero-ops, always-on **Hybrid Semantic + Exact Keyword RAG** backend for ChapterMind running 100% on Cloudflare's free tier:
- **D1 SQLite** (`chunks` + `chunks_fts` FTS5 BM25 + scalar `int8` vectors)
- **Workers AI** (`@cf/baai/bge-base-en-v1.5`, 10,000 neurons/day free)
- **Reciprocal Rank Fusion (RRF)**: `0.65 × Dense Cosine + 0.35 × BM25` with hierarchical Category, Tag & Entity filters and a per-video diversity cap (max 3 chunks/video)
- **Timing-safe Bearer auth** for the personal owner (`RAG_API_KEY` secret) or [read-only Space membership](MEMBERSHIP.md)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/liviuxyz-ctrl/chaptermind/tree/main/cloudflare-rag)

Diagrams drawn from the current code: [architecture and trust boundaries](../docs/rag-architecture.svg) (who calls the Worker, with which credential, where each secret lives) and [index and query pipeline](../docs/rag-pipeline.svg) (chunking, `/index` with vector reuse, `/search` with dense + BM25 and weighted RRF).

## Quick Deploy (CLI — 2 minutes)

```bash
cd cloudflare-rag
npm install

# 1. Create the free D1 database (copy the returned database_id into wrangler.jsonc)
npx wrangler d1 create chaptermind-rag-db

# 2. Apply the D1 migrations in migrations/ (chunks + FTS5 + video_meta + sync tables)
npm run db:init:remote   # = wrangler d1 migrations apply chaptermind-rag-db --remote

# 3. Set a strong secret API key for ChapterMind
npx wrangler secret put RAG_API_KEY

# 4. Deploy!
npm run deploy
```

Then open **ChapterMind → Settings → Search index**, paste your Worker URL (`https://chaptermind-rag.<your-subdomain>.workers.dev`) and `RAG_API_KEY`, click **Test**, and hit **Index Library**.

## Zero-Click GitHub Action (Auto-Sync on Push)
Copy [`kb-repo-sync.yml`](kb-repo-sync.yml) into `.github/workflows/sync-rag.yml` inside your GitHub Knowledge Base repo and add `RAG_ENDPOINT_URL` + `RAG_API_KEY` as repo secrets. Every push (including Obsidian edits) automatically updates your D1 index.

## Configuration, limits and security

For [Ask Space](../docs/specs/discovery/CM-117.md), anonymous `GET /search/space-v1` returns only a static capability marker. The matching POST requires the existing bearer key. The caller supplies eligible video IDs for ranking. Anyone holding that key still has Library-wide access.

Optional `vars` in `wrangler.jsonc`:

| Var | Default | Notes |
|---|---|---|
| `EMBEDDING_MODEL` | `@cf/baai/bge-base-en-v1.5` (768 d) | Must be one of `@cf/baai/bge-small-en-v1.5` (384), `bge-base-en-v1.5` (768), `bge-large-en-v1.5` (1024). Anything else returns 500. Changing it requires a re-index: search only reads rows whose `dims` match the model (see `staleDimChunkCount` in `/health`). |
| `ALLOWED_ORIGINS` | empty | Comma-separated exact origins that get CORS headers in addition to `chrome-extension://<id>`. `*` is ignored. Requests from any other `Origin` get 403. Requests without an `Origin` (curl, GitHub Actions) are unaffected. |
| `MIN_DENSE_SIMILARITY` | `0.4` | Dense candidates below this cosine are dropped, so off-topic questions return no hits and the extension falls back to local search. Calibrate against your library. |
| `VISION_MODEL` | `@cf/meta/llama-4-scout-17b-16e-instruct` | Workers AI vision model for `POST /frame-artifact` (preview). Must look like `@cf/<org>/<model>`; anything else returns 500. The call is written for chat models that take `messages` with an `image_url` data-URL part (the shape `@cloudflare/workers-types` gives Llama 4 Scout and Llama 3.2 11B Vision). |

Behaviour:
- Queries are embedded with the bge retrieval prefix (`Represent this sentence for searching relevant passages: `); indexed passages are not.
- A client-supplied `embeddingModel` must equal the server model (400 otherwise). Vectors whose dimension does not match the model are rejected on write (400) and ignored on search; a `queryVector` of the wrong size is a 400.
- Category / tag / entity filters apply to both the dense and the BM25 branch. FTS input is sanitised (operators and quotes removed, every token quoted).
- `topK` is clamped to 1..50 (default 10). `/search` scores on `id, video_id, vec_int8` only and loads text for the final hits.
- Size caps: 10 MB body for `/index` and `/sync/push`, 64 KB for `/search`, 1000 chunks per video, 16,000 characters per chunk `text` / `embedText`, 25 entries per `/sync/push`, 2000 characters per query (longer queries are truncated). Over-limit requests get 413.
- Unexpected errors return `{ ok: false, error: "Internal error", requestId }`; details are written to the Worker log with the same `requestId`.

- Re-indexing a video is all-or-nothing: the delete, every chunk insert and the `video_meta` update run in one `db.batch`, which D1 executes as one transaction. If anything fails, the previous chunks stay searchable and the next attempt re-indexes.
- Chunk ids must start with `<videoId>:` (400 otherwise).
- One rule for video ids everywhere: `^[A-Za-z0-9_-]{4,32}$`. `/index` answers 400 for any other id; `/sync/push` stores and indexes the rest of the batch and lists such entries in `rejected` (`[{ videoId, error }]`); `DELETE /video/:id` answers 404. So every video that can be indexed can also be deleted, and ids never put `..`, `/` or quotes into GitHub backup paths or Markdown front matter.
- When a video is re-indexed, a chunk whose embedding input (model + `embedText`, first 2000 characters) is unchanged keeps its stored vector; only new or changed chunks are sent to Workers AI. Client-supplied vectors are never reused.
- `chunks_fts` is a contentless FTS5 table maintained by triggers on `chunks`, so deleting or replacing chunks (including by hand in the D1 console) always updates keyword search.
- `GET /sync/pull` without parameters (or with `?since=`) returns every entry newest-first, as before. With `?limit=N` (1..500) it pages in ascending `(updated_at, video_id)` order and returns `nextCursor`; pass it back as `?cursor=` until it is `null`.
- A failed server-side GitHub backup step is logged (`GitHub backup failed: ...`) instead of being dropped silently.
- `GET /limits` (same Bearer auth) feeds the extension's Limits tab with what the Worker can measure: the D1 database size (`meta.size_after`), video / chunk / Library entry counts, today's number of Workers AI calls made by this Worker (table `ai_usage_daily`, migration `0003`; one upsert per request that called the model, never failing the request), and the GitHub `core` rate limit of `GITHUB_TOKEN` when it is set (the token is never returned). Workers AI does not report neurons to the binding, and daily request / row quotas are account-wide, so none of these are reported unless Cloudflare analytics is turned on (below). A Worker deployed before this route answers 404 and the extension asks for a redeploy.

### Cloudflare usage in the Limits tab (optional)

With two extra settings, `GET /limits` also reports today's (UTC) **Workers AI neurons**, **Worker requests** and **D1 rows read / written** for the whole account, read from the [GraphQL Analytics API](https://developers.cloudflare.com/analytics/graphql-api/), and the Limits tab shows them as meters against the Free allowance.

1. In the dashboard, open **Account API tokens** → **Create Token** → **Custom token**, and give it one permission: **Account** · **Account Analytics** · **Read** ([how](https://developers.cloudflare.com/analytics/graphql-api/getting-started/authentication/api-token-auth/)).
2. `npx wrangler secret put CF_ANALYTICS_TOKEN` and paste the token.
3. Set `CF_ACCOUNT_ID` to your account ID ([where to find it](https://developers.cloudflare.com/fundamentals/account/find-account-and-zone-ids/)), as a var in `wrangler.jsonc` or in the dashboard, and deploy.

Answers are cached in the Worker for 60 s (the API allows 300 queries per 5 minutes per token), and each call times out after 5 s. If a call fails, `/limits` still answers and the affected rows read "Cloudflare analytics unavailable" with the HTTP status only. The token is never returned or logged. Without both settings the reply is unchanged.

**Workers AI neurons** come from the `aiInferenceAdaptiveGroups` dataset (`sum { totalNeurons }`). That dataset is not documented on developers.cloudflare.com; its names are taken from Cloudflare's [notebook-examples](https://github.com/cloudflare/notebook-examples/blob/ba52f8f689ef75dc215146c6c4b23e90878f518c/notebooks/compute_ai.py#L301-L317) repository. It is sent as a separate request, so if Cloudflare changes or removes it, only the neurons row falls back to "unavailable"; requests and D1 rows are unaffected.

### `POST /frame-artifact` (preview)

Used by the extension's Snap frame preview, which is off by default (Settings, Search index). Body: `{ videoId, timeSec, dataUrl, title? }`, where `dataUrl` is a base64 `image/webp`, `image/png` or `image/jpeg` data URL whose bytes must match that type. Limits: 2 MB body, 1.5 MB decoded image (413 above that, 415 for anything that is not one of those images). The Worker sends the image and a fenced copy of the title to `VISION_MODEL` through the `AI` binding, asks for one JSON object and reads it strictly (code fences stripped, unknown `kind` becomes `other`, text capped at 6000 and summary at 400 characters). Reply: `{ ok: true, kind: 'code' | 'table' | 'diagram' | 'slide' | 'other', text, summary, model }`. No `AI` binding: 503. Model error or an unreadable reply: 502. The image is not written to D1, logs or anywhere else; the extension keeps only the returned text on the video's Library entry, where it is indexed as a `frame` chunk at the frame's second.

The request shape has only been checked against the type definitions and with a fake binding in `tests/worker-frame-artifact.test.ts`, not against the live Workers AI service.

Tests for the Worker live in the repo root (`tests/worker-*.test.ts`) and run with `npx vitest run`. The handler tests apply every file in `migrations/` in order to an in-memory SQLite (`node:sqlite`).

## Schema migrations

The schema lives in numbered files under [`migrations/`](migrations/), configured with `"migrations_dir": "migrations"` in `wrangler.jsonc`. Wrangler records applied files in the `d1_migrations` table of the database and only applies the ones not listed there.

| File | Change |
|---|---|
| `0001_init.sql` | The original schema (what `schema.sql` used to create). |
| `0002_chunk_seq_embed_key_fts_triggers.sql` | Rebuilds `chunks` with a stable `seq INTEGER PRIMARY KEY` and an `embed_key` column; replaces `chunks_fts` with a contentless FTS5 table keyed by `seq` and kept in sync by triggers; repopulates it from `chunks`. Existing chunks are kept. |
| `0003_ai_usage_daily.sql` | Adds `ai_usage_daily` (UTC day, call count), the per-day counter of Workers AI calls shown in the extension's Limits tab. |

Commands (run from `cloudflare-rag/`):

```bash
npm run db:migrations:list:remote   # what is not applied yet
npm run db:init:remote              # apply pending migrations (wrangler d1 migrations apply chaptermind-rag-db --remote)
npm run db:init:local               # same against the local dev database
npx wrangler d1 migrations create chaptermind-rag-db <name>   # new empty numbered file
```

### Upgrading an existing database (created from the old `schema.sql`)

A database created with `wrangler d1 execute --file=schema.sql` already has everything in `0001_init.sql` but no `d1_migrations` table, so `migrations apply` would try to run `0001` first. It is written with `IF NOT EXISTS` and would succeed, but the safe path is to record `0001` as applied without running it, then apply the rest:

```bash
cd cloudflare-rag
# 1. Record 0001_init.sql as applied. Table layout and name format match what wrangler itself creates.
npx wrangler d1 execute chaptermind-rag-db --remote --command "CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL); INSERT OR IGNORE INTO d1_migrations (name) VALUES ('0001_init.sql');"

# 2. Check: only 0002_... (and later) should be listed as pending.
npm run db:migrations:list:remote

# 3. Apply the remaining migrations.
npm run db:init:remote
```

If a migration has to be undone, D1 Time Travel can restore the database to a point before it (see `npx wrangler d1 time-travel --help`).

## Deploying this change

This release changes the schema (migration `0002`) and the Worker code together. The new Worker needs `chunks.seq` / `chunks.embed_key` and the FTS triggers; the old Worker writes `chunks_fts` columns that no longer exist after `0002`. Run the two steps back to back, and avoid syncing from the extension in between (an `/index` or `/sync/push` that lands in the gap fails with a 500 without leaving a partly indexed video; run the sync again afterwards and it re-indexes).

```bash
cd cloudflare-rag
npm install

# Existing database created from schema.sql: do the "Upgrading an existing database" step 1 first.

npm run db:migrations:list:remote   # expect 0002_chunk_seq_embed_key_fts_triggers.sql pending
npm run db:init:remote              # wrangler d1 migrations apply chaptermind-rag-db --remote
npm run deploy                      # wrangler deploy

# Smoke test (needs the RAG_API_KEY value):
curl -s -H "Authorization: Bearer $RAG_API_KEY" https://chaptermind-rag.<your-subdomain>.workers.dev/health
```

Environment (unchanged by this release):

| Name | Kind | Required |
|---|---|---|
| `RAG_API_KEY` | secret (`npx wrangler secret put RAG_API_KEY`) | yes |
| `EMBEDDING_MODEL` | var | no (default `@cf/baai/bge-base-en-v1.5`) |
| `ALLOWED_ORIGINS` | var | no |
| `MIN_DENSE_SIMILARITY` | var | no (default `0.4`) |
| `GITHUB_TOKEN` | secret | only for server-side GitHub backup |
| `GITHUB_REPO`, `GITHUB_BRANCH`, `GITHUB_FOLDER` | vars | only for server-side GitHub backup (defaults `main`, `knowledge-base`) |
| `CF_ANALYTICS_TOKEN` | secret (`npx wrangler secret put CF_ANALYTICS_TOKEN`), permission Account Analytics Read | only for Cloudflare usage in the Limits tab |
| `CF_ACCOUNT_ID` | var | only for Cloudflare usage in the Limits tab (with `CF_ANALYTICS_TOKEN`) |

After the upgrade, chunks indexed before `0002` have no `embed_key`; each video is embedded once more the next time it is re-indexed, and vectors are reused from then on.

## One-command deploy

`scripts/deploy.mjs` runs the whole release from the repo root, printing each step and stopping at the first failure:

```bash
npx wrangler login                     # once; the script never logs in for you
node cloudflare-rag/scripts/deploy.mjs --smoke-config .local-cf-rag-import.json   # add --yes to skip the prompt
```

1. `wrangler whoami` must show a logged-in account (otherwise it prints `run: npx wrangler login`).
2. Build check: `wrangler deploy --dry-run --outdir <temp dir>` (compiles and bundles, uploads nothing). If the Worker does not build, the script stops before anything touches the database.
3. With `--smoke-config`: `/health` and one `/search` before the deploy (counts remembered).
4. Backup into `cloudflare-rag/backups/<timestamp>.sql` (gitignored), plus `<timestamp>.restore.sql`. A plain `wrangler d1 export` refuses databases that contain an FTS5 table, so the script exports the real tables with `--table` and rebuilds `chunks_fts`, the indexes and the triggers in the restore script. Before the export it counts the rows of every table (`SELECT count(*)`); the number of `INSERT` statements per table in the export must match, otherwise it stops (nothing changed yet; writes during the export cause this too, so just re-run). A database with no tables at all stops the deploy unless you pass `--allow-empty` (a brand-new database).
5. `wrangler d1 migrations list --remote`.
6. Confirmation prompt (unless `--yes`).
7. Records `0001_init.sql` as applied if the database came from the old `schema.sql` (no `d1_migrations` table), then `wrangler d1 migrations apply --remote`.
8. `wrangler deploy`.
9. With `--smoke-config`: `/health` counts must equal the "before" counts and report `expectedDims`, `/search` must return hits, a wrong key must get 401. It prints `SMOKE TEST: PASS` or `FAIL` with the restore commands (`wrangler d1 time-travel restore ... --timestamp=<before>`, `wrangler d1 execute --remote --file=backups/<timestamp>.restore.sql` when that file was written, and `wrangler rollback`).

The smoke config is a JSON file with `ragEndpointUrl`, `ragApiKey`, and `ragCfAccessClientId` / `ragCfAccessClientSecret` if the Worker is behind Cloudflare Access. Add `smokeQuery` with a phrase from your library if the default query finds nothing. The script never prints the URL, key or headers. `--dry-run` prints the wrangler commands without running them (no login needed).

Rotating the API key:

```bash
node cloudflare-rag/scripts/rotate-rag-key.mjs .local-cf-rag-import.json   # --dry-run to check first
```

It generates a new 32-byte key, writes it to `<name>.tmp.json` next to the file, sets it with `wrangler secret put RAG_API_KEY` (key piped on stdin, never shown) and then moves the temp file over the original, so the file's `ragApiKey` changes and the other fields stay. The file and its temp file must both be gitignored (`.local-*.json` covers both). If `secret put` fails, the temp file is deleted and nothing changed; if only the final move fails, the new key is already active and the script names the temp file that holds it. Then paste the new key from that file into the extension's Search index settings. The Cloudflare Access service token is not rotated by the script: create a new one in the Zero Trust dashboard (Access → Service Auth), paste its client id and secret into the same file and the same settings, then revoke the old token.

Local checks (no Cloudflare account needed): `node cloudflare-rag/test-local/verify-local.mjs` runs the migrations, a backup and restore of both the old and the migrated schema, and the Worker on wrangler's local runtime (workerd + local D1), and `node cloudflare-rag/test-local/deploy-dry-run.mjs` tests both scripts against local stubs (an HTTP stub Worker and a stub wrangler; `CHAPTERMIND_WRANGLER_BIN` points the scripts at the stub).
