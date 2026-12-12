# CM-114 · Recover a morning after a source failure

Open **Morning brief → Compare sources** in Studio. For a standalone sample, run `npm run preview:discovery` with Node 24 and open the local address it prints. The exercise replays two fictional mornings. No live feed, account, model or scheduler is involved.

1. Mark the first order reviewed. Hide one listing and switch to the second morning. Select **Lose benchmarks**. The other inboxes can still contribute leads. The status identifies the missing source. The unavailable benchmark can no longer support a comparison.
2. Select **Lose all feeds**. Studio reports unavailable coverage. It cannot conclude that there are no leads.
3. Select **Successful empty poll**. All three empty responses are current at this cutoff. Only now can Studio report no matches.
4. Return to the first morning and choose **Reload feeds**. Check the original reviewed order and undo the decision. Switching Spaces resets the simulation and keeps decisions separate.

Each inbox opens independently. A failed import contributes no events or upstream links. A degraded view reads the existing feedback log without writing a cutoff or returning the old review titles. Decisions stay unavailable until the normal sample loads. The optional time on a new review is the actual UTC review time, separate from the fictional feed clock. Earlier reviews remain valid without a timestamp. Losing access to the shared journal still blocks editing.

The scenarios exercise CM-114 AC2 and parts of AC3 and AC5. Run `npm test -- tests/discovery-coverage.test.ts tests/discovery-comparison.test.ts` and `node scripts/discovery/studio-check.mjs`. Chromium injects a real IndexedDB open failure, exercises the simulated outcomes by keyboard at narrow width and recovers the saved review. These checks do not establish screen-reader behavior, human usefulness, unattended refresh or multi-page ingestion. Revert the coverage changes to remove these controls. No data migration is required.
