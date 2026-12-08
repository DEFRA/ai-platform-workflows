import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import {
  dispatchWorkflow,
  gitopsRepo,
  newestPublishedRelease,
  readBlob,
  readJson,
  releaseAcceptsSchema,
  writeSummary
} from './github.js'
import { OutcomeError, pinPath } from './gitops.js'

const RELEASE_BRANCH = 'release-please--branches--main'
const RELEASE_TAG = /^(v\d+)\.\d+\.\d+$/
const COMMIT_SHA = /^[0-9a-f]{40}$/
const PASSED = new Set(['success', 'neutral', 'skipped'])

function releaseOf(env) {
  const major = RELEASE_TAG.exec(env.AIP_TAG ?? '')?.[1]

  if (!major || !COMMIT_SHA.test(env.AIP_SHA ?? '')) {
    throw new OutcomeError('failed', 'a release needs a tag vX.Y.Z and a SHA')
  }

  return { tag: env.AIP_TAG, major, sha: env.AIP_SHA }
}

async function requiredChecks(github, { owner, repo }) {
  const rules = await github.paginate(github.rest.repos.getBranchRules, {
    owner,
    repo,
    branch: 'main',
    per_page: 100
  })

  return rules
    .filter((rule) => rule.type === 'required_status_checks')
    .flatMap((rule) =>
      rule.parameters.required_status_checks.map((check) => check.context)
    )
}

// The release App opened the pull request and wrote every commit on it, so
// nobody else's change reaches main through the App's bypass. A ruleset lets
// only the App push to the release branch, which makes this unforgeable.
async function writtenByReleaseApp(github, { owner, repo }, pull, slug) {
  const bot = `${slug}[bot]`

  if (pull.user?.type !== 'Bot' || pull.user.login !== bot) {
    return false
  }

  const commits = await github.paginate(github.rest.pulls.listCommits, {
    owner,
    repo,
    pull_number: pull.number,
    per_page: 100
  })

  return commits.every((commit) => commit.author?.login === bot)
}

/**
 * merge-release: run when the pull request checks complete. The App merges
 * the open release-please pull request, as the ruleset's bypass actor, once
 * every check main requires has passed on the commit those checks ran on
 * (direction 13 October 2026, 10B), and only when the release App wrote it.
 * Nothing is merged when main requires no checks.
 *
 * Inputs: AIP_APP_SLUG, the release App.
 *
 * @param {object} input - Command context from main.js; `context.payload`
 *   is the workflow_run event.
 * @returns {Promise<{outcome: string, waiting?: string[]}>} Result.
 */
async function mergeRelease({ github, context, core, env }) {
  const { owner, repo } = context.repo
  const run = context.payload.workflow_run

  if (run?.conclusion !== 'success' || run.head_branch !== RELEASE_BRANCH) {
    return { outcome: 'not-a-release' }
  }

  const { data: pulls } = await github.rest.pulls.list({
    owner,
    repo,
    head: `${owner}:${run.head_branch}`,
    state: 'open',
    per_page: 1
  })
  const pull = pulls[0]

  if (!pull || pull.head.sha !== run.head_sha) {
    await writeSummary(core, 'not-merged', [
      'The release pull request is closed or has moved on; the checks of its new head merge it.'
    ])
    return { outcome: 'not-merged' }
  }

  if (
    !(await writtenByReleaseApp(github, context.repo, pull, env.AIP_APP_SLUG))
  ) {
    throw new OutcomeError(
      'not-merged',
      `${pull.html_url} was not written only by the release App`
    )
  }

  const required = await requiredChecks(github, context.repo)

  if (required.length === 0) {
    throw new OutcomeError(
      'not-merged',
      'main requires no status checks, so a release is never merged unchecked'
    )
  }

  const checkRuns = await github.paginate(github.rest.checks.listForRef, {
    owner,
    repo,
    ref: run.head_sha,
    per_page: 100
  })
  const waiting = required.filter(
    (name) =>
      !checkRuns.some(
        (check) =>
          check.name === name &&
          check.status === 'completed' &&
          PASSED.has(check.conclusion)
      )
  )

  if (waiting.length > 0) {
    await writeSummary(
      core,
      'waiting',
      waiting.map((name) => `- ${name}`)
    )
    return { outcome: 'waiting', waiting }
  }

  await github.rest.pulls.merge({
    owner,
    repo,
    pull_number: pull.number,
    merge_method: 'squash',
    sha: run.head_sha
  })
  await writeSummary(core, 'merged', [`Release pull request: ${pull.html_url}`])

  return { outcome: 'merged', number: pull.number }
}

