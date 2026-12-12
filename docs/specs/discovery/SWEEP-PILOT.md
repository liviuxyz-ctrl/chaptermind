# CM-111 · One import budget across feeds

[runSweep](../../../src/shared/discovery/sweep.ts) coordinates one explicit wake for one installation. The owner supplies one to three approved ports in a stable order. Each port pairs a feed ID with its existing DiscoveryInbox and an offline page reader. Pass the returned `nextFeedId` into the next wake. If subscriptions change, rebuild the approved set and choose a valid starting feed.

## Accounting and continuation

| Shared ceiling | Rule |
|---|---|
| 4 page attempts | Each turn calls C2 with maxPages 1. Failures count. Advance to the next feed before returning to an unfinished one. |
| 200 transitions | Request at most 50 or the remaining allowance. Reject oversized pages whole. Charge in-limit item arrays before C2 validation, including repeated revisions. |
| 1 MiB | Count decoded UTF-8 envelope bytes before parsing, including malformed JSON. A reader must enforce the remaining byte limit and return null without a body when it cannot fit. A partially funded turn gets first chance next wake. If even a full allowance fails, rotate past it. |
| 10 seconds | One monotonic deadline covers admission and page reads. Abort a stalled reader and discard late bodies. A local C2 operation already in progress drains before return. |

The byte and time limits are pilot choices. Owners may lower any ceiling. Reader allocation, transport and a hung local database are outside these bounds. There is no network transport here.

C2 retains each import ID, floor, generation, cursor and pending upper bound. Reopen the same inbox to resume. A newer event beyond a completed bound waits for the next wake. A failed source keeps its last known cutoff when available. Other committed pages remain visible. Missing observations are null. Backlog counts known outstanding transitions only.

Read each source state and stored health alongside its cutoff. The caught-up state means only that the cursor reached the last observed sequence. Failed polls, stale timestamps, missed slots and history gaps still affect [CM-114 coverage](CM-114.md). A complete loop means no further turns this wake, even if a source failed. The caller must enforce grant changes, retry times, explicit resync and single-writer wake admission. The report does not freeze a reviewed brief or replace its transaction.

## Rehearsal

Run `npm test -- tests/discovery-sweep.test.ts` on Node 24. [The suite](../../../tests/discovery-sweep.test.ts) uses the existing CM-105 morning sample, a cursor spy, synthetic time and two fictional video identities. It exercises interruptions, source isolation, budgets and continuation without adding another store.

Run `node scripts/discovery/sweep-check.mjs` with Playwright Chromium installed. The [browser check](../../../scripts/discovery/sweep-check.mjs) also runs in offline CI. It uses three separate installation IDs under a single intercepted test origin. Each wake reopens the IndexedDB inboxes. Only the next feed ID is carried in the host process.

| Case | Expected results after reopening |
|---|---|
| One transition per page, lab returns 503 on the first wake | Committed cursors in bench, lab, rel order are (2, 0, 1), (3, 2, 2), (4, 3, 4), then (4, 4, 6). Each retained sequence, item ID and revision matches its source. Unfinished feeds retain their upper bound. |
| One page per wake, first two lab turns unavailable | All 18 turns rotate in the same order. Wake six ends at (2, 0, 2) and wake 18 at (4, 4, 6). |
| Reader resolves a valid body synchronously on abort | Timeout, zero bytes and items admitted, and no committed events on reload. A fixed elapsed clock isolates the timer race. |

No Studio wiring, automatic schedule, live source or Worker change is included. Stop invoking the coordinator to revert to individual C2 pulls.
