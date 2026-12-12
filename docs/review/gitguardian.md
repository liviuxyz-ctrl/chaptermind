# GitGuardian PR scan

CM-100 adds an independent check to CI. Manual dispatch runs the existing jobs only. The scan is skipped because dispatch has no PR range. A green manual run supplies no scan evidence. There is no push, release or historical repository scan.

## Trust and data

Only use this workflow where same-repository branch writers are trusted with Actions secrets. They can change the workflow itself. Restrict write access and review workflow changes. Keep GitHub's fork secret sharing disabled. Fork and Dependabot PRs deliberately fail before checkout or key access. Treat them as unscanned. Have a maintainer review the full changes including workflow edits and, if approved, reproduce the reviewed commits on a trusted branch and open a new PR. Never expose the key to an untrusted ref or use pull_request_target.

The job has read-only contents access. Only the key check and scanner receive the key. It runs no project scripts. The [official action](https://github.com/GitGuardian/ggshield-action/blob/60b8b0ad58c307757756e0aa127e23170ef73c2f/action.yml) pins the wrapper by commit but references the Docker image by version tag. Review that supply chain before rollout. [ggshield](https://github.com/GitGuardian/ggshield-action/tree/v1.57.0) sends scan content including code patches and possible credentials to GitGuardian's external API. Confirm repository data policy, provider terms, quota and cost before enabling it.

## Coverage and rollout

1. After approval, create a dedicated GitGuardian token with only the scan scope. Store it as the GitHub Actions repository secret `GITGUARDIAN_API_KEY`. Missing or blank values fail the job. Keep tokens out of files and logs.
2. On an authorized trusted PR, verify full history checkout without persisted credentials. The job checks the synthetic merge's parents against the event base and head. It removes the remote and pins the local target branch so [ggshield's CI range selection](https://github.com/GitGuardian/ggshield/blob/v1.57.0/ggshield/core/git_hooks/ci/commit_range.py) resolves base through merge even if the remote advances. This includes all PR commits plus the synthetic merge. The disposable checkout drops tracked files before scanning Git history to exclude candidate scanner settings and dotenv files. Normal scanner file and detection limits still apply.
3. Before requiring **GitGuardian PR scan**, verify a clean multi-commit PR and a controlled failure using an approved synthetic test pattern added then removed in separate commits. Check the first commit is flagged. Verify fork, Dependabot and missing-key failures in an approved test environment. Confirm the blocked-PR procedure is acceptable before enabling branch protection.
4. Record the PR, run link, base, head, merge SHA, expected count and scanner's “Commits to scan” count (PR count plus one), and final result. Require a completed successful scan for the current candidate. Investigate missing output, count mismatches, cancellations, skips or API failures before merging. See the [CI command reference](https://docs.gitguardian.com/ggshield-docs/reference/secret/scan/ci).

For findings, record only sanitized detector, path and commit details. Restrict log access. Revoke and rotate real exposed credentials immediately, remove them from affected history and rerun on the new head. For service or authentication failures, check availability, quota and token scope before retrying.

## Rollback

With owner approval, remove the required check first, revert the CM-100 change, remove the repository secret and revoke its dedicated token. Record the coverage gap and arrange review of pending PRs.