/**
 * resolve-release: the release this run made. release-please reports a
 * release only on the run that creates it, so a rerun after a later step
 * failed finds the release whose tag points at this run's commit, and the
 * idempotent steps after it (major tag, pins) run again. Exports AIP_TAG and
 * AIP_SHA when there is a release.
 *
 * Inputs: AIP_CREATED, AIP_TAG and AIP_SHA from release-please;
 * GITHUB_RUN_ATTEMPT.
 *
 * @param {object} input - Command context from main.js.
 * @returns {Promise<{released: boolean, tag?: string, sha?: string}>}
 */
async function resolveRelease({ github, context, core, env }) {
  let release = env.AIP_CREATED === 'true' ? releaseOf(env) : null

  if (!release && env.GITHUB_RUN_ATTEMPT !== '1') {
    const { data: releases } = await github.rest.repos.listReleases({
      ...context.repo,
      per_page: 10
    })

    for (const candidate of releases) {
      if (!RELEASE_TAG.test(candidate.tag_name)) {
        continue
      }

      // release-please tags through the releases API: lightweight tags.
      const { data: ref } = await github.rest.git.getRef({
        ...context.repo,
        ref: `tags/${candidate.tag_name}`
      })

      if (ref.object.sha === context.sha) {
        release = releaseOf({
          AIP_TAG: candidate.tag_name,
          AIP_SHA: context.sha
        })
        break
      }
    }
  }

  if (!release) {
    return { released: false }
  }

  core.exportVariable('AIP_TAG', release.tag)
  core.exportVariable('AIP_SHA', release.sha)

  return { released: true, tag: release.tag, sha: release.sha }
}

/**
 * move-major-tag: points the major tag (v1 for v1.4.2) at the release
 * commit through the Git refs API, which needs only contents write.
 *
 * Inputs: AIP_TAG, AIP_SHA.
 *
 * @param {object} input - Command context from main.js.
 * @returns {Promise<{major: string, sha: string}>} The tag moved.
 */
async function moveMajorTag({ github, context, core, env }) {
  const { major, sha, tag } = releaseOf(env)

  try {
    await github.rest.git.updateRef({
      ...context.repo,
      ref: `tags/${major}`,
      sha,
      force: true
    })
  } catch (error) {
    if (error.status !== 422) {
      throw error
    }

    await github.rest.git.createRef({
      ...context.repo,
      ref: `refs/tags/${major}`,
      sha
    })
  }

  await writeSummary(core, `Moved ${major} to ${tag}`, [`Commit \`${sha}\`.`])

  return { major, sha }
}

const SUBMIT_WORKFLOW = 'submit.yml'

async function canonicalJsonOf(env) {
  const { canonicalJson } = await import(
    pathToFileURL(resolve(env.AIP_CANONICAL_MODULE)).href
  )

  return canonicalJson
}

// The autoPin environments of ai-platform-environments (main), each with its
// pin on main of ai-platform-deployments: the parsed pin and the blob SHA a
// write names as its base (0 before the environment's first pin). Every pin
// is read before any is written, so a refusal midway leaves none written.
// `environments` reads ai-platform-environments, `deployments` the pins.
async function autoPinCurrents({ environments, deployments }, owner) {
  const registry = await readJson(environments, {
    ...gitopsRepo(owner, 'environments'),
    path: 'registry.json',
    ref: 'main'
  })
  const currents = []

  for (const entry of registry.environments.filter((e) => e.autoPin)) {
    const blob = await readBlob(deployments, {
      ...gitopsRepo(owner, 'deployments'),
      path: pinPath(entry.name),
      ref: 'main'
    })

    currents.push({
      environment: entry.name,
      pin: blob ? JSON.parse(blob.text) : null,
      base: blob?.sha ?? '0'
    })
  }

  return currents
}

// Submits one pin through the deployments repository's submit workflow. The
// pin is serialised by the released checks' canonical-json.js, the bytes
// submit validates, and names the blob it was built from (AC20), which submit
// commits on or refuses as stale-revision: a pin written meanwhile is never
// overwritten with settings or a release read before it.
function dispatchPin(github, owner, { pin, base, canonicalJson }) {
  return dispatchWorkflow(github, {
    ...gitopsRepo(owner, 'deployments'),
    workflow: SUBMIT_WORKFLOW,
    inputs: {
      action: 'write',
      environment: pin.environment,
      path: pinPath(pin.environment),
      document: canonicalJson(pin),
      operation_id: pin.operationId,
      requested_by: pin.requestedBy,
      expected_base: base
    }
  })
}

