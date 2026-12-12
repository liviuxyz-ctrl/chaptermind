# CM-114 · Recover a morning after a source failure

Open **Morning brief → Compare sources** in Studio. For the fixed application preview, run `npm run preview:discovery` with Node 24 and open the local address it prints. The exercise replays two fictional mornings. No live feed, account, model or scheduler is involved.

## Inspect one story across two clip lengths

Choose **Morning 2** and open **Compare clip lengths**. Both fictional videos belong to Video lab. The story pairs their current listing descriptions from events 3 and 4, with publication dates and revision prefixes. The listings support a contrast between reported outcomes. They leave actual memory use under comparable conditions unresolved. Inspecting this story never combines or reorders the scored cards.

Mark an order reviewed, then select **Withdraw lecture evidence**. The comparison becomes unresolved immediately. The current view removes the withdrawn description, revision, lead and prior review titles. Event 4 stays in the frozen inbox, so coverage is incomplete with no pending download. The preview does not accept feedback. Switch orders to check both views, then choose **Reload feeds** to recover the original review. If a listing is already hidden or its source muted, undo that feedback before starting the exercise.

Withdrawal is a local simulation for this view. Switching Spaces or reopening the exercise resets it. It does not revoke a real grant or delete the stored evidence.

## Exercise source failures

1. Mark the first order reviewed. Hide one listing and switch to the second morning. Select **Lose benchmarks**. The other inboxes can still contribute leads. The status identifies the missing source. The unavailable benchmark can no longer support a comparison.
2. Select **Lose all feeds**. Studio reports unavailable coverage. It cannot conclude that there are no leads.
3. Select **Successful empty poll**. All three empty responses are current at this cutoff. Only now can Studio report no matches.
4. Return to the first morning and choose **Reload feeds**. Check the original reviewed order and undo the decision. Switching Spaces resets the simulation and keeps decisions separate.

Each inbox opens independently. A failed import contributes no events or upstream links. A degraded view reads the existing feedback log without writing a cutoff or returning the old review titles. Decisions stay unavailable until the normal sample loads. The optional time on a new review is the actual UTC review time, separate from the fictional feed clock. Earlier reviews remain valid without a timestamp. Losing access to the shared journal still blocks editing.

The scenarios exercise CM-114 AC1–AC2 and parts of AC3 and AC5. Run `npm test -- tests/discovery-coverage.test.ts tests/discovery-comparison.test.ts` and `node scripts/discovery/studio-check.mjs`. Chromium checks both listing revisions, withdrawal, enlarged layout and recovery, injects a real IndexedDB open failure, exercises the simulated outcomes by keyboard at narrow width and recovers the saved review. These checks do not establish screen-reader behavior, human usefulness, unattended refresh or multi-page ingestion. Revert the coverage changes to remove these controls. No data migration is required.
