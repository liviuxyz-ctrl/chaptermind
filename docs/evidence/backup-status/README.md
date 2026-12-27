# GitHub backup on a ChapterMind account

The before and after images show the actual packaged extension in an isolated Brave profile with no sign-in. These images only cover the guest view. They contain no personal Library or account information.

| Before at 400 px | After at 400 px |
| --- | --- |
| ![Earlier guest setup](brave-before-400.png) | ![Updated guest setup](brave-settings-400.png) |

[320 px](brave-settings-320.png) · [560 px](brave-settings-560.png)

## Build without a configured account service

[320 px](19-guest-github-320.png) · [400 px](19-guest-github-400.png)

This build offers manual setup. No account connection or receipt is displayed.

## What to verify when signed in

1. Open Settings → Library and sync. Check the ChapterMind identity before connecting a GitHub account.
2. A new connection can be pending without a repository. A queued upload can have a repository and a prior successful receipt. Only the current confirmed revision shows **Backed up**.
3. Refresh on the same account on Android. Compare the repository, count and saved time without signing in to GitHub a second time.
4. Sign out in a disposable profile. The email, repository link and previous totals should all clear.

The automated tests cover receipt transitions, a failed refresh, account changes and manual repository selection. A live repository commit requires separate verification.
