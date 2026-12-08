/* eslint-disable no-template-curly-in-string -- these tests match GitHub Actions expressions in the workflow files */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { runScripts } from '../helpers/run-scripts.js'
const ROOT = join(import.meta.dirname, '../..')
const WORKFLOWS = join(ROOT, '.github/workflows')
const ACTIONS = join(ROOT, '.github/actions')

function read(path) {
  return readFileSync(join(ROOT, path), 'utf8')
}

// The text of one top-level job, up to the next job.
function job(file, name) {
  const text = read(`.github/workflows/${file}`)
  const start = text.search(new RegExp(`^ {2}${name}:\\n`, 'm'))
  const rest = text.slice(start + 1)
  const end = rest.search(/^ {2}[a-z][a-z-]*:\n/m)

  return end === -1 ? rest : rest.slice(0, end)
}

function everyFile() {
  const files = readdirSync(WORKFLOWS).map(
    (file) => `.github/workflows/${file}`
  )

  for (const action of readdirSync(ACTIONS)) {
    files.push(`.github/actions/${action}/action.yml`)
  }

  return files
}

describe('every workflow and action', () => {
  test.each(everyFile())('%s calls this repository only at v2', (file) => {
    expect(read(file)).not.toMatch(/ai-platform-workflows\/[^\s]+@v1\b/)
  })

  test.each(everyFile())(
    '%s never puts an expression in a run script (injection)',
    (file) => {
      const scripts = runScripts(read(file))

      expect(scripts.filter((script) => script.includes('${{'))).toEqual([])
    }
  )

  test('finds the whole of a run script, in every form, so an expression on a later line is caught', () => {
    const yaml = [
      'steps:',
      '  - run: echo ${{ inputs.a }}',
      '  - run: |',
      '      echo safe',
      '      echo ${{ inputs.b }}',
      '    name: after',
      '  - name: keyed',
      '    run: >-',
      '      echo safe',
      '',
      '      echo ${{ inputs.c }}',
      '    env:',
      '      X: ${{ inputs.d }}',
      '  - name: plain',
      '    run: bash "$AIP_SCRIPTS/apply.sh" plan',
      '  - run: |+',
      '      echo ${{ inputs.e }}'
    ].join('\n')

    expect(runScripts(yaml)).toEqual([
      'echo ${{ inputs.a }}',
      'echo safe\necho ${{ inputs.b }}',
      'echo safe\n\necho ${{ inputs.c }}',
      'bash "$AIP_SCRIPTS/apply.sh" plan',
      'echo ${{ inputs.e }}'
    ])
  })

  test('does not take a step env value for a script', () => {
    const yaml =
      '  - run: |\n      echo ok\n    env:\n      X: ${{ inputs.d }}\n'

    expect(runScripts(yaml).join('')).not.toContain('${{')
  })

  test('the actions a workflow here calls exist', () => {
    const wanted = new Set()

    for (const file of everyFile()) {
      for (const [, name] of read(file).matchAll(
        /ai-platform-workflows\/\.github\/actions\/([a-z-]+)@v2/g
      )) {
        wanted.add(name)
      }
    }

    expect([...wanted].sort()).toEqual(['gitops', 'publish-event', 'setup'])
    for (const name of wanted) {
      expect(existsSync(join(ACTIONS, name, 'action.yml'))).toBe(true)
    }
  })

  test('nothing is left of the pull request flow in the state workflows', () => {
    // release.yml and release-merge.yml still open and merge the release
    // pull request of ai-platform-infra and this repository.
    const stateFiles = everyFile().filter(
      (file) => !/release/.test(file) && !/infra-checks/.test(file)
    )

    for (const file of stateFiles) {
      expect(read(file)).not.toMatch(
        /abandon|enablePullRequestAutoMerge|pull-requests: write|permission-pull-requests|op\/\{/
      )
    }
    expect(existsSync(join(WORKFLOWS, 'prune-op-branches.yml'))).toBe(false)
  })
})

describe('submit-desired-state.yml', () => {
  const file = 'submit-desired-state.yml'

  test('takes revert, cdp_request_id and expected_base, and an optional operation_id', () => {
    const text = read(`.github/workflows/${file}`)

    expect(text).toMatch(/description: write, remove or revert\./)
    expect(text).toMatch(/^ {6}cdp_request_id:$/m)
    expect(text).toMatch(/^ {6}expected_base:$/m)
    expect(text).toMatch(
      /^ {6}operation_id:\n(?: {8}.+\n)*? {8}required: false$/m
    )
  })

  test('runs in the {env} Environment without a Deployment, with no pull-requests permission', () => {
    const submit = job(file, 'submit')

    expect(submit).toMatch(
      /^ {4}environment:\n {6}name: \$\{\{ inputs\.environment \}\}\n {6}deployment: false$/m
    )
    expect(submit).toMatch(
      /^ {4}permissions:\n {6}contents: read\n {6}id-token: write\n {4}env:/m
    )
    expect(submit).not.toContain('pull-requests')
    expect(submit).toContain('queue: max')
  })

  test('mints a token that can only write contents', () => {
    const writer = read(`.github/workflows/${file}`).match(
      /id: writer\n(?:.*\n)*?\n/
    )[0]

    expect(writer).toContain('permission-contents: write')
    expect(writer).not.toMatch(/permission-(?!contents)/)
  })

  test('checks who dispatched before it mints a token or names an Environment', () => {
    const access = job(file, 'access')

    expect(access).toContain('command: admin-check')
    expect(access).toContain('AIP_ADMIN_SCOPE: submit')
    expect(access).not.toContain('create-github-app-token')
    expect(job(file, 'submit')).toMatch(/^ {4}needs: access$/m)
  })

  test('sends requested, committed and every retryable refusal, a commit conflict included', () => {
    const text = job(file, 'submit')

    for (const status of ['requested', 'committed', 'checks-failed']) {
      expect(text).toMatch(new RegExp(`status: ${status}$`, 'm'))
    }
    // Contract C4: stale-revision, paused and commit-conflict are the codes
    // the backend resubmits. Left unsent, the reconciler finds a failed run
    // with no recorded refusal and reports it as a final submit-failed. The
    // refusals of a schema 2 pin (settings release not found, its commit not
    // the pinned one, not on main, a release before schema 2) are final, and
    // are sent the same way.
    expect(text).toContain(
      `contains(fromJSON('["checks-failed","stale-revision","paused","commit-conflict","settings-not-found","settings-sha-mismatch","settings-not-on-main","release-before-settings-pin"]'), env.AIP_FAILURE_CODE)`
    )
  })

  test('uploads a report that holds only the events', () => {
    expect(job(file, 'submit')).toContain(
      'name: run-report-${{ inputs.environment }}.json'
    )
  })
})

describe('apply-state.yml', () => {
  const file = 'apply-state.yml'

  test('takes all, for reconcile-all, and keeps the break-glass inputs', () => {
    const text = read(`.github/workflows/${file}`)

    expect(text).toMatch(/^ {6}all:\n(?: {8}.+\n)*? {8}type: boolean$/m)
    expect(text).toMatch(/^ {6}allow_destroy:$/m)
    expect(text).toMatch(/^ {6}force_unlock:$/m)
  })

  test('checks who dispatched before it mints a token or resolves anything, passing the caller workflow for reconcile-all', () => {
    const resolve = job(file, 'resolve')
    const check = resolve.indexOf('command: admin-check')

    expect(check).toBeGreaterThan(-1)
    expect(check).toBeLessThan(resolve.indexOf('create-github-app-token'))
    expect(check).toBeLessThan(resolve.indexOf('command: resolve-apply'))
    expect(resolve).toContain('AIP_ADMIN_SCOPE: apply')
    expect(resolve).toContain('AIP_WORKFLOW_REF: ${{ github.workflow_ref }}')
    expect(resolve).toContain(
      "AIP_BREAK_GLASS_INPUTS: ${{ inputs.allow_destroy || inputs.force_unlock != '' }}"
    )
    expect(resolve).not.toMatch(/^ {4}needs:/m)
    expect(read(`.github/workflows/${file}`)).not.toMatch(/^ {2}access:$/m)
  })

  test('reads each environment pause in its {env} Environment, without a Deployment, before the apply starts', () => {
    const gate = job(file, 'gate')

    expect(gate).toMatch(
      /^ {4}environment:\n {6}name: \$\{\{ matrix\.environment \}\}\n {6}deployment: false$/m
    )
    expect(gate).toContain('command: pause-gate')
    expect(job(file, 'apply')).toMatch(/^ {4}needs: \[resolve, gate\]$/m)
  })

  test('reads each environment its own settings: a config folder per environment, and the release tag and commit in the run report', () => {
    const resolve = job(file, 'resolve')
    const apply = job(file, 'apply')

    // resolve-apply copies to config/{environment}; the artifact holds them all.
    expect(resolve).toContain('AIP_CONFIG: config\n')
    expect(apply).toContain('AIP_CONFIG: config/${{ matrix.environment }}\n')
    expect(apply).toContain('AIP_SETTINGS: ${{ matrix.settings }}\n')
    expect(apply).toContain('AIP_SETTINGS_SHA: ${{ matrix.settingsSha }}\n')
  })

  test('the apply job runs in the Environment with a Deployment, the baseline of the next apply', () => {
    expect(job(file, 'apply')).toMatch(
      /^ {4}environment:\n {6}name: \$\{\{ matrix\.environment \}\}\n {4}[a-z]/m
    )
  })

  test('only the apply job may read pull requests, so a break-glass commit keeps its PR URL', () => {
    expect(job(file, 'apply')).toMatch(
      /^ {4}permissions:\n {6}contents: read\n {6}deployments: read\n {6}id-token: write\n(?: {6}#.*\n)* {6}pull-requests: read\n/m
    )

    for (const other of ['resolve', 'gate', 'tenants']) {
      expect(job(file, other)).not.toContain('pull-requests')
    }

    expect(read(`.github/workflows/${file}`)).not.toMatch(
      /pull-requests: write/
    )
  })

  test('the ruleset check gets a token that can read the rulesets, and only that', () => {
    const checker = read(`.github/workflows/${file}`).match(
      /id: checker\n(?:.*\n)*?\n/
    )[0]

    expect(checker).toContain('permission-administration: read')
    expect(checker).not.toMatch(/permission-(?!administration)/)
    expect(job(file, 'apply')).toContain(
      'app-token: ${{ steps.checker.outputs.token }}'
    )
  })

  test('sends deploying after the pause check, and deployed or deploy-failed after the report, each once', () => {
    const text = job(file, 'apply')
    const order = [
      'command: preflight',
      'apply.sh" operations',
      'command: held',
      'status: deploy-failed',
      'status: deploying',
      'apply.sh" plan',
      'apply.sh" apply',
      'apply.sh" report',
      "'deployed' || 'deploy-failed'"
    ].map((marker) => text.indexOf(marker))

    expect(order.every((at) => at > 0)).toBe(true)
    expect([...order].sort((a, b) => a - b)).toEqual(order)
  })

  test('sends nothing for a cancelled run or one stopped at its preflight, nor when held', () => {
    const text = job(file, 'apply')
    const final = text.match(
      /Tell the Portal API how the apply ended\n {8}if: >-\n((?: {10}.+\n)+)/
    )[1]

    expect(final).toContain('!cancelled()')
    expect(final).toContain("steps.preflight.outcome == 'success'")
    expect(final).toContain("env.AIP_HELD != 'true'")
  })

  test('holds back plan and apply while the environment is paused for an App, but still writes the report, as paused', () => {
    const text = job(file, 'apply')

    for (const step of ['id: plan', 'id: apply']) {
      expect(text).toMatch(
        new RegExp(`${step}\\n {8}if: env\\.AIP_HELD != 'true'`)
      )
    }

    // The backend corroborates a paused deploy-failed from a report whose
    // outcome is `paused`, and the reconciler reads it the same way; a report
    // left `pending` is dropped and the apply is dispatched again.
    const report = text.match(
      /- name: Run report \(R3, R12\)\n {8}if: ([^\n]+)\n {8}env:\n {10}AIP_OUTCOME: ([^\n]+)\n/
    )

    expect(report[1]).toBe("always() && env.AIP_SCRIPTS != ''")
    expect(report[2]).toBe(
      "${{ env.AIP_HELD == 'true' && 'paused' || (steps.apply.outcome == 'success' && 'success' || 'failure') }}"
    )
  })

  test('ends a held run as failed, last, so GitHub records no successful Deployment of an unapplied commit', () => {
    const text = job(file, 'apply')
    const step =
      /- name: End a held run as failed\n {8}if: env\.AIP_HELD == 'true'\n {8}uses: [^\n]+\n {8}with:\n {10}command: end-held\n+$/

    expect(text).toMatch(step)
  })
})

// "Re-run failed jobs" reuses a successful `access` job, so a repository
// writer could retry an admin's run and the admin check would still hold the
// first actor. The privileged job checks again, as its first step, with the
// actor of this attempt (github.triggering_actor).
describe.each([
  ['submit-desired-state.yml', 'submit', 'submit'],
  ['apply-state.yml', 'apply', 'apply'],
  ['pause.yml', 'pause', 'pause']
])('%s, on a re-run of failed jobs', (file, name, scope) => {
  const text = job(file, name)
  const first = text
    .slice(text.search(/^ {4}steps:\n/m))
    .split('\n')
    .filter((line) => !line.trim().startsWith('#'))

  test(`the ${name} job checks who ran it as its first step, before a token, an event or Terraform`, () => {
    expect(first[1]).toBe('      - name: Check who ran this attempt')
    expect(first.slice(1, 12).join('\n')).toContain('command: admin-check')
    expect(first.slice(1, 14).join('\n')).toContain(`AIP_ADMIN_SCOPE: ${scope}`)
  })

  test('with both actors, so the one who re-ran it is the one checked', () => {
    const step = first.slice(1, 20).join('\n')

    expect(step).toContain('AIP_ACTOR: ${{ github.actor }}')
    expect(step).toContain(
      'AIP_TRIGGERING_ACTOR: ${{ github.triggering_actor }}'
    )
  })
})

describe('apply-state.yml, on a re-run of failed jobs', () => {
  test('the apply job passes the break-glass inputs and the caller workflow to its own check', () => {
    const step = job('apply-state.yml', 'apply')
      .split('steps:\n')[1]
      .split('- id: checker')[0]

    expect(step).toContain(
      "AIP_BREAK_GLASS_INPUTS: ${{ inputs.allow_destroy || inputs.force_unlock != '' }}"
    )
    expect(step).toContain('AIP_ALL: ${{ inputs.all }}')
    expect(step).toContain('AIP_WORKFLOW_REF: ${{ github.workflow_ref }}')
    expect(step).toContain('AIP_ENVIRONMENT: ${{ inputs.environment }}')
  })
})

describe('pause.yml', () => {
  const file = 'pause.yml'

  test('is a reusable workflow that takes the environment', () => {
    const text = read(`.github/workflows/${file}`)

    expect(text).toContain('  workflow_call:')
    expect(text).toMatch(
      /^ {6}environment:\n(?: {8}.+\n)*? {8}required: true$/m
    )
  })

  test('is for admins, checked before the Environment is named', () => {
    expect(job(file, 'access')).toContain('AIP_ADMIN_SCOPE: pause')
    expect(job(file, 'pause')).toMatch(/^ {4}needs: access$/m)
  })

  test('announces paused or resumed from AIP_PAUSED and writes nothing', () => {
    const pause = job(file, 'pause')

    expect(pause).toContain(
      "status: ${{ vars.AIP_PAUSED == 'true' && 'paused' || 'resumed' }}"
    )
    expect(pause).toMatch(
      /^ {4}permissions:\n {6}contents: read\n {6}id-token: write$/m
    )
    expect(pause).toContain('AIP_EVENT_SOURCE: pause')
  })
})

describe('validate-desired-state.yml', () => {
  test('skips the file checks for a pull request that changes nothing under environments/', () => {
    const text = read('.github/workflows/validate-desired-state.yml')

    expect(text.match(/if: env\.AIP_SKIP_VALIDATION != 'true'/g)).toHaveLength(
      3
    )
    expect(text).toMatch(/^ {4}name: validate$/m)
  })
})

describe('the publish-event action', () => {
  const action = read('.github/actions/publish-event/action.yml')

  test('takes the inputs the contract names', () => {
    for (const input of [
      'status',
      'operation-ids',
      'run-report',
      'failure-code',
      'failure-message'
    ]) {
      expect(action).toMatch(new RegExp(`^ {2}${input}:$`, 'm'))
    }
  })

  test('never fails a deploy: every step after the build is continue-on-error', () => {
    expect(action.match(/continue-on-error: true/g)).toHaveLength(2)
  })

  test('signs in inside the script, under its deadline, not in a step of its own', () => {
    expect(action).not.toContain('azure/login')
    expect(action).toContain('scripts/publish-event.sh')
  })
})

describe('release.yml', () => {
  const file = '.github/workflows/release.yml'
  const text = read(file)

  // The one step that holds a marker.
  function step(marker) {
    const found = text.split(/^(?= {6}- )/m).filter((s) => s.includes(marker))

    expect(found).toHaveLength(1)

    return found[0]
  }

  test('runs the commands of the version it is called at, not of the first v2 commit', () => {
    expect(text).not.toMatch(/actions\/gitops@[0-9a-f]{40}/)
    // resolve-release, move-major-tag, submit-auto-pins, latest-release and
    // submit-settings-pins.
    expect(text.match(/actions\/gitops@v2/g)).toHaveLength(5)
  })

  test('an infra release submits the auto pins with a token for the two repositories it reads and the one it dispatches in', () => {
    const pinner = step('id: pinner')

    expect(pinner).toContain("if: inputs.kind == 'infra' && env.AIP_TAG != ''")
    expect(pinner).toContain(
      'repositories: ai-platform-environments,ai-platform-deployments'
    )
    expect(step('command: submit-auto-pins')).toContain(
      "if: steps.pinner.outcome == 'success'"
    )
  })

  test('an environments release submits the settings pins with a token that reads and dispatches in ai-platform-deployments only', () => {
    const pinner = step('id: settings-pinner')

    expect(pinner).toContain(
      "if: inputs.kind == 'environments' && env.AIP_TAG != ''"
    )
    expect(pinner).toContain('repositories: ai-platform-deployments\n')
    expect(pinner).toContain('permission-contents: read')
    expect(pinner).toContain('permission-actions: write')
    expect(pinner.match(/permission-[a-z-]+/g).sort()).toEqual([
      'permission-actions',
      'permission-contents'
    ])

    const submit = step('command: submit-settings-pins')

    expect(submit).toContain("if: steps.settings-pinner.outcome == 'success'")
    expect(submit).toContain(
      'app-token: ${{ steps.settings-pinner.outputs.token }}'
    )
    // The settings release is in AIP_TAG and AIP_SHA: the infra release that
    // supplies the canonical serialisation must not replace them.
    expect(submit).toContain(
      'AIP_CANONICAL_MODULE: release/checks/src/canonical-json.js'
    )
    expect(step('command: latest-release')).toContain(
      "if: steps.settings-pinner.outcome == 'success'"
    )
  })

  test('reads the canonical serialisation from the newest infra release, in the same folder an infra release reads its own', () => {
    const checkout = step(
      'repository: ${{ github.repository_owner }}/ai-platform-infra'
    )

    expect(checkout).toContain('ref: ${{ env.AIP_INFRA_SHA }}')
    expect(checkout).toContain('path: release')
    expect(checkout).toContain('persist-credentials: false')
  })
})

describe('validate-environments.yml', () => {
  const file = 'validate-environments.yml'
  const text = read(`.github/workflows/${file}`)

  test('dispatches nothing after a merge: no push job, no dispatch command, no actions write', () => {
    expect(text).not.toContain("github.event_name == 'push'")
    expect(text).not.toContain('dispatch-changed-environments')
    expect(text).not.toMatch(/permission-actions|actions: write/)
  })

  test('plans what each environment is validated at before anything is checked out', () => {
    const plan = job(file, 'plan')

    expect(plan).toContain("if: github.event_name == 'pull_request'")
    expect(plan).toContain('command: plan-environments-validation')
    expect(plan).toContain('app-token: ${{ steps.reader.outputs.token }}')
    expect(plan).toContain(
      'matrix: ${{ toJSON(fromJSON(steps.plan.outputs.result).matrix) }}'
    )
    // Reads the pins in ai-platform-deployments and the releases of
    // ai-platform-infra; nothing is written.
    expect(plan).toContain(
      'repositories: ai-platform-deployments,ai-platform-infra'
    )
    expect(plan.match(/permission-[a-z-]+: [a-z]+/g)).toEqual([
      'permission-contents: read'
    ])
  })

  test('checks each release group with the checks of that release, over the environments of the group only', () => {
    const check = job(file, 'check')

    expect(check).toMatch(/^ {4}needs: plan$/m)
    expect(check).toContain(
      'matrix: ${{ fromJSON(needs.plan.outputs.matrix) }}'
    )
    expect(check).toContain('fail-fast: false')
    expect(check).toContain('sha: ${{ matrix.sha }}')
    expect(check).toContain('AIP_ENVIRONMENTS: ${{ matrix.environments }}')
    expect(check).toContain('command: stage-environments')
    expect(check).toContain(
      'run: node "$AIP_CHECKS" environments --infra "$AIP_INFRA" --environments "$AIP_CONFIG" --reject-placeholders'
    )
  })

  test('keeps the required check name validate, which fails unless every release group passed', () => {
    const validate = job(file, 'validate')

    expect(validate).toMatch(/^ {4}name: validate$/m)
    expect(validate).toMatch(/^ {4}needs: \[plan, check\]$/m)
    expect(validate).toContain(
      "if: always() && github.event_name == 'pull_request'"
    )
    expect(validate).toContain(
      "if: contains(needs.*.result, 'failure') || contains(needs.*.result, 'cancelled')"
    )
    expect(validate).toMatch(/^ {4}permissions: \{\}$/m)
  })
})

describe('workflow-checks.yml', () => {
  test('shellchecks the scripts, the setup scripts included', () => {
    expect(read('.github/workflows/workflow-checks.yml')).toContain(
      'shellcheck scripts/*.sh scripts/setup/*.sh'
    )
  })
})
