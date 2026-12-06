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

# 2. Apply the D1 schema (chunks + FTS5 + video_meta)
npm run db:init:remote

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

Tests for the Worker live in the repo root (`tests/worker-*.test.ts`) and run with `npx vitest run`.
