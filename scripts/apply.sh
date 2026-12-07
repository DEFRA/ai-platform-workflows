#!/usr/bin/env bash
# One environment's apply job in apply-state.yml, with the apply safeguards
# of design C #safeguards:
#   apply.sh plan    re-validation on main (R4), sign-in checks, the state
#                    backend from the naming module, break-glass unlock (R6),
#                    a saved plan and plan-guard (R2)
#   apply.sh apply   applies the saved plan
#   apply.sh purge   permanently deletes the Entra registrations the apply
#                    removed, after az has signed in
#   apply.sh operations  a first run report (outcome `pending`) that names the
#                    operations this apply carries, before the plan, so the
#                    `deploying` event can name them (AC5)
#   apply.sh report  the run report (R3, R12), whatever happened before it;
#                    keeps the `events[]` publish-event has already put in the
#                    report
#
# Runs in the workspace that holds state/ (this repository), config/ (from
# ai-platform-environments) and the setup action's ai-platform-infra.
# In: AIP_STATE, AIP_ENVIRONMENT, AIP_RELEASE, AIP_ENTRA_ENABLED (platform),
#     AIP_TEAM_REGISTRATIONS (tenants), AIP_BASE,
#     AIP_INFRA, AIP_CHECKS, AIP_CONFIG, AIP_SETTINGS and AIP_SETTINGS_SHA
#     (report), AIP_OUTCOME
#     (report), the break-glass
#     AIP_BREAK_GLASS, AIP_ALLOW_DESTROY and AIP_FORCE_UNLOCK, and ARM_*.
# Out: entra_deletes in GITHUB_OUTPUT (plan), how many Entra objects the plan
#      deletes.
set -euo pipefail

state="${AIP_STATE:?}"
environment="${AIP_ENVIRONMENT:?}"
infra="${AIP_INFRA:?}"
config="$(realpath "${AIP_CONFIG:-config}")"
root="$infra/$state"
params_file="$RUNNER_TEMP/params.tfvars.json"
report_file="run-report-$environment.json"
graph="https://graph.microsoft.com/v1.0"
entra_objects='select(.type == "azuread_application" or .type == "azuread_service_principal")'
# About 9 ARM reads a second at 2 s each, well inside ARM's 25 a second per
# principal for 50 teams; azurerm and azuread serialise writes to one parent.
parallelism=20

checks() {
  node "${AIP_CHECKS:?}" "$@"
}

fail() {
  echo "::error::$1"
  exit 1
}

# Break-glass inputs are for an engineer's dispatch only, and are reported.
break_glass() {
  [[ "${AIP_BREAK_GLASS:-false}" == "true" ]] || fail "$1 is for an engineer's dispatch only"
  echo "### Break-glass: $1 by ${GITHUB_TRIGGERING_ACTOR:-unknown}" >> "$GITHUB_STEP_SUMMARY"
}

# The environment's parameters, merged and validated in one place: the one
# file the names and platform roots read.
params() {
  checks params --infra "$infra" --environments "$config" --environment "$environment" \
    --out "$params_file"
}

# The state backend's CCoE names, from the provider-free names root.
backend() {
  local vars="$RUNNER_TEMP/names.tfvars.json"
  jq -n --arg params "$params_file" '{params_file: $params}' > "$vars"
  terraform -chdir="$infra/names" init -backend=false -input=false > /dev/null
  terraform -chdir="$infra/names" apply -auto-approve -input=false -lock=false \
    -state="$RUNNER_TEMP/names.tfstate" -var-file="$vars" > /dev/null
  terraform -chdir="$infra/names" output -state="$RUNNER_TEMP/names.tfstate" -json backend
}

