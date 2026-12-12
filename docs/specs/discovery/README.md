# CM-108 · Discovery and Studio specification index

**Chrome extension · dev baseline `67149bc`.** This index maps the contracts in this directory to application code, offline exercises and future work. The original CM-108 plan started with one application repository and proposed a scheduled Worker with a separate discovery D1 database. The local exercises now use SQLite and browser storage. The existing Library Worker has no scheduled discovery feed.

The product question remains open. Does the ranked morning brief save someone time or surface better evidence than newest-first? Compare the same eligible items at the same cutoff, record useful picks, missed changes and elapsed review time, and keep the human verdict separate from automated checks.

## Try the Chrome review candidate

Open **Library → Discovery** in the existing extension. A normal build starts empty.
In a fresh test profile, [CM-182](CM-182.md) runs two synthetic publications
through the local Runtime and file exporter. Keep Discovery open while following
the file. The browser may need a new read grant after a restart.

- [CM-166](CM-166.md) preserves verified items and explains missed checks.
- [CM-176](CM-176.md) puts topic matches and per-Space decisions in Morning brief.
- [CM-172](CM-172.md) shows a coverage warning on the optional Home shelf.
- [CM-184](CM-184.md) keeps storage change records out of the YouTube content script.

These are draft changes. The test publishes no video, makes no publisher
request and requires no production credentials. File readability alone cannot
confirm that a publisher was checked.

## Choose a local exercise

Use Node 24 on Linux or WSL with the application dependencies installed. Run commands from the repository root. Start a preview yourself and use the address printed by that process. Use a disposable browser profile. These exercises need no account, provider key, live publisher or personal Library.

| Entry point | What to try | Where state lives |
|---|---|---|
| Extension Studio → Morning brief, or `npm run preview:discovery` (port 8767) | [Frozen replay and two-morning comparison](MORNING-PILOT.md). Switch Spaces, inspect disagreement, save an order and undo feedback. | The extension and preview each have their own browser origin. The preview serves fixtures. No timer collects listings here. |
| `npm run preview:local` (port 8779) | [Scheduled exercise](CM-119.md). Mark the short clip known, close Chromium while the local process runs, then import the lecture. | One Node process owns the SQLite log and serves a dedicated review page. A browser profile retains the inbox and decisions for that run. |
| Standalone Studio with a separate runtime | Local split configuration with a browser client on 8771 and a runtime on 8780. Start each in its own project. | The runtime owns the schedule and SQLite. Studio proxies reads and retains reviews in its own browser origin. Neither application preview starts these processes. |

The two fictional listings describe different workloads. A short clip completing and a full lecture failing on a reported 12 GB GPU do not establish a memory requirement. No model or hardware benchmark runs in these exercises.

## Follow one correction

1. **Collection (C1).** The local collector commits the checkpoint, payloads, transitions and current pointers together. The clip changes A → A → B → A. That yields two distinct payloads and three events. A fifth poll adds the lecture, for four events and three payloads.
2. **Import (C2).** Each installation verifies the page and revisions before committing its own inbox and cursor together. On the second morning the CM-119 client resumes at 1, commits through 3, then requests the last event with the bound pinned to 4. A failed last page leaves the cursor at 3. A newer event waits for the next sweep.
3. **Review.** One Space and watch share a feedback timeline across mornings. Each snapshot preserves its reviewed order. An import never marks a review complete. A failed source can leave useful results from other sources, with incomplete coverage clearly identified.
4. **Decision.** A reviewer decides whether the evidence changes a conclusion. Ranking, a comparison draft and an automated test cannot make that decision.

## Contracts and evidence

CM-108 is this index. CM-102 is the Space isolation prerequisite, covered here by [Space resolution](../../../src/shared/spaces.ts), [unit tests](../../../tests/spaces.test.ts) and browser switching checks. It has no separate Markdown spec in this directory.

