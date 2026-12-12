# CM-106 · Offline lecture investigation

**Human review is pending.** This exercise tests the controls around one disputed claim. The two adapters replay synthetic metadata. They perform no inference and provide no evidence that one ranking or model is better.

## Try it in Studio

1. In Studio, open **Morning brief** in one Space and choose **Investigate a claim**. For a local preview use `npm run preview:discovery`. Read both fictional descriptions from CM-105 morning two. The short clip finished. The lecture listing reports an out-of-memory failure. Neither gives a controlled measurement.
2. Check the question, evidence IDs, revisions, field locators, snapshot digest and expiry. Each approval lasts up to five minutes before use. The only task is a local comparison. No fields leave the device.
3. Choose Local JSON or Local rows. Optionally repeat the citation check. Approve once. Stop cancels a pending run. Simulate unavailable records a waiting state and sends nothing. Refresh the preview to request a new approval.
4. Compare the returned quotes with the descriptions. Retain or discard the draft explicitly. Reopen the Space to see any undecided drafts and the most recent retained draft. Switching Spaces during a run cancels it. Decisions never change Library notes or stance.

## Boundaries and recovery

- The fixed selection uses the two listing descriptions at events 3 and 4. The owner hashes the Space, policy and comparison packet. The adapter receives the task, model, phase, question and selected excerpts with IDs, revisions, locators and exact text. It has no access to routing, storage or tools through this interface. The UI supplies the limitation and suggested check. The second request checks the same evidence again. It cannot discover new facts.
- IndexedDB stores one installation ledger in `cm-investigation-pilot-v1`. Its read-write transactions serialize admission, attempts and completion across tabs and Spaces. Three admitted jobs per UTC day include stopped and unavailable jobs. One job can run at a time. No automatic retries. Expired work is fenced on the next ledger operation. A crash before dispatch can occupy the slot until the preview expires. After dispatch the deadline is at most 90 seconds.
- Count UTF-8 bytes of the synthetic request and response as fixture tokens. The maximum is six excerpts, two requests, 8,000 input units and 1,000 output units across both calls. Both formats quote the exact same evidence, so the complete response size is known before each dispatch. A mismatched usage receipt fails the job. The UI is fixed at zero cost. Unit tests use fictional credits to exercise reservation and missing receipts. An unresolved reservation remains blocked across restart and midnight. This pilot has no payment, remote route or automated reconciliation.
- Retained and pending drafts are local to the browser profile. Discard removes the draft content and keeps the job receipt. There is no cross-device sync. Disabling the Studio entry leaves stored records intact.
- Run `npm test -- tests/discovery-investigation.test.ts` and `npm run typecheck` with Node 24. The unit tests use an injected clock and transactional test ledger. Browser checks must exercise real IndexedDB, immediate Stop, reload, another Space and zero outbound requests.

## AC6 · Human evidence still needed

Answer the lecture question from the original listings before opening a draft. Record review time, each supported and unsupported claim, whether the proposed next action improved, and what remains unknown. Compare peak memory including startup at equal settings and different durations before drawing a conclusion. Keep that judgment separate from the CM-105 newest-first comparison. No human acceptance is recorded by the pilot.