plan() {
  local guid='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  local name
  for name in ARM_CLIENT_ID ARM_TENANT_ID ARM_SUBSCRIPTION_ID; do
    [[ "${!name:-}" =~ $guid ]] ||
      fail "$name is not set: set AZURE_CLIENT_ID and AZURE_SUBSCRIPTION_ID on the $environment Environment and AZURE_TENANT_ID on the repository"
  done
  [[ -n "${ACTIONS_ID_TOKEN_REQUEST_URL:-}" ]] || fail "the job needs permissions: id-token: write"

  if [[ "$state" == "platform" ]]; then
    checks pin-on-main --repo state --ref "$GITHUB_SHA" --environment "$environment" \
      --infra "$infra" --environments "$config"
  else
    checks tenants-on-main --repo state --ref "$GITHUB_SHA" --environment "$environment" \
      --infra "$infra" --environments "$config"
    checks teams-variables --repo state --ref "$GITHUB_SHA" --environment "$environment" \
      --out "$root/teams.auto.tfvars.json"
  fi

  params
  local location
  location="$(backend)"
  terraform -chdir="$root" init -input=false -lockfile=readonly \
    -backend-config="resource_group_name=$(jq -r .resource_group_name <<< "$location")" \
    -backend-config="storage_account_name=$(jq -r .storage_account_name <<< "$location")" \
    -backend-config="container_name=$(jq -r .container_name <<< "$location")" \
    -backend-config="key=$state.tfstate"

  if [[ -n "${AIP_FORCE_UNLOCK:-}" ]]; then
    [[ "$AIP_FORCE_UNLOCK" =~ ^[0-9a-f-]{36}$ ]] || fail "force_unlock takes the state lease ID"
    break_glass "force_unlock of lease $AIP_FORCE_UNLOCK"
    terraform -chdir="$root" force-unlock -force "$AIP_FORCE_UNLOCK"
  fi

  local vars=(-var "release=${AIP_RELEASE:?}")
  if [[ "$state" == "platform" ]]; then
    vars+=(-var "entra_enabled=${AIP_ENTRA_ENABLED:?}" -var-file="$params_file")
  else
    # Every CDP federation takes its issuer, account and audience from here.
    local cdp
    cdp="$(jq -c --arg name "$environment" \
      '.environments[] | select(.name == $name) | .cdp // empty | {issuer, awsAccount, audience}' \
      "$config/registry.json")"
    [[ -n "$cdp" ]] || fail "registry.json has no cdp trust for $environment"
    vars+=(-var "team_registrations=${AIP_TEAM_REGISTRATIONS:?}"
      -var "environment=$environment" -var "cdp=$cdp"
      -var "platform_state=$(jq -c '. + {key: "platform.tfstate"}' <<< "$location")")
  fi
  terraform -chdir="$root" plan -input=false -lock-timeout=15m -parallelism="$parallelism" -out=tfplan "${vars[@]}"
  terraform -chdir="$root" show -json tfplan > plan.json
  echo "entra_deletes=$(jq "[.resource_changes[]? | $entra_objects | select(.change.actions | index(\"delete\"))] | length" plan.json)" >> "$GITHUB_OUTPUT"

  local guard=(--plan plan.json --state "$state")
  if [[ "$state" == "tenants" ]]; then
    guard+=(--repo state --head "$GITHUB_SHA" --environment "$environment")
    if [[ -n "${AIP_BASE:-}" ]]; then
      guard+=(--base "$AIP_BASE")
    fi
  fi
  if [[ "${AIP_ALLOW_DESTROY:-false}" == "true" ]]; then
    break_glass "allow_destroy"
    guard+=(--allow-destroy)
  fi
  checks plan-guard "${guard[@]}"
}

# jq holds its output back when it is not a terminal, so without --unbuffered
# the run log shows nothing until the apply is over; a long apply needs to be
# watched as it runs.
apply() {
  terraform -chdir="$root" apply -input=false -lock-timeout=15m -parallelism="$parallelism" -json tfplan |
    tee apply.jsonl | jq --unbuffered -r '."@message"'
}

# Entra keeps a deleted application or service principal for 30 days, and
# until then it counts towards the deploy identity's created-object limit,
# so the ones this apply deleted are deleted for good. A purge that fails
# warns rather than fails: the apply itself succeeded.
purge() {
  local ids id attempt
  mapfile -t ids < <(jq -r ".resource_changes[]? | $entra_objects
    | select(.change.actions | index(\"delete\")) | .change.before.object_id" plan.json)

  for id in "${ids[@]}"; do
    for attempt in 1 2 3; do
      if az rest --method delete --url "$graph/directory/deletedItems/$id" --only-show-errors; then
        echo "Permanently deleted Entra object $id"
        continue 2
      fi
      sleep "$((attempt * ${AIP_RETRY_SECONDS:-10}))"
    done
    echo "::warning::Entra object $id is still in deleted items; it counts towards the deploy identity's limit until Entra removes it after 30 days"
  done
}

# The run report, from whatever the earlier steps left. publish-event keeps
# every event in the report's events[] as it sends it, and checks run-report
# writes the report afresh, so the events already there are put back.
build_report() {
  local outcome="$1" events='[]'

  if [[ -f "$report_file" ]]; then
    events="$(jq -c '.events // []' "$report_file")"
  fi

  if [[ -d "$root/.terraform" ]]; then
    terraform -chdir="$root" output -json > outputs.json || rm -f outputs.json
  fi

  local args=(--repo state --head "$GITHUB_SHA" --environment "$environment" --state "$state"
    --outcome "$outcome" --release "${AIP_RELEASE:?}" --repository "$GITHUB_REPOSITORY"
    --run-id "$GITHUB_RUN_ID" --run-attempt "$GITHUB_RUN_ATTEMPT"
    --run-url "$GITHUB_SERVER_URL/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID"
    --out "$report_file")
  if [[ -n "${AIP_BASE:-}" ]]; then
    args+=(--base "$AIP_BASE")
  fi
  if [[ -f plan.json ]]; then
    args+=(--plan plan.json)
  fi
  if [[ -f apply.jsonl ]]; then
    args+=(--apply-log apply.jsonl)
  fi
  if [[ -f outputs.json ]]; then
    args+=(--outputs outputs.json)
  fi
  # The registry, so the report can say which federations wait for a team
  # registration (its notices).
  args+=(--environments "$config")
  checks run-report "${args[@]}"

  if [[ "$events" != '[]' ]]; then
    jq --argjson events "$events" '.events = $events' "$report_file" > "$report_file.tmp"
    mv "$report_file.tmp" "$report_file"
  fi

  # The settings this run read its parameters at: the release of
  # ai-platform-environments the pin names (null for a schema 1 pin) and the
  # commit they were read at (the pin's settingsSha, or for a schema 1 pin the
  # one main commit resolved by resolve-apply). Added here, not by aip-checks,
  # so it works at every release; a report without them predates the fields.
  if [[ -n "${AIP_SETTINGS_SHA:-}" ]]; then
    jq --arg settings "${AIP_SETTINGS:-}" --arg sha "$AIP_SETTINGS_SHA" \
      '.settings = (if $settings == "" then null else $settings end) | .settingsSha = $sha' \
      "$report_file" > "$report_file.tmp"
    mv "$report_file.tmp" "$report_file"
  fi
}

operations() {
  build_report pending
}

report() {
  build_report "${AIP_OUTCOME:?}"

  jq -r '"### \(.outcome)",
    "",
    "Changes: \(.changes.total.create) to add, \(.changes.total.update) to change, \(.changes.total.delete + .changes.total.replace) to destroy",
    "",
    "Operations: \([.operations[].operationIds[]] | join(", "))",
    "",
    "Failing teams: \(.failingTeams | join(", "))",
    "",
    "Entra objects in this state: \(.entraObjects // "not planned")",
    (if (.notices // []) | length > 0
      then "", "Notices: \([.notices[].message] | join("; "))"
      else empty end)' "$report_file" >> "$GITHUB_STEP_SUMMARY"
}

case "${1:-}" in
  plan | apply | purge | operations | report) "$1" ;;
  *)
    echo "usage: apply.sh plan|apply|purge|operations|report" >&2
    exit 2
    ;;
esac