| Area | Application contract | Evidence and remaining boundary |
|---|---|---|
| Shortlist | [CM-101 ranking](CM-101.md) and [CM-103 Studio review](CM-103.md) | The original [20-row example](radar.json) and [ranking tests](../../../tests/radar.test.ts) cover deterministic selection. User preference remains open. |
| Feed and replay | [CM-104 collection](CM-104.md) and [CM-111 records](CM-111.md) | [Shared sweep](SWEEP-PILOT.md) across up to three approved inputs. SQLite and IndexedDB exercise the transactions. Hosted ingestion and device authentication require separate approval. |
| Morning brief | [CM-105 grouping](CM-105.md), [CM-161 known copies](CM-161.md) and [CM-114 workflow](CM-114.md) | [Coverage exercise](COVERAGE-PILOT.md) distinguishes failed, empty and recovered reads. A caught-up cursor alone cannot prove freshness. |
| Exploration | [CM-107 optional discovery](CM-107.md) and [CM-126 failure check](CM-126.md) | [Synthetic provider](EXPLORATION-PILOT.md). CM-126 waits for a persisted failure before checking spend and reload. It changes the test, not the budget. |
| Investigation | [CM-106 bounded comparison](CM-106.md) and [CM-115 research tools](CM-115.md) | [Draft approval](INVESTIGATION-PILOT.md) and [read-only tools](RESEARCH-PILOT.md) use fixtures. No external agent is enrolled. |
| Capture and recovery | [CM-109 device boundaries](CM-109.md) and [CM-112 recovery](CM-112.md) | [Capture receipts](CAPTURE-PILOT.md) and [inventory checks](INVENTORY-PILOT.md) use local stores. Phone enrollment and independent-host recovery remain unproven. |
| Scheduling | [CM-113 leases](CM-113.md) and [CM-119 scheduled replay](CM-119.md) | [Lease tests](../../../tests/discovery-leases.test.mjs) and [browser restart test](../../../scripts/discovery/platform-check.mjs) are separate same-host exercises. A timer does not demonstrate takeover. |
| Compute and retrieval | [CM-110 adapters](CM-110.md) and [CM-116 embedding identity](CM-116.md) | [Simulated launches](COMPUTE-PILOT.md) and [synthetic retrieval](RETRIEVAL-PILOT.md) cover failure and rollback. Real embedding parity, capacity and cost remain unknown. |
| Extension policy | [CM-117 scoped search](CM-117.md) and [CM-118 Local-only AI](CM-118.md) | Integrated in the application. Worker support is negotiated at request time. Enabling Local-only AI skips remote search, including the capability probe. |
| Build and documentation | [CM-127 Chrome build](CM-127.md) and [CM-130 index checks](CM-130.md) | The Chrome-only check excludes Worker source and types. Integrated checks retain both. Documentation coverage checks files and links only. |

**Application checkpoints.** The offline recovery baseline at `54e3ac5` predates the scoped search merge (`491e9da`, CM-117). Scheduled local replay followed at `fe58254` (CM-119), then Local-only AI at `8c401eb` (CM-118), the exploration test correction at `af9abb3` (CM-126) and the isolated Chrome build at `7c34b2b` (CM-127). These are source revisions. They say nothing about which version a running endpoint serves.

## Ownership and the local split

- **Chrome extension.** Capture, side panel, extension Studio, Library and local policy belong to the application. Standalone Studio is a separate client. Changing origins, profiles or run IDs can produce a different review history.
- **Runtime.** One writer owns a feed log. Moving a schedule never grants access to private data. A trusted VPS is a possible host. A D1-only outage pauses dispatch. Automatic takeover requires an independent job authority and recovery drill. WSL shares the PC’s failure domain.
- **Worker.** The application retains the optional Worker and integrated tests. Scoped Ask filters the supplied eligible IDs before dense and keyword limits. An unsupported scoped contract falls back to local retrieval. Synthesis has its own policy. The Library bearer key still spans the whole Library. Multi-user access needs independent authorization.
- **Contracts.** The [fixture lock](../../../tests/contracts.lock.json) and [wire checks](../../../tests/chrome-contracts.test.mjs) pin examples for feed pages, Space search and compute. Separate builds need compatible readers, a staged writer change and a rollback path. A fixture digest grants no access.

Local-only AI is an opt-in inference restriction. A loopback service can forward requests. Backups, pulls, photos, exports and ordinary video traffic have separate controls. No collection permission, spending limit, deployment or release approval follows from these examples.

## Verify the application

| Command | Scope |
|---|---|
| `node scripts/discovery/spec-check.mjs` | Check local documentation links and index coverage without a browser. |
| `npm run check:chrome` | Use a populated npm cache for an isolated offline install, Chrome typecheck, build and tests. The temporary build is discarded. |
| `npm run check` | Run both typechecks, the integrated tests and the normal build. This supplies dist for extension checks. |
| `npm run test:discovery` | Run the fixture export check, browser import and Studio exercises, scheduled replay and local rehearsals with installed Chromium. |
| `xvfb-run -a npm run test:e2e:offline` | On Linux with Xvfb and cached Chromium, test the built extension and then run the discovery suite. |

Historical examples and checkpoints in individual specs describe their stated inputs and revisions. For a new decision record the candidate revision, inputs, expected outcome and observed failure modes. Keep unrun checks pending. A passing local check does not establish a live service or human acceptance.
