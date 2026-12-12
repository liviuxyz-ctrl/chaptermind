# CM-109 · Offline capture rehearsal

Can an offline share survive a restart and reach the right inbox exactly once when its acknowledgement is lost? This first trial uses two fictional links, a simulated phone, one owner and independent inbox readers. It ends at local inbox import. It is separate from the extension, Library and discovery feeds.

## Run locally

Use Node 24 with the existing project dependencies on Linux or WSL. Run `node_modules/.bin/vitest run tests/discovery-capture.test.mjs` from the repository root. The broader `npm run check` includes the same tests. The suite creates private temporary directories, uses native SQLite and removes its stores on teardown. Non-POSIX systems skip these tests. No account, pairing, credentials, browser or network access is needed.

## What to inspect

| Case | Expected evidence |
|---|---|
| AC1 · Private draft | Restart the simulated phone with no owner store. Its draft has no destination. The hundredth draft fits and the next fails without replacing earlier work. Only two exact example.org paths are accepted. An optional tracking field is removed. |
| AC2 · Minimal access | A five-minute invitation binds one installation, Space, role and epoch. Replay, a different installation, an incorrect Space, an expired invitation, phone listing and foreign receipt lookup yield no records. |
| AC3 · Lost reply | Exit a Node process after the owner commits and before the phone saves the result. Reopen both files. The original operation resolves to sequence 1. Inbox, change and receipt counts are each 1. Two imports show one card. |
| AC3 · Recovery | A changed operation fails. A cancelled uncertain send checks its receipt only. An unresolved ID stays reserved even after grant expiry. After reinstall the owner alone can confirm the original capture ID and canonical link digest. The new installation can read the original result through a scoped mapping. Two deliberate shares of the same link remain distinct. A missing ID or mismatched digest stays quarantined. |
| AC4 · Readers | Two connections to one profile race a checkpoint. Only one advances it. Switching the selection invalidates the delayed page. A SQLite trigger aborts the checkpoint write to simulate quota failure. Reopening and retrying yields two unique cards. A second profile starts independently. |
| AC8 · Authority loss | A known denial locks a reader. A disconnected reader can show a stale copy only before its simulated grant deadline. Advancing the owner epoch rejects old requests and preserves pending phone work for explicit reconciliation. |

The pilot binds one operation and capture ID to one submission window before dispatch. The owner writes the item, sequence and receipt in one transaction. The phone saves the verified receipt and removes its payload in another. Readers hold a page privately until they recheck the selected profile, authorization and cursor. A changed page must be read again. Each explicit import handles at most 50 rows. There is no background retry.

## Limits and rollback

The fixture uses version 1, one Space per owner, one policy and a fake clock. A trusted test harness supplies installation bindings and simulates owner decisions. SQLite files hold fictional plaintext in a private temporary directory. Installation IDs and grant references are labels. There is no device authentication, protected key storage, encryption, grant renewal, remote transport or real offline clock protection. Do not use personal links or copy real device stores into the exercise.

Recovery covers retained commits only. No absence proof or automatic resubmission across installations is implemented. An unresolved request requires owner review. Reinstall tests withhold the old identifier to exercise refusal and use an explicit owner lookup when the identifier is known. There is no general synchronization, restore, deletion, attachment, shared editing or runner support. Android UI, browser storage, actual device crashes and user acceptance remain untested.

Stop the test to disable the exercise. No running service, extension registration or persistent user setting needs to be reverted. Review the pinned commit and redacted pass counts separately from any future live-device approval.
