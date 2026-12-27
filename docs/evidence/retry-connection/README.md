# Retry a saved account connection

These are cropped controls from the registered extension in headless Brave. Network access was off. The local Library remained available while the browser could not check the account.

| Previous build (547af4cd) | Updated build (49f7a85a) |
| --- | --- |
| ![Old offline GitHub card offers sign-in](before-retry.png) | ![Updated card offers Retry connection](retry-github-400.png) |

**Retry connection** was exercised from Account, Library and GitHub backup in both color schemes. Each button returned to the offline state with the local Library intact. The browser never started a new sign-in. These captures cover the disconnected state. Linking a repository and verifying a backup require separate checks.

| Panel width | Account | Library | GitHub backup |
| --- | --- | --- | --- |
| 320 px · dark | ![account retry at 320 px](dark-retry-account-320.png) | ![library retry at 320 px](dark-retry-library-320.png) | ![github retry at 320 px](dark-retry-github-320.png) |
| 400 px · dark | ![account retry at 400 px](dark-retry-account-400.png) | ![library retry at 400 px](dark-retry-library-400.png) | ![github retry at 400 px](dark-retry-github-400.png) |
| 560 px · dark | ![account retry at 560 px](dark-retry-account-560.png) | ![library retry at 560 px](dark-retry-library-560.png) | ![github retry at 560 px](dark-retry-github-560.png) |
| 320 px · light | ![account retry at 320 px](retry-account-320.png) | ![library retry at 320 px](retry-library-320.png) | ![github retry at 320 px](retry-github-320.png) |
| 400 px · light | ![account retry at 400 px](retry-account-400.png) | ![library retry at 400 px](retry-library-400.png) | ![github retry at 400 px](retry-github-400.png) |
| 560 px · light | ![account retry at 560 px](retry-account-560.png) | ![library retry at 560 px](retry-library-560.png) | ![github retry at 560 px](retry-github-560.png) |
