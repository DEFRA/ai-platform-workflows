import { gitopsRepo, headOfMain, readJson, verifyRelease } from './github.js'
import { OutcomeError } from './outcome.js'

const ENVIRONMENT_NAME = /^[a-z][a-z0-9]{1,15}$/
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

export {
  createSettingsReader,
  environmentName,
  kindOf,
  OutcomeError,
  pinnedRelease,
  pinPath
}
