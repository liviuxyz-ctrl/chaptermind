# Discovery in Studio

The product question is whether a person can spend less time looking for useful AI videos, releases and research without losing contradictory evidence. The first experiment compares five selections with the five newest eligible items. A good result justifies expanding coverage. A poor result tells us which filtering rule to change.

These are proposed contracts. Nothing here authorizes a live collector or a billable call.

| Step | User outcome | Verification before expansion |
|---|---|---|
| CM-101 · Rank | A deterministic shortlist from 20 fictional records | Compare identical candidate pools, every exclusion and one item below the cut |
| CM-102 · Isolate | Space changes cannot carry over badges, drafts or citations | Delay a worker reply and navigate from a stale second tab |
| CM-103 · Review | Compare both orders, dismiss and undo in Studio | Test the decision with a human, including a case where newest wins |
| [CM-104 · Collect](CM-104.md) | One subscription can catch up on two devices | Restart at both transaction boundaries and verify duplicate suppression |
| [CM-105 · Brief](CM-105.md) | Five or fewer stories with dissent and coverage | Blind comparison against newest-first and a real time measurement |
| [CM-106 · Investigate](CM-106.md) | A disputed claim produces a cited draft | Reject made-up locators and enforce cancellation across providers |
| [CM-107 · Expand](CM-107.md) | Find relevant creators and sources beyond existing subscriptions | Measure useful discoveries unique to search against its actual cost |

## Who owns each record?

| Data | Proposed authority | Client behavior |
|---|---|---|
| Approved feeds, revisions, health, device grants | One discovery D1 database behind a Worker API | Each reader keeps an independent cursor and replays idempotently |
| Space preferences, notes and feedback during the experiment | Existing installation | Keep editable local state separate from immutable feed snapshots |
| Future synchronized Space | One versioned Space API backed by D1, with R2 for large approved artifacts | Use operation IDs, expected versions, deletion records and explicit conflict review. A shared feed alone never synchronizes notes. |
| Research jobs | One scheduler and durable ledger per job | Authorized PC or VPS runners pull only their assigned snapshot. A temporary GPU runner never owns the queue. |

The initial implementation uses offline examples. For unattended operation, a Cloudflare Worker can poll while the PC sleeps. If the user expects a personalized brief before opening Studio, store an explicitly selected watch profile and evidence snapshot in the cloud. Run the same ranking contract against that version. Reject stale results after a policy change. Keep a last-reviewed copy locally. A D1 outage pauses D1-dependent scheduling. Independent recovery requires separate job state, authentication and inputs.

Use outbound HTTPS for Worker calls. A private peer network can connect an opted-in phone, PC and VPS to a scoped service. No agent or mobile client needs database credentials. Start with one codebase. Split deployment units only after their contracts and release ownership differ.
