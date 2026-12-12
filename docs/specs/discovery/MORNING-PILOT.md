# Two-video morning rehearsal

This is an isolated, offline slice of CM-104, CM-111, CM-105 and CM-114. The goal is to catch incorrect replay and lost decisions before connecting a source. The lab uses a fixed morning, two fictional videos and a sample watch. All URLs in source metadata are inert. No source account, model, feed permission or browser history is needed.

## Try it

With the repository dependencies installed under Node 24, run `npm run preview:discovery` and open the printed address (port 8767). The server binds to loopback and serves three fixed assets. The installed extension build also exposes **Studio → Morning brief**. The two origins use separate storage.

1. Compare priority and newest-first orders. The older clip has a direct title match. The newer full lecture mentions a watched phrase in the description. Neither listing proves what will fit on a specific machine.
2. Select **Already known**, mark the brief reviewed, then reload. Switch Space and return. Undo the decision. The reviewed order stays inspectable even when the current list changes.
3. Preview a source mute and cancel it. Confirm the mute on the second attempt. Undo restores the previous eligibility rules. Changes stay on this installation.
4. In the VPS simulation import one event. Simulate a crash. Verify the cursor remains at 1 after reload. Catch up, expand the event history and compare the digests at 1 and 3. Reset clears only the second sample inbox.

## How to verify

- `npm run check` checks the extension, Worker, SQLite collector, brief engine and build.
- `npm run test:discovery` uses installed Playwright Chromium to check the frozen export, IndexedDB transactions and the two-profile SQLite integration. Run it from the repository root.
- `xvfb-run -a npm run test:e2e:offline` on Linux also checks the built extension, expired Library trash, Space changes, browser requests and the offline review. Chromium and Xvfb must already be available.

The simulated clock starts with one clip, an unchanged poll, a correction and a reversion. A fifth poll adds the lecture. The resulting four transitions reference three distinct payloads across the two videos. SQLite commits content, transitions, pointers and checkpoint together. Each browser installation verifies the payload bytes and commits its inbox and cursor atomically. The fixed preview and extension replay the same checked-in page. Regenerate it after a deliberate fixture change with `node scripts/discovery/export.mjs --write`. Normal verification compares bytes without rewriting them.

The browser integration test separately pulls pages directly from a temporary SQLite authority via a test-only binding. It restarts the database, interrupts an import, appends an event after the pinned sweep, advances the retention floor and compares an established reader with a new one. The optional lastMissedAfterSeq field records the sequence immediately before the most recent missed poll. An interval beginning beyond the first subsequent transition may report current. Older envelopes without a bound remain conservative. The two processes still share the same host.

## Limits and rollback

There is no hosted D1 migration, real device authentication, live polling, standing scheduler, NLP inference, paid service or independent-host failover. Synthetic grants are test inputs. Do not expose this fixture collector as a service. Ranking uses a fictional watch. Source history is shared by the sample readers, while decisions are keyed by Space and watch. Feedback persists across reloads for this frozen morning. The comparison below shares its action stream across two fixed mornings. Live watches still require approved source configuration. Human usefulness, accessibility with assistive technology and production reliability remain open.

Close the preview process or revert the pilot commits to remove the view. Pilot databases are separate from the Library. Removing the preview or extension UI does not delete personal data or require any remote cleanup.

## Compare three sources over two mornings

Choose **Compare sources** in **Morning brief**. The tab remembers which exercise you selected. The comparison opens on the first morning in newest-first order. Switch to **Two-video replay** to return to the original sample.

1. Inspect the release that advertises a 12 GB memory limit. A second listing is a mirror. A separate benchmark reports 13 GB at startup. Inspect the source details to see what each publisher actually claimed.
2. Switch between newest-first and priority. Both orders start from the same eligible stories. The newest member sets the group date. Priority uses the strongest matching member. A mirrored listing never counts as independent support.
3. Mark an order reviewed. Hide the short clip as already known. Another story fills its place. On the second morning the clip has reverted to its original revision, so the earlier decision still applies. The release has a new revision that clarifies its startup costs.
4. Undo the decision from the second morning. Reopen the first morning and inspect its saved review. A saved order stays frozen even after the visible order changes. Source mutes require confirmation. Switching Space isolates all these decisions.

The comparison uses two fixed UTC cutoffs and one synthetic watch. Each cutoff gets three isolated, bounded inboxes. They contain 10 and 14 transitions in total, respectively. All three are checked before opening a review. A failed import may leave a valid inbox ready for a retry. The review store freezes each day's input and shares an ordered feedback log across both days of that Space and watch. Concurrent tabs check a version in the write transaction. A failed write leaves the old view visible with decisions disabled until reload.

For missing inboxes and recovery, use the [coverage exercise](COVERAGE-PILOT.md).

This exercise does not import live feeds, schedule mornings, expose a real Library or run a model. It covers the fixed sample only. The [shared sweep](SWEEP-PILOT.md) exercises bounded multi-page imports separately. The [scheduled local exercise](CM-119.md) uses one fictional feed. Topic mute previews and automatic daily refresh of this comparison remain future work. Human usefulness requires a separate blind comparison before seeing these orders.
