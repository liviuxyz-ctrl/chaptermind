# CM-107 · Offline exploration pilot

This is a fictional alternative to the first CM-105 morning. It reuses the two video identities. The lecture comes from Field Notes in this scenario. The exercise never contacts a provider, opens a watch page, subscribes to a channel, reads the personal Library or starts a scheduler.

## Walkthrough

1. In Studio, open **Morning brief** in one Space and choose **Find new creators**. For a local preview use `npm run preview:discovery`. Inspect the five feed leads, exact query and bounds. Search starts off. Enable the watch, then run the 08:00 UTC slot.
2. Compare the fifth feed lead with the Field Notes listing. Only a title match from an unfamiliar publisher can take the optional slot. The reported failure is a lead to verify. Inspect the retained feed counterevidence and expand Search evidence to see the mirror origins, revision prefixes, rejected count and inert instruction-like title.
3. Dismiss the creator. Check another Space and return. Undo restores the candidate. A second tab in the same Space shares this exercise's local decisions and allowance.
4. Simulate an unavailable search at 14:00 UTC. Both requests are spent. The five feed leads remain, with the first search still in evidence. Pause to disable exploration. Re-enabling creates a new approval version and preserves spend. Use an unused Space or a fresh disposable browser profile for a new rehearsal.

The frozen day is 11 December 2026. A click advances the simulation to the displayed slot. Each request admits up to 20 metadata records in English from the preceding seven days. The two slots close at 14:00 and 20:00 UTC respectively. The pilot has no real-time renewal or automatic retry. Reservation and dispatch check the approval, scope, version, clock and remaining allowance. Dispatch spends the slot before the synthetic adapter runs. A response for a superseded approval is discarded.

Web Locks serialize local storage changes for this Space and watch. An interrupted reservation or dispatch can be cancelled by pausing. Only a dispatched slot stays spent. The browser profile holds the local exercise data, including successful responses and dismissal state. Clearing that profile removes it. No backup import is exposed. The restore guard leaves restored watches paused because independent reconciliation is outside this pilot. The exercise is isolated from other watches and their review histories.

## Verification and open study

Run `npm run typecheck` and `node_modules/.bin/vitest run tests/discovery-exploration.test.ts` with Node 24. Tests cover AC1–AC6 including scope, stale responses, grant changes, mirror identity, weak results, prompt-like metadata, failure and undo. Disable the Studio entry to roll back while retaining local evidence.

**Human study pending.** No review days have been scored. Blind the source of each ordering, alternate presentation order and aim for seven comparable days. Record missing days and reasons. For each arm report useful leads missed by feeds, duplicate and wrong-topic counts over reviewed leads, median review time over completed days, requests per available slot, total cost and voluntary follows per unfamiliar creator shown. Disable exploration if it adds no unique useful result or lengthens review without improving decisions. Live access requires a separate provider review, approved budget and dispatch infrastructure.
