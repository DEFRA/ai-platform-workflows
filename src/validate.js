import {
  configDir,
  readJson,
  writeEnvironmentsConfig,
  writeSummary
} from './github.js'
import {
  createSettingsReader,
  kindOf,
  OutcomeError,
  pinnedRelease,
  pinPath,
  refuseMalformedRelease,
  refuseMalformedSettings,
  refuseReleaseBeforeSettingsPin,
  refuseSettingsWithoutEnvironment,
  refuseUnpublishedSettings
} from './gitops.js'

const ENVIRONMENT_FOLDER = /^environments\/([a-z][a-z0-9]{1,15})\//

function changedEnvironments(files) {
  const paths = files.flatMap((file) =>
    [file.filename, file.previous_filename].filter(Boolean)
  )

  return [
    ...new Set(
      paths.map((path) => ENVIRONMENT_FOLDER.exec(path)?.[1]).filter(Boolean)
    )
  ]
}

// Reviewers whose latest approving or withdrawing review is an approval of the
// head commit. A comment-only review changes no one's vote on GitHub, so it is
// ignored (it does not withdraw an approval).
function approversOf(reviews, headSha) {
  const latest = new Map()

  for (const review of reviews) {
    if (
      review.commit_id === headSha &&
      review.user &&
      review.state !== 'COMMENTED' &&
      review.state !== 'PENDING'
    ) {
      latest.set(review.user.login, review.state)
    }
  }

  return [...latest]
    .filter(([, state]) => state === 'APPROVED')
    .map(([login]) => login)
}

function touchesEnvironments(files) {
  return files.some((file) =>
    [file.filename, file.previous_filename]
      .filter(Boolean)
      .some((path) => path.startsWith('environments/'))
  )
}

async function approversOfHead(github, context, pull) {
  const reviews = await github.paginate(github.rest.pulls.listReviews, {
    ...context.repo,
    pull_number: pull.number,
    per_page: 100
  })

  return approversOf(reviews, pull.head.sha)
}

/**
 * Proves the pin a pull request proposes the way `submit` proves it before it
 * writes a pin: the settings are a published release (a tag that names the
 * pinned commit, on main) that holds the environment's parameters, and the
 * target release has a pin schema that accepts schema 2, so a pin that merges
 * here can always be applied and built on. The checks run at the pin in force
 * (its settings and release are the validation context), so these are the only
 * look at the proposed ones. A refusal is `checks-failed`; a read that fails
 * is raised as it is, so an outage is retried, never reported as a refusal.
 *
 * @param {object} app - App client that can read ai-platform-environments
 *   and ai-platform-infra.
 * @param {string} owner - Organisation of the GitOps repositories.
 * @param {string} environment - Registry entry name.
 * @param {{settings: string, settingsSha: string, release: string}} pin - The
 *   pin at the head.
 * @returns {Promise<void>} Resolves when the proposed pin is safe.
 */
async function proveProposedPin(app, owner, environment, pin) {
  try {
    refuseMalformedSettings(pin)
    refuseMalformedRelease(pin)
    await refuseUnpublishedSettings(app, owner, pin)
    await refuseReleaseBeforeSettingsPin(app, owner, pin)
    await refuseSettingsWithoutEnvironment(
      app,
      owner,
      environment,
      pin.settingsSha
    )
  } catch (error) {
    if (error instanceof OutcomeError) {
      throw new OutcomeError('checks-failed', error.message)
    }

    throw error
  }
}

/**
 * prepare-validation: the facts the checks need about a state repository
 * pull request. Finds the one environment it changes, resolves that
 * environment's pinned release and copies its parameters to AIP_CONFIG, read
 * at the settings that pin names (one resolved commit of main for a schema 1
 * pin), and exports AIP_KIND, AIP_ENVIRONMENT, AIP_RELEASE, AIP_SHA, AIP_BASE_SHA,
 * AIP_HEAD_SHA, AIP_AUTHOR, AIP_LABELS and AIP_APPROVERS. A pull request that
 * changes a platform pin to schema 2 also has its proposed settings proved
 * (`proveProposedPin`).
 *
 * A pull request that changes nothing under environments/ (a change to
 * `.github/`, the README) has no environment to validate: it passes once
 * someone has approved its head, and exports AIP_SKIP_VALIDATION so the file
 * checks do not run. The ruleset's code-owner review (AC23) is what makes
 * that approval one of `aice-platform-admins` for `.github/`.
 *
 * @param {object} input - Command context from main.js; `github` reads this
 *   repository's pull request, `app` the other GitOps repositories.
 * @returns {Promise<{environment: string | null, release: string | null,
 *   outcome?: string}>} What is validated.
 */
async function prepareValidation({ github, app, context, core, env }) {
  const pull = context.payload.pull_request
  const kind = kindOf(context.repo.repo)
  const files = await github.paginate(github.rest.pulls.listFiles, {
    ...context.repo,
    pull_number: pull.number,
    per_page: 100
  })

  if (!touchesEnvironments(files)) {
    const approvers = await approversOfHead(github, context, pull)

    if (approvers.length === 0) {
      throw new OutcomeError(
        'checks-failed',
        'A pull request that changes nothing under environments/ needs an approving review of its head commit.'
      )
    }

    core.exportVariable('AIP_SKIP_VALIDATION', 'true')
    await writeSummary(core, 'approved', [
      `Changes nothing under environments/, so there is no file to validate. Approved by ${approvers.map((login) => `\`${login}\``).join(', ')}.`
    ])

    return { environment: null, release: null, outcome: 'approved' }
  }

  const environments = changedEnvironments(files)

  if (environments.length !== 1) {
    throw new OutcomeError(
      'checks-failed',
      'A pull request here changes the files of exactly one environment, ' +
        `under environments/{env}/; this one changes ${environments.length}.`
    )
  }

  const [environment] = environments
  const pinFile = pinPath(environment)
  const headPin =
    kind === 'pins'
      ? await readJson(github, {
          ...context.repo,
          path: pinFile,
          ref: pull.head.sha
        })
      : null
  const pinned = await pinnedRelease({
    github,
    app,
    context,
    kind,
    environment,
    ref: pull.base.sha,
    fallback: headPin
  })

  if (
    headPin?.schemaVersion === 2 &&
    files.some((file) => file.filename === pinFile)
  ) {
    await proveProposedPin(app, context.repo.owner, environment, headPin)
  }

  const { release, sha } = pinned
  const approvers = await approversOfHead(github, context, pull)

  // The parameters at the settings the pin in force names, as the apply reads
  // them (a schema 1 pin: one resolved commit of main).
  await writeEnvironmentsConfig(app, {
    owner: context.repo.owner,
    environments: [environment],
    dir: configDir(env),
    ...(await createSettingsReader(app, context.repo.owner)(pinned))
  })

  const facts = {
    AIP_KIND: kind,
    AIP_ENVIRONMENT: environment,
    AIP_RELEASE: release,
    AIP_SHA: sha,
    AIP_BASE_SHA: pull.base.sha,
    AIP_HEAD_SHA: pull.head.sha,
    AIP_AUTHOR: pull.user.login,
    AIP_LABELS: pull.labels.map((label) => label.name).join(','),
    AIP_APPROVERS: approvers.join(',')
  }

  for (const [name, value] of Object.entries(facts)) {
    core.exportVariable(name, value)
  }

  await writeSummary(core, `${environment} at ${release}`, [
    `Validating with ai-platform-infra \`${release}\` (\`${sha}\`).`
  ])

  return { environment, release }
}

export { prepareValidation }
