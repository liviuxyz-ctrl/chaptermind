# What if the scheduler dies halfway through a poll?

Run `npm run test:rehearsal` with Node 24 on Linux or WSL after `npm ci`. The command exits nonzero on any failed assertion. For JSON alone use `node scripts/discovery/rehearsal.mjs`. Each scenario starts with an empty private temporary directory and deletes it on exit. The offline Chromium job also runs the command. On hosts without POSIX ownership checks, including native Windows, the recovery and corruption scenarios explicitly skip. Use WSL for the full run.

## One dispatch, two possible endings

```mermaid
flowchart TD
    W[Worker holds epoch 1] --> C[Reserve one source request]
    C --> A[Exit before dispatch]
    C --> D[Save dispatch marker]
    D --> B[Exit without a result]
    A --> R[VPS takes epoch 2 at 180 seconds]
    B --> S[VPS takes epoch 2 at 180 seconds]
    R --> T[Release reservation and retry with a new attempt]
    S --> U[Hold reservation and block automatic retry]
    T --> V[One receipt and checkpoint 1]
    U --> X[Reconcile usage once and leave checkpoint 0]
```

Time comes from an injected UTC clock. Two Node child processes independently exit with code 73 after committing their respective SQLite transactions. Each parent reopens the database, rejects takeover at 179,999 ms, accepts it at 180,000 ms and rejects both the old leader and expired attempt. A separate handback test lets a still-valid attempt finish after the scheduler changes. Replaying its result consumes one request in total.

A dispatch marker means the request **might** have left. If the receipt is missing, a fresh scheduler cannot safely infer zero cost. The drill supplies a synthetic operator receipt of 42 bytes. The affected job ends failed. A real operator would need independent usage evidence.

## What the receipt proves

| Section | Required observation | Limit |
|---|---|---|
| CM-113 · handback and interruptions | One job through three epochs. Only the unsent operation retries after expiry. | One SQLite file and scripted identities. No independent machine, D1, PostgreSQL, actual publisher or network partition. |
| CM-112 · recovery | Three payloads, two current records, two pages through cursor 4. Reject a one-bit snapshot change. Deny the old grant and keep collection paused. | Same-host synthetic discovery snapshot. The trusted manifest digest stays in memory. Excludes personal data, credentials and billing. |
| CM-116 · parity | Six passages and six queries, four document/query build pairings. Reject a different model of equal dimension and an old generation. | Handwritten coordinates exercise the comparator. No model executes. Production eligibility always stays false. |

These exercises run separately. The scheduler records simulated usage and checkpoints. Only the recovery exercise reads the two fictional video records from the collector. No host is enrolled and no discovery service starts.
