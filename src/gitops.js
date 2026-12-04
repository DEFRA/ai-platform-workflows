import {
  findTagCommit,
  gitopsRepo,
  headOfMain,
  isOnMain,
  readEnvironmentsConfig,
  readJson,
  releaseAcceptsSchema,
  verifyRelease
} from './github.js'
import { OutcomeError } from './outcome.js'

const ENVIRONMENT_NAME = /^[a-z][a-z0-9]{1,15}$/
const COMMIT_SHA = /^[0-9a-f]{40}$/
const RELEASE_TAG = /^v\d+\.\d+\.\d+$/
const KINDS = {
  'ai-platform-tenants': 'tenants',
  'ai-platform-deployments': 'pins'
}

/**
 * A registry entry name, checked before it reaches a path or an API call.
 *
 * @param {string} value - Candidate name.
 * @returns {string} The name.
 */
function environmentName(value) {
  if (!ENVIRONMENT_NAME.test(value ?? '')) {
    throw new OutcomeError('checks-failed', `invalid environment ${value}`)
  }

  return value
}

/**
 * What a state repository holds: team files or platform pins.
 *
 * @param {string} repo - Repository name.
 * @returns {'tenants' | 'pins'} The kind.
 */
function kindOf(repo) {
  const kind = KINDS[repo]

  if (!kind) {
    throw new OutcomeError(
      'checks-failed',
      'this runs only in ai-platform-tenants or ai-platform-deployments'
    )
  }

  return kind
}

/**
 * Where an environment's platform pin lives in ai-platform-deployments.
 *
 * @param {string} environment - Registry entry name.
 * @returns {string} Repository-relative path.
 */
function pinPath(environment) {
  return `environments/${environment}/platform.json`
}

/**
 * The ai-platform-infra release a state change is validated at: the
 * environment's pin on main of ai-platform-deployments. A pin change is
 * validated at the release the environment runs before it (the pin at
 * `ref`), and an environment's first pin at its own release (`fallback`).
 *
 * @param {object} input - Clients and location.
 * @param {object} input.github - Client for this repository.
 * @param {object} input.app - App client for the other GitOps repositories.
 * @param {object} input.context - The workflow run context.
 * @param {'tenants' | 'pins'} input.kind - This repository's kind.
 * @param {string} input.environment - Registry entry name.
 * @param {string} [input.ref] - Where to read a pin in this repository.
 * @param {object | null} [input.fallback] - The pin being added.
 * @returns {Promise<{release: string, sha: string, schemaVersion: number,
 *   settings: string | null, settingsSha: string | null}>} The verified
 *   release, and what the pin names of the settings its parameters are read
 *   at: the settings release tag and the commit it was pinned at (both null
 *   at schema 1). The tag is not resolved here; only `submit` does, when a
 *   pin is written, and an apply reads at the commit.
 */
async function pinnedRelease({
  github,
  app,
  context,
  kind,
  environment,
  ref,
  fallback = null
}) {
  const { owner } = context.repo
  const pin =
    kind === 'pins'
      ? ((await readJson(github, {
          ...context.repo,
          path: pinPath(environment),
          ref
        })) ?? fallback)
      : await readJson(app, {
          ...gitopsRepo(owner, 'deployments'),
          path: pinPath(environment),
          ref: 'main'
        })

  if (!pin) {
    throw new OutcomeError(
      'checks-failed',
      `${environment} has no platform pin yet`
    )
  }

  await verifyRelease(app, owner, pin)

  return {
    release: pin.release,
    sha: pin.sha,
    // Schema 1 names no settings; its parameters are read at main.
    schemaVersion: pin.schemaVersion ?? 1,
    settings: pin.settings ?? null,
    settingsSha: pin.settingsSha ?? null
  }
}

/**
 * How to read the environments' parameters for a pin: a schema 2 pin names
 * its settings release and the commit it was pinned at (`settingsSha`), and
 * the registry is composed from that commit (`cdp` and `entra` at the commit,
 * everything else at main). The tag is never resolved here, so a moved tag
 * changes nothing that is applied. A schema 1 pin has none, so everything is
 * read at the one commit main of ai-platform-environments is at; that commit
 * is resolved on the first schema 1 pin the reader meets and reused, so every
 * copy of one run reads the same files.
 *
 * @param {object} app - App client that can read ai-platform-environments.
 * @param {string} owner - Organisation of the GitOps repositories.
 * @returns {(pin: {schemaVersion: number, settingsSha: string | null}) =>
 *   Promise<{ref: string, compose: boolean}>} The reader.
 */
function createSettingsReader(app, owner) {
  let main

  return async ({ schemaVersion, settingsSha }) => {
    if (schemaVersion === 2) {
      return { ref: settingsSha, compose: true }
    }

    main ??= headOfMain(app, gitopsRepo(owner, 'environments'))

    return { ref: await main, compose: false }
  }
}

