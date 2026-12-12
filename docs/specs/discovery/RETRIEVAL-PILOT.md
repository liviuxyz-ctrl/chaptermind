# Offline retrieval and rollback pilot

Run `npm test -- tests/discovery-retrieval*.test.ts` with Node 24. This exercises [CM-116](CM-116.md) AC4–6 and the generation lifecycle in [CM-110](CM-110.md) AC6–7. The test owns a single in-memory authority. Closing the process discards it.

## What to inspect

1. [The authority](../../../src/shared/discovery/retrieval.ts) freezes two synthetic captures, labels and Space membership. It runs the existing parity gate before admitting the builds. The same six excerpts from the short clip and full lecture appear in both Spaces. Each Space has a separate grant, change log and watermark.
2. Generation 7 serves reads while generation 8 builds. Each commit checks its attempt, grant, profile, build, revision, prepared input digest and ordered vector bytes. A bad row rejects the whole batch. Unknown text has no vector. Keyword search scores distinct matching terms on current authorized text and reports missing semantic coverage through the search result.
3. [The tests](../../../tests/discovery-retrieval.test.ts) interrupt reads and writes with deletion, revocation and cutover. Dense ranking uses signed-byte cosine with a 0.4 floor, then ascending ID for ties. Evaluation records ordered IDs and revisions per query and Space, compares recall at five and checks designated contrary evidence separately.
4. Approval switches all partitions together. Changed evidence invalidates approval. Restoration within seven simulated days requires catch-up and another evaluation. A gap in rollback history forces keyword search until a fresh snapshot passes the gates.

## Measured offline rehearsal

Run `node scripts/discovery/retrieval-evidence.mjs > retrieval.json` with Node 24 and the repository dependencies installed. Keep the output local. A failed gate exits nonzero. A successful report shows 7 → 8 → 7 and `productionEligible: false`.

- The script times an isolated rebuild of generation 8, deliberately drops one row, counts the retry after rejection and records committed rows and elapsed milliseconds. Before rollback it corrects a revision in one Space, deletes a passage in the other and times catch-up on both generations.
- Each phase runs ten rounds of six queries in two Spaces per capture build. Before switching it checks each dense read against fixed labels independently of the authority’s evaluation. Inspect the first round’s ordered IDs, revisions, language, recall at five and designated contrary hits. The no-match control requires zero hits and has null recall. After each switch the serving path must reproduce the exact-phrase results in both Spaces.
- p50 and p95 use nearest ranks over 120 sequential searches per build per phase. Throughput divides searches by summed search seconds. Memory is the highest process RSS sample in bytes after a search, shared by both captures and Node. Provider spend is USD 0 by construction. Hardware and electricity are unpriced. Missing samples or failed quality checks block the switch. The rehearsal uses a 100 ms p95 ceiling and USD 0 provider limit.
- Both synthetic builds use the same Node process and hand-built vectors. Timing varies by machine and load. This measures local retrieval and replay only. The unit suite also injects measurements to exercise failures.

## Remaining proof

Production still needs verified artifacts and captures, representative human labels, language-specific quality review, measured latency, memory, throughput, retries and cost for approved pairings, and human sign-off. The pilot has no model, network, Worker changes, durable storage, distributed authorization, retention service or production migration. Its grants are local object identities and its clock is supplied by the caller.
