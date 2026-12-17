# TrustedTokens catalog sync

`.github/workflows/sync-trustedtokens.yml` currently runs only on manual
`workflow_dispatch`; the daily schedule is disabled for now. GitHub only shows the UI
"Run workflow" button once the workflow exists on `dev`, the default branch, so merge
this automation into `dev` before relying on it. It:

1. Rebuilds the fork's `dev` as `upstream/dev` plus the automation files.
2. Builds the `trustedtokens` branch from **upstream** `dev`.
3. Runs `sync.ts` against `https://api.trustedtokens.eu/v1/models`.
4. Runs `bun validate` and `bun run v1:check`.
5. Pushes `trustedtokens` when its catalog changed, and publishes the report as the run
   artifact and in the job summary.

Opening the upstream pull request is manual for now: when a run reports changes, a human
opens the PR from `trustedtokens` (or from their own branch, the way the sync report
describes). Dispatch the workflow with `publish=true` to let the bot create or update
the PR instead.

The branch is based on upstream `dev`, so the automation files never appear in the
upstream pull request. When the branch already carries the same catalog, the run
refreshes the report without pushing a new commit, so it does not ask a maintainer to
approve an identical tree again.

## Publishing

By default the daily run does not touch any pull request: it pushes `trustedtokens` and
puts the report in the run summary. A human opens the release PR from that branch (or
from a fresh branch) under a trusted account, which is what makes the upstream
`Validate Models` and `PR Review Request` runs execute without approval.

To let the bot publish instead, dispatch the workflow with `publish=true`. Its PR is
titled `feat(trustedtokens): update model catalog`, and search, create and edit go
through `gh api` (REST), not `gh pr list`/`gh pr edit`: the GraphQL queries behind those
commands need project scopes that a fine-grained token usually does not have, which is
the likely reason the daily runs failed once the PR existed. Each write is retried
three times.

A run is only useful once its checks have run. The upstream repository requires a
maintainer to approve workflow runs for first-time contributors, and both the pull
request author and the actor of the triggering event are checked. A human who opens the
PR from `trustedtokens` is the event actor, so the checks start on their own; later
pushes to that branch are made by `github-actions[bot]` and can ask for approval again.

## Secrets

| Secret | Purpose |
| --- | --- |
| `TRUSTEDTOKENS_API_KEY` | Bearer key for `https://api.trustedtokens.eu/v1/models`. The key's visibility defines the catalog: a narrower key makes hidden models look removed (the sync aborts if that would delete more than a third of the catalog). |
| `TRUSTEDTOKENS_PR_TOKEN` | Technical user's GitHub token, used only by the `publish` job to create/update/close the PR in `anomalyco/models.dev`. |

`TRUSTEDTOKENS_PR_TOKEN` needs access to this fork (to delete the automation branch
when there is no drift) and to `anomalyco/models.dev` (pull requests: write). A classic
token with `repo` scope works; a fine-grained token needs `Contents: read/write` on
`TNG/trustedtokens-in-models.dev` and `Pull requests: read/write` on
`anomalyco/models.dev`. Add `Issues: write` there only if the no-drift close comment
should post; the workflow treats a missing comment permission as a warning.

## Local use

```bash
bun install
TRUSTEDTOKENS_API_KEY=... bun .github/trustedtokens/sync.ts --dry-run
TRUSTEDTOKENS_API_KEY=... bun .github/trustedtokens/sync.ts --report /tmp/report.md
bun validate
bun run v1:check
```

Options:

- `--root DIR` — catalog checkout to edit (default: current directory).
- `--dry-run` — report changes without writing.
- `--report FILE` — write the markdown report used as the PR body.
- `--baseline FILE` — previous run's remote id list (the `trustedtokens-remote-ids`
  marker, one JSON array). The workflow fills it from the open PR body.

## What it writes

- New model files are v2 TOMLs generated from the catalog API. A `base_model` is
  resolved from `models/`; models without a matching lab file are written as
  standalone entries and called out in the PR body.
- New base-model files add a `[modalities]` override when the host serves fewer
  input kinds than the lab (for example, no video), so the catalog does not
  advertise inputs the host rejects.
- The catalog slug drops the host's grouping prefixes (`tng/`, `tng-internal/`,
  `tng-embedding/`, `tng-decision/`). `tngtech/` is a lab name and is kept.
- Decision models are skipped: the host does not serve them on Chat Completions,
  and publishing them with the provider's default chat API would be broken.
- Prices are omitted: the host publishes EUR per token, while catalog cost
  tables are USD. The report says so, so reviewers do not mistake it for missing data.
- A reasoning model whose API lists a single effort level is written as
  `reasoning = { supported = true }` (always on); only a graded list becomes `effort`.
  The sync's own `# Reasoning: ...` header line is refreshed to match; hand-probed
  header lines are left alone.
- Existing files keep their hand-written header comments. Only served context and
  missing API facts are refreshed; hand-probed reasoning controls are left alone.
- Models missing from `/v1/models` are deleted. The sync aborts if the API returns
  fewer than 10 models or would delete more than `max(2, one third)` of the local
  catalog, so a truncated or narrower-key response cannot wipe it.
- A standalone chat entry states `temperature`, `top_p` and `top_k` from the
  catalog's `supported_parameters` when the file has no authored value.
- A host's context is never raised above the lab's documented window. A larger context
  from the catalog API is reported and ignored (it is usually a rounded host maximum);
  a smaller one is still written as the host's override.
- The PR body stores the last remote id list in a hidden marker. A model that the
  API stops listing before its proposal was merged is withdrawn from the proposal
  and reported, so an open PR does not make every later run fail. A large
  simultaneous drop still aborts, because that is what a partial response looks like.
