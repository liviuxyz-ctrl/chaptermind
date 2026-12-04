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
