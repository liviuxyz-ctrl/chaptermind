# CM-110 · J17 offline comparison

Can two local adapters change their message and usage formats while preserving the approved evidence, limitations and accounting? This exercise replays one fixed text comparison with a simulated meter. It runs in tests only. Human judgment is pending.

## Reproduce the comparison

Use Node 24 and the existing dependencies. Run `node_modules/.bin/vitest run tests/discovery-compute.test.ts` or the full `npm run check`. The test harness traps fetch, injects a clock and opens an isolated simulated ledger for each trial. There is no process that listens for requests, no vendor API and no GPU or paid work.

J17 asks whether the full lecture fits. E1 quotes a transcript at revision 4 over the half-open interval from 12 to 21 seconds. E2 quotes an approved OCR observation at revision 2 from the crop at 43 seconds with rectangle (10, 20, 440, 120). The observation concerns only a short clip. Both quotations must survive, in order, at the exact authorized locators. The unresolved question is whether a full lecture fits. A next check would measure peak memory on the full lecture. These are review instructions. The adapters only return quotes.

| Trial | Request | Meter | Input / output | Simulated elapsed | Fixture credits |
|---|---|---|---|---|---|
| messages.v2 | Question and evidence messages | Named fields | 416 / 239 | 2,400 ms | 1 |
| rows.v1 | Query and four-column rows | Ordered pair | 416 / 239 | 1,200 ms | 1 |

The times are injected examples. They cannot establish a performance advantage. Both trials count the UTF-8 bytes of the same canonical CM-106 request and response, including the structured prompt and schema in the question. Wire framing is outside this synthetic unit. Neither trial invokes a model.

- Snapshot SHA-256 is `f1d58eec97d2264e22aa95fcd7ad035b5839e8c4141fd63d99417100ac828cc4`.
- Candidate SHA-256 is `83a8d37573a5a94b867169ae60d292c91c267a9b4b443508fb493b5b7b88680e`. It covers the schema, generation, snapshot digest and exact normalized quotations.

## Controls to check

**AC1 and AC2.** Each approval names one local endpoint, one adapter revision, task compareClaims.v1, prompt p3, schema comparison.v1 and generation sample@r8. The CM-106 owner uses its existing fixture model label internally. Only this pin is accepted at the adapter boundary. The owner hashes the structured question and exact ordered selection in Space lab under policy 9. Inspect the preview fields before dispatch. Unsupported capabilities, mismatched conformance, stale health beyond 60 seconds, a hosted origin or a revoked selection block the run. There is no fallback or active probing. A previously accepted receipt remains available when the endpoint sleeps, subject to current evidence access.

**AC3.** Use the exact two fictional observations as the locator allowlist. Changing an alias, revision, interval, crop, quotation or generation rejects the draft. Missing OCR blocks this comparison. Audio and images have no approved route. The source transcript remains available for manual review. Text cannot request another action.

**AC4.** The CM-106 owner serializes admission, reserves one synthetic credit in the priced test and caps this narrower single-call exercise at 4,000 input units, 500 output units and 90 seconds. No critique or retry is requested. Invalid content with a valid meter consumes the credit. Lost responses and invalid meters hold the reservation. Reopening a copy of the serialized job list after midnight still blocks a conflicting request. The simulated ledger does not prove disk durability.

**AC5.** The harness supplies a current claim ID. A new claim or selection must change it. Cancel before dispatch, while blocked and between provider completion and acceptance. A late meter can settle a cancelled reservation without restoring a draft. The same candidate digest returns the same scoped receipt. A different digest or Space fails. Reusing the approval cannot dispatch another request.

## Review and rollback

Compare both quotes with the approved observations. Record whether each supports the claim, what it omits and whether the proposed check would improve the decision. No reviewer has scored either trial. No comparative quality or runtime conclusion follows from equal hashes.

This exercise does not implement a distributed lease, production grant issuance, measured token pricing, persistent reconciliation service, general media parser, embedding cutover or GPU launch. It has no Studio entry or deployment. Stop invoking the harness to withdraw it. The existing CM-106 Studio flow and its browser ledger are untouched.

## AC8 · Finite GPU job rehearsal

Run `npm test -- tests/discovery-gpu.test.mjs` on Node 24. [The B7 owner](../../../scripts/discovery/gpu.mjs) records fake launches in a temporary SQLite ledger. There is no provider client or accelerator. Each trial requires explicit review of a pinned plan and a fresh, one-use approval. The manual lane models a human reviewing the notebook and package and starting one session. The launcher models one authorized CLI invocation on a trusted PC. The managed lane requires a scoped backend and regional job, with at most 20 status checks spaced at least 30 seconds apart.

B7 repeats the six synthetic CM-116 document probes under 24 batch IDs. The toy token counts and vectors come from the parity fixture. Each plan pins the lane, script, runtime, model, input hashes, ordered rows and output locations. One submission allows one accelerator, three shards of eight at most, 256 tokens per row, 2 MiB input and 1 MiB output. The ten-minute execution deadline and fifteen-minute artifact expiry start at preview. Execution access ends at the earlier bound or on interruption or settlement.

The cap defaults to zero. A separately approved attempt reserves three fictional credits for the all-in worst case within its own cap. The six-credit UTC daily ceiling counts each settled charge on the launch day plus the next reservation. An unresolved shutdown blocks every further attempt in the ledger, even after midnight or reopening. A matching stop, cleanup and usage receipt releases the hold. A new approved plan may then cover only missing shards.

Reopen the original SQLite file with `parity: null` for recovery without a runtime. A replacement build or failed parity check also leaves status, interruption and matched settlement available. When `runtimeMatches` is false, execution, artifact reads and staging remain blocked. Restoring the original verified build allows a new review of missing shards.

The owner checks exact fixture bytes and ordered IDs before checkpointing each shard. Invalid output is discarded with a rejection count. A disconnect fences outstanding work. Only a complete, verified, reconciled batch within its deadline can produce a shadow manifest. Even if all three shards arrived on time, a late stop receipt settles usage only. That expired batch remains unstaged, with no remaining work eligible for retry. A later full rebuild would need a separate authorization and batch.

The tests simulate trusted operator decisions and receipts. They do not prove provider eligibility, actual termination, real parity, pricing or physical cleanup. The ledger covers one B7 exercise and has no access to the production index. Remove the disposable fixture after the trial.