async function submitAll(github, owner, canonicalJson, pins) {
  const lines = []

  for (const { pin, base, note = '' } of pins) {
    const url = await dispatchPin(github, owner, { pin, base, canonicalJson })

    lines.push(
      `- \`${pin.environment}\` (\`${pin.operationId}\`): ${url ?? 'started'}${note}`
    )
  }

  return lines
}

function operationIdOf(prefix, environment, tag, runId) {
  return `${prefix}-${environment}-${tag.replaceAll('.', '-')}-${runId}`
}

// Whether an infra release has a pin schema that accepts schema 2, which the
// checks run at that release (the pin in force, and the release a pin names)
// need to accept a schema 2 pin. Asked once for each release.
function schema2Check(github, owner) {
  const asked = new Map()

  return (release) => {
    if (!asked.has(release)) {
      asked.set(release, releaseAcceptsSchema(github, owner, release, 2))
    }

    return asked.get(release)
  }
}

/**
 * submit-auto-pins: after an ai-platform-infra release, submits a pin of the
 * new release for every registry entry with autoPin, through the deployments
 * repository's submit workflow (D9, D22). It writes schema 2 wherever the
 * checks that will judge the pin accept it, and schema 1 as before where they
 * would refuse it: the pin is checked by the release the environment runs now
 * and names the release being made, so schema 2 needs both to have a pin
 * schema that accepts it. The environment moves to schema 2 at the next
 * release, which the job summary says.
 *
 * A schema 2 pin carries `settings` and `settingsSha` forward from a schema 2
 * pin and names the current `settings` as `previousSettings`; but a schema 2
 * pin whose new release has no pin schema that accepts schema 2 (a rerun of an
 * older release after the move) is skipped with an error in the summary, never
 * downgraded, because the ledger refuses schema 1 over schema 2. Over a schema 1
 * pin, or none, it names the newest published settings release (by version)
 * and its tag's commit, with `previousSettings` null. With no settings
 * release published it fails naming ai-platform-environments and writes
 * nothing, for any environment (not asked when no pin needs one).
 *
 * Inputs: AIP_TAG, AIP_SHA, AIP_APP_SLUG (the pins are requested by
 * app:{slug}), AIP_CANONICAL_MODULE (path of canonical-json.js in the
 * release checkout).
 *
 * @param {object} input - Command context from main.js; `github` reads
 *   ai-platform-environments, ai-platform-infra and ai-platform-deployments
 *   and dispatches in the latter.
 * @returns {Promise<{submitted: string[]}>} The environments pinned.
 */
async function submitAutoPins({ github, context, core, env }) {
  const { tag, sha } = releaseOf(env)
  const { owner } = context.repo
  const requestedBy = `app:${env.AIP_APP_SLUG}`
  const canonicalJson = await canonicalJsonOf(env)
  const accepts = schema2Check(github, owner)
  const currents = await autoPinCurrents(
    { environments: github, deployments: github },
    owner
  )
  const plans = []
  const notes = []

  for (const { environment, pin: previous, base } of currents) {
    const carried = previous?.schemaVersion === 2
    const targetAccepts = await accepts(tag)
    let held = null

    if (carried && !targetAccepts) {
      // Schema 1 over schema 2 is refused by the ledger, so there is nothing
      // to write: a rerun of an older release after the move to schema 2.
      const message = `\`${environment}\`: error, skipped: its pin is schema 2 and ${tag} has no pin schema that accepts schema 2`

      core.error(message)
      notes.push(`- ${message}`)
      continue
    }

    if (!carried && !targetAccepts) {
      held = `${tag} has no pin schema that accepts schema 2`
    } else if (!carried && previous && !(await accepts(previous.release))) {
      held = `its pin runs ${previous.release}, whose checks refuse schema 2`
    }

    plans.push({ environment, previous, base, carried, held })
  }

  const newest = plans.some(({ carried, held }) => !carried && !held)
    ? await newestSettings(github, owner)
    : null
  const pins = plans.map(({ environment, previous, base, carried, held }) => {
    const schema2 = carried || !held
    const pin = {
      schemaVersion: schema2 ? 2 : 1,
      environment,
      release: tag,
      sha,
      previousRelease: previous?.release ?? null,
      requestedBy,
      // One operation per environment.
      operationId: operationIdOf('rel', environment, tag, context.runId),
      requestedAt: new Date().toISOString()
    }

    if (schema2) {
      Object.assign(pin, {
        previousSettings: carried ? previous.settings : null,
        settings: carried ? previous.settings : newest.tag,
        settingsSha: carried ? previous.settingsSha : newest.sha
      })
    }

    return {
      base,
      pin,
      note: held
        ? `; schema 1, as before: ${held}, and the next release writes schema 2`
        : ''
    }
  })
  const lines = [
    ...(await submitAll(github, owner, canonicalJson, pins)),
    ...notes
  ]

  await writeSummary(
    core,
    `Pins of ${tag} submitted`,
    currents.length > 0 ? lines : ['No environment has autoPin.']
  )

  return { submitted: pins.map(({ pin }) => pin.environment) }
}

