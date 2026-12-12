# Verify GitGuardian on pull requests

The installed GitGuardian App already reports **GitGuardian Security Checks** on PR heads. CM-100 adds **Verify GitGuardian PR result** to CI so reviewers can see when that result is missing or unsuccessful. Manual dispatch skips this job. A green manual run says nothing about GitGuardian.

The job reads GitHub check runs using the built-in `GITHUB_TOKEN` with only `checks: read`. It performs no checkout, runs no project code and needs no external key or additional scanner. It sends no patches to another service. Scan coverage depends on the App configuration. The job verifies the event's PR head SHA only and makes no claim about the synthetic merge commit or repository history.

## How to interpret the result

- GitHub filters by check name and App ID. CI verifies the exact name, App ID `46505`, slug `gitguardian` and head SHA on every returned run. It selects the highest run ID regardless of response order. This assumes newer runs have higher IDs. The [GitHub Checks API](https://docs.github.com/en/rest/checks/runs#list-check-runs-for-a-git-reference) does not guarantee that ordering.
- Only a completed run with conclusion `success` passes. Missing or pending results get up to 19 requests spaced 10 seconds apart, with a five-minute job limit. API errors, inconsistent identity or incomplete results, including more than 100 matching runs, fail closed. Fork and Dependabot PRs need the same evidence.
- If the job fails, inspect the App check on the exact head and confirm the installation and Checks API access. Keep findings and response bodies out of logs. Resolve findings before retrying. For delays or App reruns, rerun the verification job after the App finishes. A previous CI result is a snapshot and cannot track later App changes.

## Merge policy

This workflow does not configure branch protection. After confirming the App reports reliably for all supported PR types, consider requiring **GitGuardian Security Checks** directly from the GitGuardian App in the target branch rules. GitHub can then enforce the provider's result at merge time even if a PR changes this workflow. Confirm the expected App and SHA on a test PR before enabling the rule.
