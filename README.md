# ai-platform-workflows

Reusable GitHub Actions workflows, composite actions, GitOps modules and scripts for the AI Platform GitOps
repositories: `ai-platform-infra`, `ai-platform-environments`, `ai-platform-tenants` and
`ai-platform-deployments`. Design: `ai-platform-discovery-docs` design B `#workflows`, the
[plan](https://github.com/DEFRA/ai-platform-discovery-docs/blob/main/docs/async-operations-plan.md) (section 5) and the
[GitOps contract](https://github.com/DEFRA/ai-platform-infra/blob/main/docs/gitops-contract.md).

**v2** (D09, revised 25 October 2026): a portal change is a signed commit to `main`, not a pull request, and every
run reports its status as events. A person is no longer needed to merge, so `abandon`, the pull request, auto-merge,
the merge loop and `prune-op-branches.yml` are gone, and callers move to `@v2`.

## Workflows

| Workflow                     | Called from                                                      | Trigger in the caller                   | Does                                                                                                                                                                                                                                           |
| ---------------------------- | ---------------------------------------------------------------- | --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `submit-desired-state.yml`   | tenants, deployments                                             | `workflow_dispatch` (`submit.yml`)      | Admin check; validates at the pin; commits to `main` as the App (signed, `Operation-Id`, `Requested-By`, `Traceparent`); `write`, `remove` or `revert`; sends `requested`, then `committed` or `checks-failed`                                 |
| `validate-desired-state.yml` | tenants, deployments                                             | `pull_request`, `pull_request_review`   | Required check `validate-desired-state / validate` (the caller job must be named `validate-desired-state`), offline, at the pin of the one environment changed; a pull request that changes nothing under `environments/` passes once approved |
| `apply-state.yml`            | deployments (`state: platform`)                                  | push to `main`, `workflow_dispatch`     | Admin check; ruleset check; platform apply with the safeguards, a run report and events, then dispatches the tenants apply                                                                                                                     |
| `apply-state.yml`            | tenants (`state: tenants`)                                       | push to `main`, `workflow_dispatch`     | Tenants apply once the platform apply covers the pin (R5), with the safeguards, a run report and events; purges the Entra registrations it removed                                                                                             |
| `apply-state.yml`            | tenants, deployments                                             | nightly `schedule`, `workflow_dispatch` | `reconcile-all.yml`: the same with `all: true`, which applies every environment from `main`                                                                                                                                                    |
| `pause.yml`                  | tenants, deployments                                             | `workflow_dispatch` (`pause.yml`)       | Admins only: reads `AIP_PAUSED` in `{env}` and publishes `paused` or `resumed`; writes nothing                                                                                                                                                 |
| `validate-environments.yml`  | environments                                                     | `pull_request`                          | Required check `validate-environments / validate`; each environment checked by the infra release its own pin names (no pin: the latest); a merge runs nothing                                                                                  |
| `infra-checks.yml`           | infra                                                            | `pull_request`                          | Required checks `infra-checks / validate`, `lint`, `schemas`, `catalogue`, `security` (checkov)                                                                                                                                                |
| `release.yml`                | infra (`kind: infra`), environments (`kind: environments`), this | push to `main`                          | release-please; infra submits `autoPin` pins, each naming its base; this repository moves the major tag; environments makes the settings release (`vX.Y.Z`) and pins every `autoPin` environment at it                                         |
| `release-merge.yml`          | infra, environments, this                                        | `workflow_run` of the PR checks         | The App merges the release-please PR once every check `main` requires has passed                                                                                                                                                               |
| `workflow-checks.yml`        | this repository                                                  | `pull_request`                          | `actionlint` and shellcheck, unit and script tests, lint and audit                                                                                                                                                                             |

A push applies every environment whose folder changed since its last successful apply, so a run superseded
by a newer one (R1) loses nothing; a dispatch applies the environment it names; `all` applies every environment.
`environment` and `all` exclude each other.

### What a state repository calls (v2)

| Caller file         | Inputs                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `submit.yml`        | `action` (`write`, `remove`, `revert`), `environment`, `path`, `document`, `operation_id` (optional), `expected_revision` (team file, 0 for new), `expected_base` (pin: the file's blob SHA on `main`, 0 for new), `requested_by`, `trace_parent`, `cdp_request_id`. The job must keep `run-name: submit {action} {path} ({operation_id})`, which the GitOps worker finds runs by |
| `apply.yml`         | `environment`, `reason`, `allow_destroy`, `force_unlock` (the last two for admins only)                                                                                                                                                                                                                                                                                           |
| `validate.yml`      | `pull_request` and `pull_request_review`, job named `validate-desired-state`                                                                                                                                                                                                                                                                                                      |
| `pause.yml`         | `environment`                                                                                                                                                                                                                                                                                                                                                                     |
| `reconcile-all.yml` | Nightly and by engineers; calls `apply-state.yml` with `all: true` and no break-glass input. The apply keys its exemption from the admin check on this file on `main`, so it is code-owned                                                                                                                                                                                        |

`submit` commits with `createCommitOnBranch` and `expectedHeadOid`, so the file lands on the head it was validated
against or not at all. When the head has moved it stages and validates again on the new head, after one to three
seconds, up to three attempts, then ends `commit-conflict`, which it sends as a retryable `checks-failed` (kept in the run
report too, which is what the reconciler reads) so the backend resubmits it. A base that no longer matches (`expected_revision` of a team file, `expected_base` of a pin) ends
`stale-revision`; both it and `paused` commit nothing and send `checks-failed` with `failureReason.retryable: true`.
A hand run makes its own operation ID (`hand-{run ID}`) and is refused one that is passed in. A repeat dispatch of an
operation that already committed commits nothing and sends `committed` again.

### Settings: the parameters are read at the pin

An environment's parameters (`global.tfvars.json`, its `platform.tfvars.json`, and the registry's `cdp` and `entra`
for it) are read from `ai-platform-environments` at the commit its platform pin names, not from `main`, so a change
there reaches an environment only when its pin moves. The pin names a settings release of that repository (a
release-please release, `v0.1.0` first) by its tag in `settings` and the commit the tag named when it was pinned in
`settingsSha`; an apply or a validation reads at `settingsSha` and never resolves the tag, so a tag moved later
changes nothing that is applied.

- **Schema 2 pin**: at `settingsSha`. The registry is `main`'s with each environment's `cdp` and `entra` taken from
  that commit; every other field (`runner`, `writers`, `autoPin`, `refs`) is read at `main`, so an old commit cannot
  bring back a removed writer. A commit whose registry has no entry for the environment fails the run.
- **Schema 1 pin**: at the one commit `main` was at when the run resolved it, for every file, so a copy never mixes two
  commits.
- The platform apply, the tenants apply, `validate.yml` and `submit`'s staging all read this way. `resolve-apply`
  copies each environment to `config/{environment}` (one folder each, because each pin names its own settings), and
  each leg carries `settings` (the tag, null at schema 1) and `settingsSha` (the commit read).
- The run report gains `settings` (the tag; null at schema 1) and `settingsSha` (the commit read; at schema 1 the
  `main` commit resolved), added by `apply.sh` after `aip-checks run-report`, so it works at every release; a report
  without them predates the fields.

`submit` of a schema 2 pin refuses, for every writer (the Portal API, the release, an engineer by hand), before any
check and with nothing committed, in this order: `settings-not-found` (`settings` is not a tag of
`ai-platform-environments`; an annotated tag is followed to its commit), `settings-sha-mismatch` (the tag names a
commit other than `settingsSha`), `settings-not-on-main` (the comparison of `settingsSha` with `main` is not `ahead` or
`identical`, or the commit is unknown) and `release-before-settings-pin` (the named release's
`schemas/pin.schema.json` has no `schemaVersion` rule that accepts 2, or no such file). Each is sent as
`checks-failed` with that `failureReason.code` and `retryable: false`. Only the release App can create or move a `v*`
tag in `ai-platform-environments` (the `aip-release-tags` ruleset, `repo-settings.sh`). A schema 2 pin whose settings
have no registry entry or no parameter file for the environment is refused as a plain `checks-failed` before anything
is committed, so an apply can always read what a committed pin names. A GitHub read that fails commits
nothing and fails the run without a refusal event, so the reconciler dispatches it again. The ledger rules
(`previousSettings`, `settingsSha` kept when `settings` is unchanged, no schema 1 pin over a schema 2 pin) are
`aip-checks`', run as the other pin rules.

## Events

Every `submit`, apply and `pause.yml` run sends its status to the events queue as `aip.gitops.event/1`
([schema](https://github.com/DEFRA/ai-platform-infra/tree/main/schemas/messages)), one event per operation, so the
Portal API follows the run without polling GitHub:

| Run    | Events                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| submit | `requested` (adds the run to the operation), then `committed`, or `checks-failed` with a failure reason (`checks-failed`, `settings-not-found`, `settings-sha-mismatch`, `settings-not-on-main` or `release-before-settings-pin`, or the retryable `stale-revision`, `paused` or `commit-conflict`)                                                                                                                                                                 |
| apply  | `deploying` after the preflight and the pause check, then `deployed` or `deploy-failed` (with `failingTeams` and `attributable`), for each ID in the run report's `operations[].operationIds[]`; a commit with no operation ID is a `break-glass` event (with the pull request that carried it) or, with none, an `apply` event about the commit; a run with no operation is one event about the commit it applied. A superseded, empty or cancelled run sends none |
| pause  | `paused` or `resumed` for the environment                                                                                                                                                                                                                                                                                                                                                                                                                           |

An apply event names the operation's team and its file, and the commit and when it was made (`committedAt`), which it
reads from the commit with the job's `contents: read` token, because the run report holds only the commit. `deployed`
carries `appliedSha` and `resources[]`, flattened from the team's entry in the run report's `outputs.teams.value` (empty
for a removal). An event that cannot name those is not built, and the reconciler covers the gap. A test builds every
status the workflows send through `build-event` and checks it with Ajv against a copy of the schema
(`tests/fixtures/aip-gitops/event.schema.json`, byte-identical to infra's; set `AIP_INFRA_SCHEMAS` to a checkout's
`schemas/messages` to prove it), so the two cannot drift unseen.

The [`publish-event`](.github/actions/publish-event/action.yml) action first keeps each event in the run report's
`events[]` (submit and `pause.yml` upload a report that holds only them), so an event that cannot be sent is still
kept with the run. It then exchanges the job's OIDC token at Entra for a token for `AIP_EVENTS_AUDIENCE` as the events
identity (`AIP_EVENTS_CLIENT_ID`), assumes `AIP_EVENTS_ROLE_ARN` and sends to `AIP_EVENTS_QUEUE_URL` in batches of up
to 10, each event in the FIFO group of the
operation (the commit for `break-glass` and for an apply no operation asked for, the environment for `pause`) and deduplicated by the event ID. It is bounded
to 30 seconds in all, the lookups of an apply's commits and pull requests included (a lookup that outlives the budget
is aborted and the run report keeps no event), with up to 2 retries of transient failures only (a refusal is final), and is `continue-on-error`: a deploy never
fails on it. An event from a run that no
operation asked for, sent while SQS is down for the whole run, may never reach the portal history; the run report and
GitHub's run history still hold it (accepted gap, plan section 15).

## Who may dispatch

The first job of `submit`, the apply and `pause.yml` is an admin check, before any token is minted or Environment named.
It applies to `workflow_dispatch` only; a push or a schedule is not checked.

| Actor                                                                                                 | Allowed                                                                                                                                                                                                                                                                                                                                  |
| ----------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ai-platform-orchestrator[bot]`, `ai-platform-orchestrator-infradev[bot]`, `ai-platform-release[bot]` | `submit` and the apply, by exact login, and an engineer may re-run the failed jobs of such a run. Not `github-actions[bot]`: `GITHUB_TOKEN` can trigger a `workflow_dispatch`                                                                                                                                                            |
| Anyone else                                                                                           | Only with the repository admin role (`GET /repos/{owner}/{repo}/collaborators/{username}/permission`, which includes organisation and enterprise owners). A hand write, `pause.yml`, `allow_destroy` and `force_unlock` need it for both `github.actor` and `github.triggering_actor`, because a re-run keeps the first one's privileges |
| An engineer's `reconcile-all`                                                                         | Allowed when `github.workflow_ref` is `reconcile-all.yml` on `refs/heads/main` of this repository, `all` is `true` and no break-glass input is set                                                                                                                                                                                       |

## Pause

An admin sets `AIP_PAUSED` (`true` or `false`) on the `{env}` Environment of both state repositories and runs
`pause.yml`. The workflows read the variable themselves, so a lost `paused` event cannot let an automatic write through:
while it is `true`, `submit` refuses an exempt App's write (`paused`, retryable) and an apply an exempt App dispatched
reads it in a first job on `{env}` (with `deployment: false`) and, after its preflight, applies nothing and sends `deploy-failed` with the
retryable code `paused`, and records its run report with the outcome `paused` (the backend corroborates the event from
it and the reconciler reads it). Pushes and an admin's hand runs go through.

## How they are built

Every tool comes from its vendor's action: `hashicorp/setup-terraform`, `azure/login`,
`terraform-linters/setup-tflint`, `bridgecrewio/checkov-action`, `googleapis/release-please-action`,
actionlint's own image and GitHub's `actions/*`. No vendor action runs Terraform against an `azurerm`
backend (HashiCorp's `tfc-workflows-github` drives HCP Terraform); `setup-terraform` installs the CLI for
later `run` steps to call, so the apply job runs it from `apply.sh`, which adds only what is this
platform's own: re-validation (R4), the CCoE-named backend, plan-guard (R2), break-glass, the Entra purge
and the run report. Terraform signs in to Azure by OIDC through `ARM_*` variables; the purge signs in
`az` with `azure/login`. The run report's `notices` (from `aip-checks run-report --environments`, which
`apply.sh` passes the registry checkout) are printed on the job summary as a `Notices:` line, for example a
federation held back because the environment creates no team registration; an older `aip-checks` writes none.

The apply refuses to run when the state repository's rulesets are not as the design has them: `aip-machine-main`
and `aip-machine-protect` must both exist and be active, the first bypassed by the submit Apps alone and still
requiring a pull request with a code-owner review and the check, the second bypassed by no one (plan section 15,
mitigation 2). GitHub returns the bypass lists only to a caller with write access to the ruleset, so the apply
checks them only when its read-only token can see them; an admin checks them by hand with `repo-settings.sh --verify`.

| Part                                                        | What                                                                                                                                                                                                                    |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`gitops`](.github/actions/gitops/action.yml)               | Runs one command from [`src/`](src) through `actions/github-script` with its authenticated Octokit, REST API version `2026-03-10`, retries on transient errors                                                          |
| [`publish-event`](.github/actions/publish-event/action.yml) | Builds the events of a run, keeps them in the run report and sends them to the events queue                                                                                                                             |
| [`setup`](.github/actions/setup/action.yml)                 | Checks out `ai-platform-infra` at a commit, fails fast on `compat.json`, installs Terraform at `.terraform-version` with a provider cache, and the `aip-checks` CLI                                                     |
| [`src/`](src)                                               | The GitOps logic: the admin check, resolving what to apply, preflight (R1) and the ruleset check, the pause gate, submit, events, validation facts, dispatches, the release merge, the major tag and the `autoPin` pins |
| [`scripts/`](scripts)                                       | `apply.sh` (plan, apply, purge, operations, report), `desired-state.sh` (validate, stage, restage), `publish-event.sh`, `setup.sh`, `infra-checks.sh` and `setup/` (repository settings, drift)                         |

Workflows hold no inline logic: parameters reach the modules and scripts as `AIP_*` variables, never by
interpolating an expression into a script. Each job mints its own App token with only the permissions and
repositories it needs (`actions/create-github-app-token`); `submit`'s is `contents: write` on the one state
repository.

## Using them

Callers and composite actions are referenced by major tag, `DEFRA/ai-platform-workflows/...@v2`; every other
action by its major tag too (`actions/checkout@v7`). Dependabot proposes new majors after a seven-day
cooldown. Workflow inputs are the only interface; repository names follow the convention
`{owner}/ai-platform-{name}`. A caller must set `secrets: inherit`: a reusable workflow receives no secrets
otherwise, and each workflow that mints a token declares `GITOPS_APP_PRIVATE_KEY` as a required secret.
`@v1` stays tagged for callers that have not moved (`ai-platform-environments` calls it unchanged: it only
dispatches an apply, as an exempt App).

| Where                | Variables and secrets                                                                                                                                                                                                                         | Branches |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| Secret               | `GITOPS_APP_PRIVATE_KEY`, the App key, one per repository or an organisation secret                                                                                                                                                           | –        |
| Repository variables | `GITOPS_APP_CLIENT_ID` and `AZURE_TENANT_ID`, shared by every environment                                                                                                                                                                     | –        |
| Environment `{env}`  | `AZURE_CLIENT_ID`, `AZURE_SUBSCRIPTION_ID` of `id-aip-deploy-{env}`; `AIP_EVENTS_QUEUE_URL`, `AIP_EVENTS_ROLE_ARN`, `AIP_EVENTS_CLIENT_ID`, `AIP_EVENTS_AUDIENCE`; `AIP_PAUSED` (`true` or `false`, created `false`); tenants and deployments | `main`   |

Only the core environments (one per `registry.json` entry; `infradev` today) are GitHub Environments, one each, with no
prefix or suffix Environment beside them. The apply jobs use `{env}`, so Azure issues a token only to a job on `main`
in the matching Environment. `submit`, `pause.yml` and the apply's pause gate use `{env}` too, with
`deployment: false`, so they read its variables and sign in as the events identity (`id-aip-events-{env}`, no Azure
role) without creating a Deployment, which the apply reads as its baseline. An Environment variable wins over a
repository variable of the same name. In Phase 1 the one App is `ai-platform-orchestrator`.

### Adding an environment

The same steps every time, in this order; nothing is added beside the core name.

1. `ai-platform-environments`: an entry in `registry.json` and `environments/{env}/platform.tfvars.json`.
2. `ai-platform-infra`: bootstrap `{env}` (state, `id-aip-deploy-{env}`, `id-aip-events-{env}`, whose credentials trust the `{env}` Environment of the two state repositories).
3. `repo-settings.sh --environments {existing},{env}` (an admin): creates the Environment in tenants and deployments with `AIP_PAUSED=false`; then set the variables in the table above.
4. `ai-platform-tenants` and `-deployments`: `environments/{env}/` folders.
5. `repo-settings.sh --verify` exits 0.

A name is lower case letters and digits, 2 to 16 characters (`environmentName` in `src/gitops.js`), so a hyphenated name such as `infradev-events` is refused before any job can make GitHub create it.

Runners: each registry entry's `runner` decides where its apply jobs run, as standard labels
(`["ubuntu-26.04"]`, Phase 1) or a larger-runner group with Azure private networking (`{"group": "aip-{env}"}`,
the target). Changing it is a registry pull request, not a workflow change.

## Repository settings

Direct commits only work if nothing but the submit Apps can bypass the pull-request rule, so every GitOps repository
needs its rulesets. [`scripts/setup/repo-settings.sh`](scripts/setup) applies them idempotently from the JSON in
that folder (`--dry-run` prints the calls; `--verify` is a dry run that also reads the live settings and exits 1
on any difference); design B `#rulesets` is the source.

```sh
scripts/setup/repo-settings.sh --app-id {release App} --submit-app-ids {App},{infradev App} \
  --environments infradev [--admins-team aice-platform-admins] [--dry-run | --verify]
```

| Repositories                                       | `main`                                                                                                                                                                                                                                                               | Also                                                                                                                                                                                                                                                                                                                               |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ai-platform-tenants`, `-deployments`              | `aip-machine-main`: a pull request with one approval and a code-owner review, and the check `validate-desired-state / validate`; squash only; bypassed by the submit Apps alone, which commit directly. `aip-machine-protect`: no force push, no deletion; no bypass | One Environment `{env}`: `main` only, administrators cannot bypass, every other deployment branch or tag policy removed; `AIP_PAUSED=false` created in it (a pause on a retired `{env}-events` is carried over, then that Environment is removed); `aice-platform-admins` repository admin (to set `AIP_PAUSED`) on these two only |
| `ai-platform-infra`, `-workflows`, `-environments` | Pull request with one approval; the required checks of the PR workflow (`validate-environments / validate` for `-environments`); squash only; the App bypasses to merge a release PR                                                                                 | Auto-merge allowed; tag ruleset `v*` and branch ruleset `release-please--*` writable by the App only, so a release PR holds only the App's commits. In `-environments` a release is a settings release (`vX.Y.Z`, `release.yml` with `kind: environments`)                                                                         |

No administrator, person or team is ever a bypass actor, and the script stops before any write if a body would say
otherwise (plan section 15, mitigations 1 and 6). That is the limit of what it can do: a repository admin can still
delete a ruleset by hand, so `aice-platform-admins` stays small and such a change is found only by the manual
check (see Settings checks). A pull request that changes `.github/` in a state repository needs a code-owner review by
`aice-platform-admins` (the callers' `CODEOWNERS`) and the check, which passes it once it is approved.

A disabled workflow is treated as an engineer's pause: a dispatch to it fails with `workflow-disabled` and
nothing re-enables it. The script lists any disabled workflow it finds.

### Settings checks

Nothing checks the settings on a schedule. An admin runs `repo-settings.sh --verify` and
[`audit-log.sh`](scripts/setup/audit-log.sh) by hand: the second lists every ruleset, branch protection, Environment, Actions
settings, collaborator, team access, deploy key, webhook and default branch change in the last 26 hours. Each exits 1
on any difference or change. `audit-log.sh` needs a token with organisation audit-log read. An admin's own change, an
`AIP_PAUSED` update included, shows too.

## Releases

release-please tags `vX.Y.Z` from conventional commits and moves `vX` through the Git refs API.
`version.txt` is the running version that `setup` compares with an infra release's `compat.json`. The App
has no Workflows permission, so a release never edits `.github/workflows/`. A rerun of a release run that
failed after release-please made the release finds that release and finishes the major tag or the pins.
Only the release App may push to `release-please--branches--main`, and the release merge checks that the App
opened the pull request and wrote every commit on it.

The release workflows use this repository's own actions through `@v2`, so a release runs the commands of the version
that made it. The `aip-release-tags` ruleset lets only the release App create `v*` tags, so nobody could create the first
`v2` by hand: the release that made `v2.0.0` pinned the references in `release.yml` and `release-merge.yml` to the commit
that started v2 (`75aeb13`), and the App's release created `v2.0.0` and moved `v2`. `release.yml` is back on `@v2`
(its pin commands need the commands of the version called, which `75aeb13` lacks); the one reference in
`release-merge.yml` still names `75aeb13` until a follow-up change returns it.

**Pins a release writes** (`requestedBy` `app:ai-platform-orchestrator`, each serialised by the `canonical-json.js` of
an ai-platform-infra release, the bytes `submit` validates). A pin is only written where the checks that will judge it
accept it: schema 2 needs the pin schema of the release the environment runs now, and of the release the pin names, to
accept schema 2 (infra v0.16.0 and later).

- **An infra release** (`submit-auto-pins`) pins every `autoPin` environment at the new release. Over a schema 2 pin it
  carries `settings` and `settingsSha` forward and names the current `settings` as `previousSettings`. Over a schema 1
  pin, or none, it names the newest published settings release of `ai-platform-environments` (by version; drafts and
  pre-releases left out) and its tag's commit, with `previousSettings` null. Where an environment runs a release before
  schema 2, the pin stays schema 1 as before (the ledger allows schema 1 over schema 1), the job summary says so, and
  the next release writes schema 2. With no settings release published it fails naming `ai-platform-environments` and
  writes nothing, for any environment (it is only asked when some pin needs one).
- **A settings release** (`submit-settings-pins`, `kind: environments`) pins every `autoPin` environment at its current
  release with the new tag and release-please's commit, `previousSettings` its current `settings` (null over schema 1).
  An environment with no pin is left (its first pin takes the newest settings), one at this release already is left (a
  rerun writes nothing twice), and one whose pin names a commit SHA as its release, or runs a release before schema 2
  (`submit` would refuse the pin), is skipped before any dispatch with an error in the job summary, because schema 2
  needs a tag and a release that accepts it. The job's own token reads `ai-platform-environments`; an App token for
  `ai-platform-deployments` only (contents read, actions write) reads the pins and dispatches `submit`. The checks
  that serialise the pins are the newest ai-platform-infra release's (`latest-release`, exporting `AIP_INFRA_*`).
- A merge to `main` of `ai-platform-environments` pins and applies nothing.

Each pin names the pin file it was built from (`expected_base`), so a pin written meanwhile makes `submit` refuse it as
`stale-revision` instead of being overwritten with settings or a release read earlier; nothing retries it, the next
release or a portal deploy writes the pin again.

`v1` is untouched and stays for callers that have not moved.

## Development

```sh
npm ci
npm run lint
npm test          # unit tests, and the script tests in bash with fake terraform, aws, az, gh and aip-checks
actionlint
shellcheck scripts/*.sh scripts/setup/*.sh
```

The script tests need bash and jq. On Windows set `AIP_TEST_BASH` to Git Bash's `bash.exe`. The tests check every
event `publish-event` builds against a copy of `event.schema.json` from `ai-platform-infra` in
`tests/fixtures/aip-gitops/`; update it when the schema moves. New and changed modules have a coverage floor of 95
(`vitest.config.js`); the global thresholds are unchanged.

Licence: [Open Government Licence v3](LICENCE).