async function newestSettings(github, owner) {
  const newest = await newestPublishedRelease(
    github,
    gitopsRepo(owner, 'environments')
  )

  if (!newest) {
    throw new OutcomeError(
      'failed',
      'ai-platform-environments has no published release to pin; publish a settings release first'
    )
  }

  return newest
}

/**
 * submit-settings-pins: after a settings release of ai-platform-environments,
 * submits a schema 2 pin of it for every registry entry with autoPin (D21).
 * Each environment keeps its current release (a tag) and its commit; the pin
 * names the new tag and release-please's commit, and `previousSettings` is the
 * current `settings` (null over schema 1). An environment with no pin has no
 * release to keep: its first pin takes the newest settings. One whose pin
 * names a commit SHA as its release is skipped with an error in the summary
 * (schema 2 needs a tag), as is one pinned to a schema 1 pin at an infra release
 * with no pin schema that accepts schema 2, because `submit` would refuse it
 * (the checks in force are that release's); neither is dispatched. One already
 * at this release is left, so a rerun writes nothing twice.
 *
 * Inputs: AIP_TAG, AIP_SHA (the settings release), AIP_APP_SLUG,
 * AIP_CANONICAL_MODULE (as submit-auto-pins).
 *
 * @param {object} input - Command context from main.js; `github` reads
 *   ai-platform-environments, `app` (an App token) reads and dispatches in
 *   ai-platform-deployments.
 * @returns {Promise<{submitted: string[]}>} The environments pinned.
 */
async function submitSettingsPins({ github, app, context, core, env }) {
  if (!app) {
    throw new OutcomeError(
      'failed',
      'submit-settings-pins needs an App token for ai-platform-deployments (app-token)'
    )
  }

  const { tag, sha } = releaseOf(env)
  const { owner } = context.repo
  const requestedBy = `app:${env.AIP_APP_SLUG}`
  const canonicalJson = await canonicalJsonOf(env)
  const currents = await autoPinCurrents(
    { environments: github, deployments: app },
    owner
  )
  const pins = []
  const notes = []
  const accepts = schema2Check(github, owner)

  function skip(environment, reason) {
    const message = `\`${environment}\`: error, skipped: ${reason}`

    core.error(message)
    notes.push(`- ${message}`)
  }

  for (const { environment, pin: previous, base } of currents) {
    if (!previous) {
      notes.push(
        `- \`${environment}\`: no pin yet; its first pin takes the newest settings`
      )
    } else if (!RELEASE_TAG.test(previous.release)) {
      skip(
        environment,
        'its pin names a commit SHA as its release, and a settings pin needs a release tag'
      )
    } else if (previous.settings === tag && previous.settingsSha === sha) {
      notes.push(`- \`${environment}\`: already at ${tag}`)
    } else if (
      previous.schemaVersion !== 2 &&
      !(await accepts(previous.release))
    ) {
      // `submit` would refuse it: the checks in force are this release's.
      skip(
        environment,
        `its pin runs ${previous.release}, which has no pin schema that accepts schema 2; move it to a release that does first`
      )
    } else {
      pins.push({
        base,
        pin: {
          schemaVersion: 2,
          environment,
          release: previous.release,
          sha: previous.sha,
          previousRelease: previous.release,
          previousSettings:
            previous.schemaVersion === 2 ? previous.settings : null,
          settings: tag,
          settingsSha: sha,
          requestedBy,
          operationId: operationIdOf('set', environment, tag, context.runId),
          requestedAt: new Date().toISOString()
        }
      })
    }
  }

  const lines = await submitAll(app, owner, canonicalJson, pins)
  const summary = [...lines, ...notes]

  await writeSummary(
    core,
    `Pins of settings ${tag} submitted`,
    currents.length > 0 ? summary : ['No environment has autoPin.']
  )

  return { submitted: pins.map(({ pin }) => pin.environment) }
}

export {
  mergeRelease,
  moveMajorTag,
  resolveRelease,
  submitAutoPins,
  submitSettingsPins
}
