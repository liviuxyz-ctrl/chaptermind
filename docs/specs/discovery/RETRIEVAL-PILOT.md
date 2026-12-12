# Offline retrieval and rollback pilot

Run `npm test -- tests/discovery-retrieval.test.ts` with Node 24. This exercises [CM-116](CM-116.md) AC4–6 and the generation lifecycle in [CM-110](CM-110.md) AC6–7. The test owns a single in-memory authority. Closing the process discards it.

## What to inspect

1. [The authority](../../../src/shared/discovery/retrieval.ts) freezes two synthetic captures, labels and Space membership. It runs the existing parity gate before admitting the builds. The same six excerpts from the short clip and full lecture appear in both Spaces. Each Space has a separate grant, change log and watermark.
2. Generation 7 serves reads while generation 8 builds. Each commit checks its attempt, grant, profile, build, revision, prepared input digest and ordered vector bytes. A bad row rejects the whole batch. Unknown text has no vector. Keyword search scores distinct matching terms on current authorized text and reports missing semantic coverage through the search result.
3. [The tests](../../../tests/discovery-retrieval.test.ts) interrupt reads and writes with deletion, revocation and cutover. Dense ranking uses signed-byte cosine with a 0.4 floor, then ascending ID for ties. Evaluation records ordered IDs and revisions per query and Space, compares recall at five and checks designated contrary evidence separately.
4. Approval switches all partitions together. Changed evidence invalidates approval. Restoration within seven simulated days requires catch-up and another evaluation. A gap in rollback history forces keyword search until a fresh snapshot passes the gates.

## Remaining proof

The captures and labels are hand-built controls. Trial values and limits are injected to test rejection paths. No runtime was measured and every report sets `productionEligible` to false. Approval only changes the test instance.

Production still needs verified artifacts and captures, representative human labels, language-specific quality review, measured latency, memory, throughput, retries and cost for approved pairings, and human sign-off. The pilot has no model, network, Worker changes, durable storage, distributed authorization, retention service or production migration. Its grants are local object identities and its clock is supplied by the caller.
