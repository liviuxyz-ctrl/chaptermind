# CM-112 · In-memory Library inventory rehearsal

Run `node_modules/.bin/vitest run tests/discovery-inventory.test.mjs` with Node 24. The exercise uses exactly two fictional video identities, an allowlisted profile, one synthetic byte array, a fake clock and a simulated private destination. There is no Library access, network, upload, credential, storage adapter or file export.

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

## Limits

Two matching reads establish repeatability only. They cannot detect a change that reverts between observations. The mock owner and destination share one process. Receipts and artifacts disappear when the instance is dropped. The clock, visibility descriptor and source readers are trusted test inputs. There is no independent durable digest service, encryption, physical purge, host-loss recovery or proof of real repository privacy.

This exercise covers AC1–AC3 only. The Library inventory excludes discovery state, Space changes, grants, reservations, private edits and search indexes. It cannot authorize opening a restored installation. Reconciliation, migration, deletion replay and cutover need separate evidence. Discard the fixture to roll back.
