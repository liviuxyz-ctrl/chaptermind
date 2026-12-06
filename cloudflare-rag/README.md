# ChapterMind Cloudflare RAG Worker ($0 Free Tier)

A zero-ops, always-on **Hybrid Semantic + Exact Keyword RAG** backend for ChapterMind running 100% on Cloudflare's free tier:
- **D1 SQLite** (`chunks` + `chunks_fts` FTS5 BM25 + scalar `int8` vectors)
- **Workers AI** (`@cf/baai/bge-base-en-v1.5`, 10,000 neurons/day free)
- **Reciprocal Rank Fusion (RRF)**: `0.65 × Dense Cosine + 0.35 × BM25` with hierarchical Category, Tag & Entity filters and a per-video diversity cap (max 3 chunks/video)
- **Timing-safe Bearer auth** (`RAG_API_KEY` secret)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/liviuxyz-ctrl/chaptermind/tree/main/cloudflare-rag)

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

Then open **ChapterMind → Settings → Semantic RAG (Cloudflare / Remote)**, paste your Worker URL (`https://chaptermind-rag.<your-subdomain>.workers.dev`) and `RAG_API_KEY`, click **Test RAG**, and hit **Index Library**.

## Zero-Click GitHub Action (Auto-Sync on Push)
Copy [`kb-repo-sync.yml`](kb-repo-sync.yml) into `.github/workflows/sync-rag.yml` inside your GitHub Knowledge Base repo and add `RAG_ENDPOINT_URL` + `RAG_API_KEY` as repo secrets. Every push (including Obsidian edits) automatically updates your D1 index.

## Configuration, limits and security

Optional `vars` in `wrangler.jsonc`:

| Var | Default | Notes |
|---|---|---|
| `EMBEDDING_MODEL` | `@cf/baai/bge-base-en-v1.5` (768 d) | Must be one of `@cf/baai/bge-small-en-v1.5` (384), `bge-base-en-v1.5` (768), `bge-large-en-v1.5` (1024). Anything else returns 500. Changing it requires a re-index: search only reads rows whose `dims` match the model (see `staleDimChunkCount` in `/health`). |
| `ALLOWED_ORIGINS` | empty | Comma-separated exact origins that get CORS headers in addition to `chrome-extension://<id>`. `*` is ignored. Requests from any other `Origin` get 403. Requests without an `Origin` (curl, GitHub Actions) are unaffected. |
| `MIN_DENSE_SIMILARITY` | `0.4` | Dense candidates below this cosine are dropped, so off-topic questions return no hits and the extension falls back to local search. Calibrate against your library. |

Behaviour:
- Queries are embedded with the bge retrieval prefix (`Represent this sentence for searching relevant passages: `); indexed passages are not.
- A client-supplied `embeddingModel` must equal the server model (400 otherwise). Vectors whose dimension does not match the model are rejected on write (400) and ignored on search; a `queryVector` of the wrong size is a 400.
- Category / tag / entity filters apply to both the dense and the BM25 branch. FTS input is sanitised (operators and quotes removed, every token quoted).
- `topK` is clamped to 1..50 (default 10). `/search` scores on `id, video_id, vec_int8` only and loads text for the final hits.
- Size caps: 10 MB body for `/index` and `/sync/push`, 64 KB for `/search`, 1000 chunks per video, 16,000 characters per chunk `text` / `embedText`, 25 entries per `/sync/push`, 2000 characters per query (longer queries are truncated). Over-limit requests get 413.
- Unexpected errors return `{ ok: false, error: "Internal error", requestId }`; details are written to the Worker log with the same `requestId`.

- Re-indexing a video is all-or-nothing: the delete, every chunk insert and the `video_meta` update run in one `db.batch`, which D1 executes as one transaction. If anything fails, the previous chunks stay searchable and the next attempt re-indexes.
- Chunk ids must start with `<videoId>:` (400 otherwise).
- When a video is re-indexed, a chunk whose embedding input (model + `embedText`, first 2000 characters) is unchanged keeps its stored vector; only new or changed chunks are sent to Workers AI. Client-supplied vectors are never reused.
- `chunks_fts` is a contentless FTS5 table maintained by triggers on `chunks`, so deleting or replacing chunks (including by hand in the D1 console) always updates keyword search.
- `GET /sync/pull` without parameters (or with `?since=`) returns every entry newest-first, as before. With `?limit=N` (1..500) it pages in ascending `(updated_at, video_id)` order and returns `nextCursor`; pass it back as `?cursor=` until it is `null`.
- A failed server-side GitHub backup step is logged (`GitHub backup failed: ...`) instead of being dropped silently.

Tests for the Worker live in the repo root (`tests/worker-*.test.ts`) and run with `npx vitest run`. The handler tests apply every file in `migrations/` in order to an in-memory SQLite (`node:sqlite`).

## Schema migrations

The schema lives in numbered files under [`migrations/`](migrations/), configured with `"migrations_dir": "migrations"` in `wrangler.jsonc`. Wrangler records applied files in the `d1_migrations` table of the database and only applies the ones not listed there.

| File | Change |
|---|---|
| `0001_init.sql` | The original schema (what `schema.sql` used to create). |
| `0002_chunk_seq_embed_key_fts_triggers.sql` | Rebuilds `chunks` with a stable `seq INTEGER PRIMARY KEY` and an `embed_key` column; replaces `chunks_fts` with a contentless FTS5 table keyed by `seq` and kept in sync by triggers; repopulates it from `chunks`. Existing chunks are kept. |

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

After the upgrade, chunks indexed before `0002` have no `embed_key`; each video is embedded once more the next time it is re-indexed, and vectors are reused from then on.
