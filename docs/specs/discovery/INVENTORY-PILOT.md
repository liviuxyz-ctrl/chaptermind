# CM-112 · In-memory Library inventory rehearsal

Run `node_modules/.bin/vitest run tests/discovery-inventory*.test.mjs` with Node 24. The exercise uses exactly two fictional video identities, an allowlisted profile, one synthetic byte array, a fake clock and a simulated private destination. There is no Library access, network, upload, credential, storage adapter or file export.

## What the tests establish

| Case | Expected observation |
|---|---|
| AC1 · Compare | A clip on the left and a lecture on the right produce one ID in each direction. The comparison preserves both inputs. Equal-time edits and changed deletion markers count as conflicts. Unreadable objects are reported by side. A missing object cannot hide a simultaneous parent edit. |
| AC1 · Read twice | Each pass expects one row per page in a known two-ID order. Both scans must match in profile, watermark, content, revisions, deletion state and object bytes. A same-size edit after page one blocks the export. An empty or consistently truncated inventory also fails. |
| AC2 · Stage | The first batch binds the profile, clip and frame. The second binds the trashed lecture. A staged acknowledgement is insufficient for verification. Missing, forged, duplicated or reordered receipts leave the previous verified copy untouched. |
| AC2 · Finalize | Supply the export ID, retained manifest digest and both receipts in index order. No additional rows are sent. The verifier checks stored batches and reconstructs the complete source in memory. An identical retry returns the original receipt, including its original verification time. An old retry cannot move the latest pointer back. |
| AC3 · Refuse | Destination identity and private visibility must match at each operation. Reject unknown fields and malformed metadata. Reject absent, empty, changed or misbound frame bytes. Diagnostics use fixed messages. |

## Inspect the result

`inventoryFixture()` returns fresh inputs. Use `compareInventories(left, right)` for a read-only difference report. The comparison distinguishes records present on just one side from conflicts and inaccessible frames. Profile and watermark differences are separate flags. No timestamp wins automatically.

The test harness supplies `inventoryVault(destination, now)` with a target descriptor and UTC clock. Its `begin` operation pins a manifest and digest before returning isolated copies of the batches. The owner keeps the expected hash independently of the caller's copies. `stage` and `finalize` verify against this pinned state. `inspect()` returns a copy of the latest verified inventory. Supply a prior export ID to inspect that version. Expired artifacts are withheld after 24 simulated hours. The manifest declares its parent, schema versions, counts, byte lengths, content digests and exclusions.

## Private restore and canary handback

[The cutover fixture](../../../scripts/discovery/inventory-cutover.mjs) starts with the verified two-batch inventory above. A separate simulated owner keeps a checkpoint and ordered changes bound to the snapshot digest. This owner controls test enrollment, replay approval and the one active writer. The test harness can withhold or change a copy of the log, but cannot change the owner's reference through that copy.

| Case | Expected observation |
|---|---|
| AC4 · Quarantine | Revoke the original reader and delete the clip after the snapshot. Freeze the writer. Withhold, truncate, corrupt or misbind the owner log. No restored reads or activation are permitted. With the current log the deletion removes the title and frame from the replayed row. Neither the old reader nor a stale edit can resurrect it. The original verified backup is unchanged. |
| AC5 · Interrupt | Before activation, abandon a staged canary and reverify the source. It reopens in epoch 2 with a fresh writer. A previous token, a copied token or a superseded approval cannot write or activate. |
| AC5 · Reverse transfer | Change the clip on the canary, reserve one uncertain credit and freeze again. An outdated log leaves both writers fenced. Replay the two changes from sequence 7 to 9 against the prior source. Compare the complete result with the frozen canary, including frame bytes. Reopen the source in epoch 3 only after a match. Both the edit and the hold survive. |
| AC7 · Obsolete watch | Replay a pause or changed terms before the old approval expires. The watch remains paused or awaits confirmation. A simulated dispatch increments a counter only after an exact current review. One spent credit exhausts this fixture's allowance even after handback. An uncertain credit remains held. |

The [focused tests](../../../tests/discovery-inventory-cutover.test.mjs) use a synchronous freeze, stage and activate sequence. During the freeze no writer or consumer can access a live copy. Activation checks artifact retention again. The owner must issue a new reader after each transition. A failed stage invalidates any previous approval. To abort before activation, stage and explicitly activate the verified source with a fresh epoch. After a canary write, hand back the verified delta or stay paused.

## AC8 · Two local installations

Run `node scripts/discovery/inventory-installation-check.mjs` with Node 24 on Linux and the existing Playwright Chromium installation. This check also runs in `npm run test:discovery`. The [offline exercise](../../../scripts/discovery/inventory-installation-check.mjs) uses private browser contexts, the in-memory SQLite collector and temporary CM-109 capture stores. It blocks external requests and removes the temporary stores on exit.

1. Review the same watch at feed sequences 2 and 4. Both profiles mute the feed with the same local action ID. Only the second undoes it. Lose the first profile's receipt after owner commit. Seal each synthetic journal separately, revoke old grants and close the original browser contexts.
2. Advance the clock by 31 days after another edit. Compact the feed and reject both old cursors. Restore each pinned journal into its own empty browser profile. A crossed snapshot, missing grant or failed import cannot advance the new cursor.
3. Bootstrap each fresh inbox. Expect only sequences 7–8, an explicit gap of 1–6 and incomplete coverage. Compare the complete prior journals, including review times, cutoffs and undo history. The first profile hides both new entries and the second hides neither.
4. Re-enroll the capture device and reconcile by exact capture ID and link. A mismatched link, operation or installation fails before receipt access is granted. Repeating the lookup leaves one capture, one change and one receipt.

The [fixture owner](../../../scripts/discovery/inventory-installation.mjs) trusts the synthetic source contexts and keeps its digest pins in memory. Only the journal enters the replacement browser state. The original inbox, grants, queue and cookies stay out. The owner holds the uncertain operation separately for reconciliation. This rehearsal has no watch scheduler, live enrollment or durable external backup.

## Limits

Two matching reads establish repeatability only. They cannot detect a change that reverts between observations. The mock owner and destination share one process. Receipts and artifacts disappear when the instance is dropped. The clock, visibility descriptor and source readers are trusted test inputs. There is no independent durable digest service, encryption, physical purge, host-loss recovery or proof of real repository privacy.

The Library inventory excludes discovery state, Space changes, grants, reservations, private edits and search indexes. Its receipt alone cannot authorize opening a restored installation. The separate AC4, AC5 and AC7 rehearsal uses trusted in-memory owner state and object identity for tokens. No durable external log, actual device enrollment, distributed failover, real dispatch, payment or reconciliation service is involved. AC6 host loss remains open. Drop the fixture to discard all rehearsal state.
