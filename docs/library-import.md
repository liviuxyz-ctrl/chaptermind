# Import an existing ChapterMind Library

Sign in to the intended ChapterMind account in its own browser profile. Open **Settings → Library and sync → Import an existing backup**. Check the email shown above the import controls. A different or previously mixed browser profile is blocked. Sign-out leaves local data on this device.

## Choose a source

- **Choose GitHub ZIP** reads the download locally. On GitHub, open the repository you own, then **Code → Download ZIP**. An archive of just the Library folder also works. The file stays in the panel. Only selected Library records go to the account service after confirmation.
- **Read linked chaptermind-kb** requires the optional GitHub App and permission to read that private repository. The account service reads its default branch at a fixed commit. A changed commit cancels the import. The reader cannot write to the source repository. Use a ZIP if you prefer to keep the repository out of the installation.

The reader accepts one version 1 or 2 index and its indexed JSON files under `videos/`. It understands an optional GitHub wrapper folder and the usual `knowledge-base/` folder. Choose a ZIP up to 32 MiB with at most 24 MiB of relevant JSON, 5,000 indexed records, and less than 1.8 MB per video. Encrypted archives, links, duplicate paths and ambiguous roots are rejected. Keep the original backup.

## Review and import

1. Check the account, counts and selected titles. Deselect videos you want to leave out. Existing account saves, bookmarks, browser entries and Trash are protected. Unlisted files and trashed source records are excluded.
2. If the account has no topic rules, you can separately choose to add the old rules. Check each group first. This does not grant automatic skipping.
3. Choose **Import** and confirm the account. Each video is added only if missing and read back for verification. A concurrent change is kept. If interrupted, choose the source again to review what's still missing.

Large Libraries may need several short pauses. A countdown appears while the panel waits for the account service’s request limit to reset. Keep the panel open to finish, or choose **Stop import**. A request already in progress may complete. Start a fresh review to see the remaining items.

On newer services, the final database insert also protects a bookmark added from another device during the import. On an earlier service, a bookmark created after the last check can coexist with the newly imported video. The bookmark is preserved. If the service changes during review, start a new review.

Imported video JSON can contain transcripts and translations, chapter notes, tags, category names, spaces, stance, cards, text from captured frames and watch progress. Separate Markdown edits, raw photos, credentials and category icon styles stay in the original repository. Unknown or invalid records are skipped. A legacy content hash samples the transcript. When a full backup hash is present, it is checked against the whole original JSON before adapting legacy fields. Neither hash establishes authorship. Choose only your own trusted backups.

**Account sync and GitHub backup are separate.** A ZIP import works without linking GitHub. If automatic backup is already enabled, imported account records are included in its normal updates. Manual GitHub setup remains under **Advanced**.
