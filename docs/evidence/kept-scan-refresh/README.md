# Kept Deep Scans in the browser

These screenshots show the extension running on an offline fixture at 400 px. The video already has one SponsorBlock range and two reviewed AI ranges. The first AI range was excluded on another device. No account data, provider calls or network sync were used.

| Before a local edit | After editing and refreshing the summary |
| --- | --- |
| ![Kept in Library with one excluded range](04-library-kept.png) | ![Two included ranges and a local Restore action](04-library-after-edit.png) |

1. Open **Sponsor & fluff**. The first AI range is excluded. The other AI range is included. Auto-skip is off. There is no local version to restore yet.
2. Include the first range. The browser now holds an undo snapshot. A new summary leaves both reviewed ranges and the snapshot intact.
3. Choose **Restore original**. The automated test checks that the first range returns to excluded, the refreshed summary stays, the automatic action stays off and the Restore action disappears.

The fixture uses the same range identifiers as Android. Live account transfer is a separate release check.
