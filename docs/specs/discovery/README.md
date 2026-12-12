# CM-108 · ChapterMind architecture and delivery contract

**Design review.** Open Studio in the morning. See what changed, inspect the strongest evidence against it and decide what to do next. Collection may continue while the browser sleeps. A failed source, stale profile or missing model must be visible. The first experiment asks whether this saves review time compared with simply displaying the latest items.

This is the specification index. CM-101 ranking, CM-102 Space isolation and CM-103 Studio review are separate offline candidates. All contracts below describe proposed behavior. A signed-off document, a passing offline test, a deployed service and a useful product are separate milestones.

## Human walkthrough

```mermaid
flowchart LR
  P[Approved publisher] -->|Metadata only| C
  subgraph Cloudflare
    C[Scheduled Worker] -->|C1 checkpoint and transitions| D[(Discovery D1)]
    D --> R[Scoped feed API]
  end
  subgraph PC
    I[Extension importer] -->|C2 inbox and cursor| L[(IndexedDB)]
    L --> B[Rank and group]
    B --> S[Studio review]
    S -->|Undoable feedback| L
  end
  R -->|Page requested on wake| I
  S -. Approved evidence .-> T{Policy and budget}
  T -->|Local| M[PC model]
  T -->|Approved snapshot| V[Optional trusted runner]
  V -->|Cited draft| S
  M -->|Cited draft| S
```

At 02:00 the collector sees a corrected listing. At 07:15 the PC catches up. Studio shows two reports about GPU memory, one on a short clip and one on a full lecture. It can rank both with no model. An approved comparison may return a cited suggestion. Only a reviewer can change a personal conclusion.

| Technical view | Implementer contract | What settles it |
|---|---|---|
| 01 · Platform | [CM-113 scheduler](CM-113.md), [CM-109 devices](CM-109.md) | One authority per write. A scheduler change never grants data access. |
| 02 · Failover | [CM-113 lease and attempt protocol](CM-113.md) | Reject a stale leader. A D1-only outage pauses collection. |
| 03 · Discovery and Studio | [CM-114 workflow](CM-114.md), [CM-105 brief](CM-105.md), [CM-107 new creators](CM-107.md) | Compare two frozen mornings. Count missed useful items and time spent. |
| 04 · GPU batch | [CM-110 compute](CM-110.md) | Reject stale shards. Keep provider receipts and a reversible index switch. |
| 05 · Existing Worker | [CM-112 recovery](CM-112.md) | Match Library, index, profile and object inventories independently. |
| 06 · D1 pilot | [CM-104 collection](CM-104.md) | Concurrent polls leave one checkpoint and no partial writes. |
| 07 · Overnight replay | [CM-111 protocol](CM-111.md) | Two readers catch up within the retained window and disclose missing history. |
| 08 · Records | [CM-111 keys](CM-111.md), [CM-109 conflicts](CM-109.md) | Before compaction A → A → B → A yields two payloads, three transitions and current A. |
| 09 · Routing | [CM-116 embeddings](CM-116.md), [CM-110 adapters](CM-110.md) | One model. Measure numeric parity on frozen probes. Require representative retrieval tests before switching production nodes. |
| Research tools | [CM-106 investigation](CM-106.md), [CM-115 tool surface](CM-115.md) | Reject invented citations, revoked grants and extra tool calls. |
| Android and private runners | [CM-109 sharing](CM-109.md) | Retry by capture ID. Quarantine lost identity. The phone gets no database credential. |

## Build order after review

| Stage | Dependency and acceptance boundary | Explicitly deferred |
|---|---|---|
| 0 · Existing baseline | Check CM-101, CM-102 and CM-103 together. Preserve the existing synthetic 20-row ranking fixture. | Human usefulness verdict |
| 1 · Local replay | CM-104 + CM-111, then CM-105 + CM-114. Use two fictional videos at most for the new rehearsal. Inject source failures and crash both commits. No real network, data or model calls. | Hosted D1 and live ingestion |
| 2 · Recovery and scoped compute | Rehearse CM-112 before migrating data. Verify CM-116 and CM-110 with fixtures before approving real model parity runs. Rehearse CM-113 process loss using WSL as a VPS stand-in. | Production index rebuild and any availability claim |
| 3 · Conditional expansion | Test CM-107 after the feed-only baseline. Try CM-106 only for a question the deterministic brief leaves unresolved. CM-115 depends on CM-106. Pair devices under CM-109 only with a reviewed authority and recovery plan. | External agents, remote grants, paid workloads and public access |
| 4 · Independent operation | Consider CM-113 mode B only after an independent-host outage drill. Rehearse reverse migration. | Automatic takeover while all recovery paths share one failure domain |

**Decision defaults.** One Worker and a separate discovery D1 store for the proposed hosted pilot. Keep private feedback and ranking local. Collecting overnight does not guarantee a personalized brief before wake. Precomputation requires explicit projection approval. WSL can exercise process recovery but shares the PC’s power and network. No standing remote access, production migration or budget follows from these defaults.

## One repository, explicit interfaces

Keep one application repository for now. One contract change can update its handler, consumer, tests and docs in a single review. The rows below describe ownership boundaries inside that repository. They do not create packages or services.

| Boundary | Owns | Dependency rule and possible split |
|---|---|---|
| Contracts | Versioned watch, event page, review, evidence, operation, job and embedding records | No runtime imports. Extract only when independent release consumers need a published compatibility window. |
| Core | Ranking, policy, canonicalization, grouping and transition rules | Takes a clock and typed ports. No Chrome, vendor SDK or filesystem access. |
| Studio and extension | Capture, scoped views, IndexedDB, local decisions and outbound import | Depend on contracts and core. Release together while navigation and local storage move together. |
| Runtime | Worker, Node runner, storage adapters, scheduler and source clients | Implement shared ports. Split when deployment ownership or access control needs a separate lifecycle. |
| Compute | Finite Python batches, artifact validation and conformance fixtures | First split candidate when accelerator dependencies need an independent build. No standing queue access. |
| Android | Share target, offline outbox and delivery receipts | Future separate build after the capture and enrollment contract passes device tests. |

Version every persisted record and external envelope. Unknown major versions stop before mutation. Add optional fields only with safe defaults. Never ignore an unknown security-sensitive field. During an upgrade, readers replay current and previous compatible fixtures before writer activation. Stage migration, verify, then switch one writer. Before a repository split, identify maintainers, downstream versions, fixture location, CI ownership, coordinated rollback and a reason the current release process cannot handle.

## Review and sign-off

For each acceptance ID record preconditions, input digest, expected and actual output, observed failures, network and usage counts, candidate SHA and evidence. Mark unrun checks pending. Keep author checks, non-author review, independent QA, hosted CI, human scoring and release approval distinct. A green documentation check does not exercise proposed behavior.

The owner decides whether to approve implementation, which sources may be contacted, whether pre-wake personalization is valuable, which evidence may leave the PC, acceptable recovery targets and the compute budget. The safe starting point is local synthetic data with no external requests. No source, billing or deployment permission is implied.
