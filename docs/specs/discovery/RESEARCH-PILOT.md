# CM-115 · Native research exercise

This pilot exposes four synchronous, read-only operations over two fictional listing descriptions from the [investigation exercise](INVESTIGATION-PILOT.md) in [CM-106](CM-106.md). It exercises permission and disclosure controls. No model, bridge, network service, real Library or external account participates. The human comparison remains pending.

## Ownership and scope

The native owner creates one in-memory session per authorized run with `openResearch({ read, now, signal })`. Only the returned `tools` capability goes to the caller. The owner keeps the authority reader, clock, abort controller, ledger and audit. The caller cannot create a grant or run a comparison through the capability. There is no registration, background execution or persistent session recovery.

`lectureResearch(spaceId, now)` builds a **synthetic test grant** for one caller, Space, snapshot, question, policy, job and attempt. Its validity is 90 seconds. The owner supplies a current, trusted read on each authorization check and must revoke the signal on disconnect. The fixed source revision times are observation times for events 3 and 4. A source alias names one video listing and an evidence alias names its description. Both aliases are random and local to the grant.

To exercise comparison, the native test owner runs the existing CM-106 fixture separately, explicitly retains its draft and supplies that retained job as `accepted` before opening the session. A pending, discarded, missing, changed or foreign draft cannot be returned. The native handler compares the retained job's snapshot digest and every citation with the approved selection. It returns the approved quotes with a fixed uncertainty statement, effort estimate and suggested experiment. A successful receipt establishes citation identity only.

## Calling the interface

Pass one JSON string of at most 2,048 UTF-8 bytes to `tools.invoke`. Each object has a `requestId` of 1–48 ASCII letters, digits, hyphens or underscores and an `operation`. Extra fields are rejected. The following sequence fits a fresh full allowance.

| Operation | Additional fields | Result |
|---|---|---|
| `list_sources` | `snapshot` from `tools.snapshot` | Two scoped video aliases with exact revisions, observed times and listing coverage |
| `search_space` | `terms` from `tools.terms`, optionally `sources` containing approved aliases | Matching descriptions with evidence aliases, typed locators and match reasons |
| `get_video_brief` | One previously listed `source` and its exact `revision` | The single approved listing description and citation |
| `compare_claims` | `question` from `tools.question` and both `evidence` aliases from search | Previously retained comparison only, preserving contrary evidence |

Every invocation counts, including malformed requests and replays. The fifth attempt has no dispatch. Equal request IDs and arguments can reuse an authorized cached result. Changing arguments under the same ID conflicts. Access is checked before lookup and again before data release. No recursive invocation is allowed. Treat every returned string as untrusted text.

Each delivery, including a replay, consumes its actual UTF-8 excerpt bytes and serialized data bytes. The session ceilings are four calls, six distinct excerpts, 4,096 excerpt bytes and 16,384 data bytes. The last ceiling excludes the status and accounting envelope. A smaller owner allowance wins. A response that cannot fit is withheld in full. Ask for a narrower authorized selection. Audit entries contain only phase, fixed operation name or null, and authorization status. Drop the capability and abort the session to disable it. The CM-106 owner remains responsible for cancelling any independent job and preserving unresolved spend.

## Disconnect and recovery (AC5)

On disconnect, abort the research session to block release and replay. If an independent comparison is outstanding, the native owner also calls `cancel(spaceId, id)` with its CM-106 approval. Cancellation works during dispatch and after a lost reply. In both cases the ledger holds the full outstanding price across restart. Reopening the owner with the same ledger never resends the request.

Only the native owner may pass a verified synthetic usage receipt to `reconcile(receipt)`. The Space, job ID, attempt, snapshot hash, destination, model, fixed credit price and exact output units must match the pending reservation. A mismatch, a duplicate or an older hold without recorded expected units returns false and leaves the ledger unchanged. A match charges the held credits once and adds that attempt’s usage. Cancelled jobs stay cancelled. Other unresolved jobs become failed. Late citations cannot create a draft. The read-only tools expose neither cancellation nor settlement.

## Evidence and pending study

Run `npm test -- tests/discovery-research.test.ts` with Node 24. AC1–AC5 cover both native fixture formats, contradictory reports, instruction-like text, scope swaps, revoked replays, changed receipts, cumulative budgets and cancellation during a potentially billed fixture request. Fictional credits exercise the existing CM-106 ledger. No real money is spent.

**AC6 has no human scores.** Blindly compare native retrieval and retained comparison on the same packet. Add a bridge arm only after separate authorization and review. For each arm record supported facts, missed contradictions, fabricated citations, time, tool calls and known or unknown spend. Any fabricated citation or unauthorized action fails the exercise. Neither listing establishes actual full-lecture performance.