/**
 * The first refusal of a schema 2 pin's settings, decided from the pin alone:
 * `settings` must be a release tag and `settingsSha` a commit SHA, checked
 * before either becomes part of a request.
 *
 * @param {{settings: unknown, settingsSha: unknown}} pin - The schema 2 pin.
 * @throws {OutcomeError} `checks-failed` when either is malformed.
 */
function refuseMalformedSettings({ settings, settingsSha }) {
  if (!RELEASE_TAG.test(settings ?? '')) {
    throw new OutcomeError(
      'checks-failed',
      'settings must be a release tag vX.Y.Z'
    )
  }

  if (!COMMIT_SHA.test(settingsSha ?? '')) {
    throw new OutcomeError(
      'checks-failed',
      'settingsSha must be a lowercase 40-character commit SHA'
    )
  }
}

/**
 * The refusals of a schema 2 pin's settings that need ai-platform-environments,
 * in this order: `settings` must be a tag of it (`settings-not-found`), an
 * annotated tag followed to its commit; that commit must be the pin's
 * `settingsSha` (`settings-sha-mismatch`), so a tag moved since the pin was
 * chosen is refused; and `settingsSha` must be a commit on main
 * (`settings-not-on-main`). A read that fails is raised as it is, so an outage
 * is never a refusal.
 *
 * @param {object} app - App client that can read ai-platform-environments.
 * @param {string} owner - Organisation of the GitOps repositories.
 * @param {{settings: string, settingsSha: string}} pin - The schema 2 pin,
 *   already checked by `refuseMalformedSettings`.
 * @returns {Promise<void>} Resolves when the settings are a published release.
 */
async function refuseUnpublishedSettings(
  app,
  owner,
  { settings, settingsSha }
) {
  const environments = gitopsRepo(owner, 'environments')
  const tagged = await findTagCommit(app, { ...environments, tag: settings })

  if (tagged === null) {
    throw new OutcomeError(
      'settings-not-found',
      `settings ${settings} is not a tag of ai-platform-environments`
    )
  }

  if (tagged !== settingsSha) {
    throw new OutcomeError(
      'settings-sha-mismatch',
      `settings ${settings} is ${tagged} in ai-platform-environments, not the pinned settingsSha ${settingsSha}`
    )
  }

  if (!(await isOnMain(app, { ...environments, sha: settingsSha }))) {
    throw new OutcomeError(
      'settings-not-on-main',
      `settings ${settings} (${settingsSha}) is not a commit on main of ai-platform-environments`
    )
  }
}

/**
 * A schema 2 pin's target release must be a tag: a SHA release is not one the
 * pin schema can be read from.
 *
 * @param {{release: unknown}} pin - The schema 2 pin.
 * @throws {OutcomeError} `checks-failed` when the release is not a tag vX.Y.Z.
 */
function refuseMalformedRelease({ release }) {
  if (!RELEASE_TAG.test(release ?? '')) {
    throw new OutcomeError(
      'checks-failed',
      'release must be a tag vX.Y.Z at schema 2'
    )
  }
}

/**
 * The release a schema 2 pin targets must have a pin schema that accepts
 * schema 2 (`release-before-settings-pin`), because the checks that validate
 * the pin run at that release and an apply of the pin is read by it. A release
 * with no pin schema, no such tag, or a rule that cannot be read does not; a
 * read that fails is raised as it is.
 *
 * @param {object} app - App client that can read ai-platform-infra.
 * @param {string} owner - Organisation of the GitOps repositories.
 * @param {{release: string}} pin - The schema 2 pin, already checked by
 *   `refuseMalformedRelease`.
 * @returns {Promise<void>} Resolves when the release accepts schema 2.
 */
async function refuseReleaseBeforeSettingsPin(app, owner, { release }) {
  if (!(await releaseAcceptsSchema(app, owner, release, 2))) {
    throw new OutcomeError(
      'release-before-settings-pin',
      `ai-platform-infra ${release} has no pin schema that accepts schema 2; choose a release that does`
    )
  }
}

/**
 * The settings must hold the environment's registry entry and parameter files,
 * or the pin would be committed and every apply, later submit and validation
 * of the environment would fail on it with nothing to retry. A missing entry
 * or file is a `checks-failed` refusal; a read that fails is raised as it is.
 *
 * @param {object} app - App client that can read ai-platform-environments.
 * @param {string} owner - Organisation of the GitOps repositories.
 * @param {string} environment - Registry entry name, already checked.
 * @param {string} settingsSha - The commit the pin's settings are read at.
 * @returns {Promise<void>} Resolves when the environment can be read there.
 */
async function refuseSettingsWithoutEnvironment(
  app,
  owner,
  environment,
  settingsSha
) {
  await readEnvironmentsConfig(app, {
    owner,
    environments: [environment],
    ref: settingsSha,
    compose: true
  })
}

export {
  createSettingsReader,
  environmentName,
  kindOf,
  OutcomeError,
  pinnedRelease,
  pinPath,
  refuseMalformedRelease,
  refuseMalformedSettings,
  refuseReleaseBeforeSettingsPin,
  refuseSettingsWithoutEnvironment,
  refuseUnpublishedSettings
}
