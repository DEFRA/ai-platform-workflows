import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'

import {
  configDir,
  gitopsRepo,
  readJson,
  tagCommit,
  verifyRelease,
  writeSummary
} from './github.js'
import { environmentName, OutcomeError, pinPath } from './gitops.js'

async function latestInfraRelease(octokit, owner) {
  const infra = gitopsRepo(owner, 'infra')
  const { data } = await octokit.rest.repos.getLatestRelease(infra)
  const sha = await tagCommit(octokit, { ...infra, tag: data.tag_name })

  return { release: data.tag_name, sha }
}

/**
 * latest-release: the newest ai-platform-infra release. Exports
 * AIP_INFRA_RELEASE and AIP_INFRA_SHA, names of their own so that the AIP_TAG
 * and AIP_SHA of the release a run is making stay as they are.
 *
 * @param {object} input - Command context from main.js.
 * @returns {Promise<{release: string, sha: string}>} The release.
 */
async function latestRelease({ github, context, core }) {
  const { release, sha } = await latestInfraRelease(github, context.repo.owner)

  core.exportVariable('AIP_INFRA_RELEASE', release)
  core.exportVariable('AIP_INFRA_SHA', sha)

  return { release, sha }
}

/**
 * plan-environments-validation: what each environment of a pull request in
 * ai-platform-environments is validated at. An environment is checked by the
 * ai-platform-infra release its own pin names (the pin on main of
 * ai-platform-deployments, proved to be that commit, as a pin change is); one
 * with no pin yet by the latest release. Environments on one commit are
 * validated together. A registry with no environments, or one the checks must
 * judge, is one run at the latest release over everything.
 *
 * Result: `matrix.include`, one `{release, sha, environments}` per commit,
 * `environments` the comma-separated names ('' for everything).
 *
 * @param {object} input - Command context from main.js; `github` reads this
 *   repository's pull request head, `app` the pins and the releases of
 *   ai-platform-infra.
 * @returns {Promise<{matrix: {include: object[]}}>} The groups to validate.
 */
async function planEnvironmentsValidation({ github, app, context, core }) {
  const { owner } = context.repo
  const head = context.payload.pull_request.head.sha
  const registry = await readJson(github, {
    ...context.repo,
    path: 'registry.json',
    ref: head
  })

  if (registry === null) {
    throw new OutcomeError(
      'checks-failed',
      `registry.json is missing at ${head.slice(0, 7)}, the head of this pull request`
    )
  }

  const names = Array.isArray(registry.environments)
    ? registry.environments.map((entry) => environmentName(entry?.name))
    : []
  let latest
  const groups = new Map()
  const lines = []

  function addTo({ release, sha }, environment) {
    const group = groups.get(sha) ?? { release, sha, environments: [] }

    group.environments.push(environment)
    groups.set(sha, group)
  }

  for (const name of names) {
    const pin = await readJson(app, {
      ...gitopsRepo(owner, 'deployments'),
      path: pinPath(name),
      ref: 'main'
    })

    if (pin) {
      await verifyRelease(app, owner, pin)
      addTo(pin, name)
      lines.push(`- \`${name}\` at ${pin.release}`)
    } else {
      latest ??= latestInfraRelease(app, owner)
      addTo(await latest, name)
      lines.push(
        `- \`${name}\` at ${(await latest).release} (latest: no pin yet)`
      )
    }
  }

  if (names.length === 0) {
    latest = await latestInfraRelease(app, owner)
    groups.set(latest.sha, { ...latest, environments: [] })
    lines.push(`- everything at ${latest.release} (latest)`)
  }

  await writeSummary(core, 'Validated at', lines)

  return {
    matrix: {
      include: [...groups.values()].map(({ environments, ...at }) => ({
        ...at,
        environments: environments.join(',')
      }))
    }
  }
}

function readRegistry(source) {
  const path = join(source, 'registry.json')

  if (!existsSync(path)) {
    throw new OutcomeError('checks-failed', 'registry.json is missing')
  }

  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    throw new OutcomeError('checks-failed', 'registry.json is not valid JSON')
  }
}

// Every entry under a folder, files and links as well as folders, which is
// what the checks read.
function entriesOf(path) {
  return existsSync(path) ? readdirSync(path) : []
}

/**
 * stage-environments: copies a checkout of ai-platform-environments to
 * AIP_CONFIG with only the environments of one release group, so the checks of
 * that release validate those and no other: the shared parameters, the
 * registry cut to them, and their folders. A missing file or folder is left
 * for the checks to report. Staging hides any entry the registry does not
 * list, so it is refused here, a file or a link as much as a folder. With no
 * environment listed everything under environments/ is copied.
 *
 * Inputs: AIP_SOURCE (the checkout), AIP_CONFIG (where to copy, `config` by
 * default), AIP_ENVIRONMENTS (comma-separated registry names).
 *
 * @param {object} input - Command context from main.js.
 * @returns {Promise<{environments: string[]}>} The environments staged.
 */
async function stageEnvironments({ env }) {
  const source = env.AIP_SOURCE
  const destination = configDir(env)
  const names = (env.AIP_ENVIRONMENTS ?? '')
    .split(',')
    .filter(Boolean)
    .map(environmentName)
  const registry = readRegistry(source)
  const listed = Array.isArray(registry.environments)
    ? registry.environments.map((entry) => entry?.name)
    : null
  const present = entriesOf(join(source, 'environments'))

  if (names.length > 0 && listed) {
    for (const name of names) {
      if (!listed.includes(name)) {
        throw new OutcomeError(
          'checks-failed',
          `${name} is not in the registry`
        )
      }
    }

    for (const entry of present) {
      if (!listed.includes(entry)) {
        throw new OutcomeError(
          'checks-failed',
          `environments/${entry} is not in the registry`
        )
      }
    }
  }

  const staged = {
    ...registry,
    ...(listed &&
      names.length > 0 && {
        environments: registry.environments.filter((entry) =>
          names.includes(entry.name)
        )
      })
  }

  mkdirSync(destination, { recursive: true })
  writeFileSync(
    join(destination, 'registry.json'),
    `${JSON.stringify(staged, null, 2)}\n`
  )

  if (existsSync(join(source, 'global.tfvars.json'))) {
    copyFileSync(
      join(source, 'global.tfvars.json'),
      join(destination, 'global.tfvars.json')
    )
  }

  for (const entry of names.length > 0 ? names : present) {
    if (present.includes(entry)) {
      cpSync(
        join(source, 'environments', entry),
        join(destination, 'environments', entry),
        { recursive: true }
      )
    }
  }

  return { environments: names.length > 0 ? names : (listed ?? []) }
}

export { latestRelease, planEnvironmentsValidation, stageEnvironments }
