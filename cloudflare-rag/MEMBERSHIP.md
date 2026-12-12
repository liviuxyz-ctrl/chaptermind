# CM-158 · Read-only Space membership

This offline pilot adds a server-side boundary to the CM-117 Space search contract. An operator grants one principal one Space and an explicit set of indexed video IDs. The grant applies to the current indexed contents of each ID. Reusing an ID for different private content would also grant access to that content.

## Select the mode

- **Personal** applies only when both membership bindings are absent. Existing owner authentication and routes remain unchanged.
- **Members** requires both `RAG_ACCESS_MODE` set to `members-v1` and `RAG_MEMBERS_JSON` set to a private JSON string. The presence of either binding disables owner routing, even if the configuration is invalid. Leave the owner key unset on this read-only endpoint. If present, its bearer is refused here.
- A missing partner, unknown mode, empty list, malformed row, duplicate principal or reused digest denies the whole policy. To suspend everyone, keep the mode enabled and remove the grants binding. To restore personal access, isolate the endpoint from members before removing both bindings.

The JSON array has 1–128 records and a maximum length of 65,536 characters. Hosting limits can be smaller. Each record has exactly these four fields.

| Field | Meaning |
| --- | --- |
| `principal` | Unique opaque local identifier, 1–128 ASCII letters, digits, underscores or hyphens |
| `spaceId` | One Space identifier with the same syntax, excluding `all` |
| `keySha256` | Unique SHA-256 digest of the UTF-8 bytes of the bare member token, 64 lowercase hex characters |
| `videoIds` | 1–1,024 distinct exact Worker video IDs, 4–32 ASCII letters, digits, underscores or hyphens |

Use independently generated random tokens with at least 256 bits of entropy. The accepted wire format is 32–128 unpadded base64url characters. Never reuse the personal key. Keep grants and tokens out of source, logs and client-visible configuration. Possession of a token identifies a principal. This pilot provides no login, identity provider, per-user rate limit or credential provisioning. The operator owns all grant updates. A client changing its local Space does not update the server.

## Requests and responses

The anonymous `GET /search/space-v1` marker and CORS preflight remain available. Neither returns records. The only authenticated operation is `POST /search/space-v1` without URL parameters, with a member bearer and the existing CM-117 body. The optional `spaceId` must match the server grant. The existing extension omits it, so the token determines the Space. The selection must be a nonempty subset of the grant. One foreign ID denies the entire request. Only the existing category, tag and entity type filters are accepted. Caller-supplied identity headers confer no authority.

```json
{"contract":"space-v1","query":"memory","videoIds":["cmPilot0001"],"topK":1}
```

All other routes, including global search, sync, exports, frames, limits, indexing and deletion, are unavailable to members. Denied requests do not read D1, access frame storage or run inference. An authorized query can run the configured embedding model. This endpoint skips the personal D1 usage-counter write, so its calls must be budgeted separately. Dense and full-text candidates and detail reads use the authorized IDs in SQL. Full-text corpus statistics are still shared. No response cache is used. Responses including errors set `Cache-Control: private, no-store` and vary by origin and authorization. Clear any old proxy caches before a mode change.

## Revocation and verification

Remove the principal, rotate the digest or narrow its ID list. The Worker checks the exact policy snapshot before data access, scoring, hydration and returning results. If a changed binding is visible during a request the result is discarded. Static bindings are deployment snapshots. An older isolate can finish against its original policy until traffic is switched and in-flight work drains. The Worker cannot recall delivered hits, undo an inference already started or purge client copies. Deployments requiring instantaneous revocation need a separate authoritative live grant check.

Run `npm test -- tests/worker-handler.test.ts` from the application root with Node 24. The CM-158 cases use migrated in-memory SQLite, two synthetic video IDs and injected AI. They exercise same-URL isolation, forged scopes, stale rows, invalid configuration, broad routes and revocation during ranking and hydration. No migration or external service is required.
