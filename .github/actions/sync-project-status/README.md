# Sync Project Status

A composite GitHub Action that sweeps open issues and PRs from every in-scope
org repo into an org-level ProjectV2 (issues with Status `Triage`, PRs with a
blank Status), then keeps the `Status` field in sync for issues belonging to
more than one org-level ProjectV2.

## Explanation

### What it does

Each run has two phases.

1. Sweep. Lists open issues, and open PRs when `sweepPullRequests` is on
   (the default), in every non-archived repo that the
   `exclude_from_project_management` org custom property doesn't mark as
   excluded, paging per repo.
   - Only issues and PRs created within `maxIssueAgeHours` (default 2) are
     considered, so an older one removed from the project stays out
   - Issues missing from the sweep project (`sweepProject`, default 84) are
     added and given Status `Triage`
   - PRs missing from the sweep project are added with a blank Status.
     Drafts and bot-authored PRs are included, as are PRs that close an
     issue already in the project
   - Items with a blank Status in a `triageProjects` project (default
     84, 54, 85) are set to `Triage`. Places-surge (78) is never written
   - Pull requests are never set to `Triage`
   - Issues that already have a Status in any project are left alone, so
     `Triage` never outranks a real status in the sync below
   - Each item's Status is re-read right before the write, and an item that
     gained a Status since the fetch is left unchanged
   - A failure on one item is logged and the run continues
   - The run fails if the custom property isn't defined, so an unapplied
     definition can't put excluded repos in scope
2. Sync. ProjectsV2 has no workflow trigger for field edits, so this runs as
   a scheduled batch job. For each issue that is an item in two or more of
   the configured projects:

- If statuses differ, the most recently updated `Status` wins (based on the
  field value's `updatedAt`) and is copied to the other projects
- Status option names are matched case-insensitively, so `In Progress` and
  `In progress` count as already in sync. `Blocked` and `Needs Input` are
  treated as the same status, because places-surge still uses `Blocked`
- A status set in only one project propagates to projects where it's unset
- Archived items, items in only one project, and items with no status
  anywhere are ignored
- Pull requests are skipped: the sync never writes a PR's Status
- A mismatch whose status name has no matching option in the target project
  is logged as a warning and skipped

### Failure handling

GitHub's API has outages and transient `INTERNAL` errors. The action handles
them like this:

- Project reads, live Status checks, item additions, and sync Status writes
  make up to four total attempts for HTTP 5xx, HTTP 429, and GraphQL `INTERNAL`
  errors, with 1, 2, and 4 second waits. Other errors fail on the first attempt.
  Repository issue/PR listings and guarded Triage writes are not retried.
- If the initial project read fails after retries, the run fails before any
  writes. If the post-sweep reload fails, the run stops before syncing, but
  sweep writes may already have happened. Neither case plans a sync from
  incomplete items. The log names the project and error type, plus the
  GitHub request ID when available.
- A failed sync Status change is logged as a warning and the remaining
  changes continue. The run fails at the end if any sync change failed, and
  the job summary counts those changes as `failed`. Failed item additions
  and Triage writes are counted and logged but do not by themselves fail
  the run.

The GraphQL/IO code lives in `src/projects.js`; the planning logic in
`src/plan.js` is pure and side-effect free.

### Why a GitHub App

The default `GITHUB_TOKEN` cannot read or write org-level ProjectsV2. This
action mints an installation token from a dedicated GitHub App, which needs:

- Organization permissions: Projects read & write, Custom properties read
- Repository permissions: Issues read, Pull requests read

## How-to guides

### Run on a schedule (how this repo uses it)

See [`sync-project-status.yml`](../../workflows/sync-project-status.yml):
checkout this repo, assume a narrow OIDC role, fetch the app PEM from AWS
Secrets Manager, then reference the action locally. The role, secret, and
GitHub App are managed in `omf-github-terraform`.

```yaml
on:
  schedule:
    - cron: "17 * * * *"
  workflow_dispatch:
    inputs:
      dry_run:
        type: boolean
        default: false

jobs:
  sync:
    runs-on: ubuntu-slim
    permissions:
      contents: read
      id-token: write # for OIDC authentication with AWS
    steps:
      - uses: actions/checkout@v7
        with:
          persist-credentials: false

      - uses: aws-actions/configure-aws-credentials@v6
        with:
          aws-region: us-west-2
          role-to-assume: arn:aws:iam::816069134238:role/gha-project-manager-secrets-reader

      - uses: aws-actions/aws-secretsmanager-get-secrets@v3
        with:
          secret-ids: |
            PROJECT_MANAGER_PEM, omf-github-terraform/project-manager/pem

      - uses: ./.github/actions/sync-project-status
        with:
          clientId: "Iv23limfwiJlCIqHPHrd" # overture-project-manager app, not sensitive
          privateKey: ${{ env.PROJECT_MANAGER_PEM }}
          dryRun: ${{ inputs.dry_run || 'false' }}
```

### Dry run

Trigger the workflow manually with `dry_run` checked, or pass
`dryRun: "true"` to the action. Intended changes are logged but not applied.

## Reference

### Inputs

- `clientId` (**required**): Client ID of the GitHub App used to mint the
  installation token.
- `privateKey` (**required**): Private key for the app. Must come from an
  already-masked source (a GitHub Actions secret, or
  `aws-actions/aws-secretsmanager-get-secrets` as this repo does): the
  action re-masks the value line-by-line as defense in depth, but it cannot
  mask the value's handling before it arrives as an input. Include the full
  PEM block with a trailing newline.
- `projectNumbers` (optional): Comma-separated org project numbers to sync.
  Defaults to `84,78,54,85` (Overture, places-surge, CloudDevOps, Road to
  schema v2.0.0 and extensions).
- `dryRun` (optional): `"true"` to log intended changes without applying
  them. Defaults to `"false"`.
- `excludeProperty` (optional): Name of the org custom property that marks a
  repo as excluded from the sweep. Defaults to
  `exclude_from_project_management`.
- `sweepProject` (optional): Project number the sweep adds issues and PRs
  to. Defaults to `84`. Must be in `projectNumbers`.
- `sweepPullRequests` (optional): `"true"` to also add open PRs to
  `sweepProject` with a blank Status; `"false"` sweeps issues only.
  Defaults to `"true"`.
- `triageProjects` (optional): Comma-separated project numbers whose blank
  Status defaults to `Triage`. Defaults to `84,54,85`. Must be a subset of
  `projectNumbers`; projects without a `Triage` option are skipped with a
  warning.
- `maxIssueAgeHours` (optional): The sweep only adds issues and PRs created
  within this many hours. Defaults to `2`. The sweep runs hourly, so one
  skipped or failed run can leave items unadded; raise it if that matters. `0` removes the limit.

This action has no outputs. Results are logged, with a summary notice at the
end, and a job summary table counts changes by repo, action, and result.
Issue and PR adds are counted on separate rows.

Run logs and summaries are public in a public repo, so private repos are
never named: log lines show `(private repos) #<number>`, and the summary
aggregates them into one row. This holds at debug level too, and API error
text for private repos is withheld because it can quote repo names. A repo
with unknown visibility is treated as private.

### Conflict resolution

Last write wins: whichever project's `Status` was edited most recently is the
source of truth for that item on each run. Between runs, conflicting edits in
different projects are resolved in favor of the later edit.
