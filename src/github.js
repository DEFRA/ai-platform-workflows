import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { OutcomeError } from './outcome.js'
import { acceptsSchemaVersion } from './pin-schema.js'

// The REST API version the GitOps contract is written against; with it a
// workflow dispatch returns the run it started.
const API_VERSION = '2026-03-10'
// GitHub marks an earlier successful deployment `inactive` once a later one
// for the same environment succeeds, so `inactive` was a success too.
const SUCCEEDED_DEPLOYMENT_STATES = new Set(['success', 'inactive'])
const RECENT_DEPLOYMENTS = 30
// A comparison lists at most 300 changed files.
const COMPARE_FILE_LIMIT = 300
const COMMIT_SHA = /^[0-9a-f]{40}$/
const RELEASE_TAG = /^v\d+\.\d+\.\d+$/
const RELEASE_TAG_PARTS = /^v(\d+)\.(\d+)\.(\d+)$/

function byVersion([majorA, minorA, patchA], [majorB, minorB, patchB]) {
  return majorA - majorB || minorA - minorB || patchA - patchB
}

/**
 * Sends every request of a client with the contract's API version.
 *
 * @param {object} octokit - An Octokit client.
 * @returns {object} The same client.
 */
function withApiVersion(octokit) {
  octokit.hook.before('request', (options) => {
    options.headers['x-github-api-version'] = API_VERSION
  })

  return octokit
}

/**
 * The GitOps repository `ai-platform-{name}` of an owner.
 *
 * @param {string} owner - Organisation or user.
 * @param {string} name - infra, environments, tenants or deployments.
 * @returns {{owner: string, repo: string}} Repository coordinates.
 */
function gitopsRepo(owner, name) {
  return { owner, repo: `ai-platform-${name}` }
}

/**
 * A file's text and blob SHA at a ref. The blob SHA is the base a write to a
 * pin names (`expected_base`).
 *
 * @param {object} octokit - Client that can read the repository.
 * @param {{owner: string, repo: string, path: string, ref: string}} file
 * @returns {Promise<{text: string, sha: string} | null>} Null when there is
 *   no file.
 */
async function readBlob(octokit, { owner, repo, path, ref }) {
  const response = await unless404(
    octokit.rest.repos.getContent({ owner, repo, path, ref })
  )

  return (
    response && {
      text: Buffer.from(response.data.content, response.data.encoding).toString(
        'utf8'
      ),
      sha: response.data.sha
    }
  )
}

/**
 * A file's text at a ref.
 *
 * @param {object} octokit - Client that can read the repository.
 * @param {{owner: string, repo: string, path: string, ref: string}} file
 * @returns {Promise<string | null>} The text, or null when there is no file.
 */
async function readFile(octokit, file) {
  return (await readBlob(octokit, file))?.text ?? null
}

/**
 * A JSON file at a ref.
 *
 * @param {object} octokit - Client that can read the repository.
 * @param {{owner: string, repo: string, path: string, ref: string}} file
 * @returns {Promise<object | null>} The document, or null when there is none.
 */
async function readJson(octokit, file) {
  const text = await readFile(octokit, file)

  return text === null ? null : JSON.parse(text)
}

/**
 * Whether a folder holds anything at a ref.
 *
 * @param {object} octokit - Client that can read the repository.
 * @param {{owner: string, repo: string, path: string, ref: string}} folder
 * @returns {Promise<boolean>} True when the folder exists.
 */
async function folderExists(octokit, { owner, repo, path, ref }) {
  const response = await unless404(
    octokit.rest.repos.getContent({ owner, repo, path, ref })
  )

  return response !== null
}

async function unless404(request) {
  try {
    return await request
  } catch (error) {
    if (error.status === 404) {
      return null
    }

    throw error
  }
}

/**
 * The commit of the newest successful GitHub Deployment for an environment.
 *
 * @param {object} octokit - Client with deployments read.
 * @param {{owner: string, repo: string, environment: string}} target
 * @returns {Promise<string | null>} The commit SHA, or null before the first.
 */
async function lastApplied(octokit, { owner, repo, environment }) {
  const { data: deployments } = await octokit.rest.repos.listDeployments({
    owner,
    repo,
    environment,
    per_page: RECENT_DEPLOYMENTS
  })

  for (const deployment of deployments) {
    const { data: statuses } = await octokit.rest.repos.listDeploymentStatuses({
      owner,
      repo,
      deployment_id: deployment.id,
      per_page: 1
    })

    if (SUCCEEDED_DEPLOYMENT_STATES.has(statuses[0]?.state)) {
      return deployment.sha
    }
  }

  return null
}

/**
 * The newest deployment to an environment, and whether it succeeded, so a
 * later failure is never hidden behind an earlier success at the same
 * commit (a parameters change re-applies the same commit).
 *
 * @param {object} octokit - Client that can read the repository.
 * @param {{owner: string, repo: string, environment: string}} target
 * @returns {Promise<{sha: string, succeeded: boolean} | null>} Null before
 *   the first deployment.
 */
async function latestDeployment(octokit, { owner, repo, environment }) {
  const { data: deployments } = await octokit.rest.repos.listDeployments({
    owner,
    repo,
    environment,
    per_page: 1
  })
  const deployment = deployments[0]

  if (!deployment) {
    return null
  }

  const { data: statuses } = await octokit.rest.repos.listDeploymentStatuses({
    owner,
    repo,
    deployment_id: deployment.id,
    per_page: 1
  })

  return {
    sha: deployment.sha,
    succeeded: SUCCEEDED_DEPLOYMENT_STATES.has(statuses[0]?.state)
  }
}

/**
 * The commit at the head of main.
 *
 * @param {object} octokit - Client that can read the repository.
 * @param {{owner: string, repo: string}} repository
 * @returns {Promise<string>} The commit SHA.
 */
async function headOfMain(octokit, { owner, repo }) {
  const { data } = await octokit.rest.git.getRef({
    owner,
    repo,
    ref: 'heads/main'
  })

  return data.object.sha
}

/**
 * The paths changed between two commits, renames counted at both ends.
 *
 * @param {object} octokit - Client that can read the repository.
 * @param {{owner: string, repo: string, base: string, head: string}} range
 * @returns {Promise<string[] | null>} Paths, or null when there are too many
 *   to list and every path must be treated as changed.
 */
async function changedPaths(octokit, { owner, repo, base, head }) {
  const { data } = await octokit.rest.repos.compareCommitsWithBasehead({
    owner,
    repo,
    basehead: `${base}...${head}`,
    per_page: 1
  })
  const files = data.files ?? []

  if (files.length >= COMPARE_FILE_LIMIT) {
    return null
  }

  return files.flatMap((file) =>
    [file.filename, file.previous_filename].filter(Boolean)
  )
}

/**
 * Whether a commit is the base commit or one of its descendants.
 *
 * @param {object} octokit - Client that can read the repository.
 * @param {{owner: string, repo: string, base: string, head: string}} range
 * @returns {Promise<boolean>} True when head includes base.
 */
async function includesCommit(octokit, { owner, repo, base, head }) {
  if (base === head) {
    return true
  }

  const { data } = await octokit.rest.repos.compareCommitsWithBasehead({
    owner,
    repo,
    basehead: `${base}...${head}`,
    per_page: 1
  })

  return data.status === 'ahead' || data.status === 'identical'
}

/**
 * The commit a tag points to, through an annotated tag object if there is one.
 *
 * @param {object} octokit - Client that can read the repository.
 * @param {{owner: string, repo: string, tag: string}} tag
 * @returns {Promise<string>} The commit SHA.
 */
async function tagCommit(octokit, { owner, repo, tag }) {
  const { data: ref } = await octokit.rest.git.getRef({
    owner,
    repo,
    ref: `tags/${tag}`
  })

  if (ref.object.type !== 'tag') {
    return ref.object.sha
  }

  const { data: annotated } = await octokit.rest.git.getTag({
    owner,
    repo,
    tag_sha: ref.object.sha
  })

  return annotated.object.sha
}

/**
 * The commit a tag points to, or null when the repository has no such tag.
 * Any other failure is raised, so a refusal is never decided on a read that
 * did not happen.
 *
 * @param {object} octokit - Client that can read the repository.
 * @param {{owner: string, repo: string, tag: string}} tag
 * @returns {Promise<string | null>} The commit SHA, or null for no such tag.
 */
function findTagCommit(octokit, tag) {
  return unless404(tagCommit(octokit, tag))
}

/**
 * The newest published release of a repository by version, not by date or
 * name, and the commit its tag points to. Drafts, pre-releases and tags that
 * are not vX.Y.Z are left out. A tag GitHub has no ref for is raised, never
 * replaced by an older release.
 *
 * @param {object} octokit - Client that can read the repository.
 * @param {{owner: string, repo: string}} repository
 * @returns {Promise<{tag: string, sha: string} | null>} Null when nothing is
 *   published.
 */
async function newestPublishedRelease(octokit, { owner, repo }) {
  const releases = await octokit.paginate(octokit.rest.repos.listReleases, {
    owner,
    repo,
    per_page: 100
  })
  const versions = releases
    .filter((item) => !item.draft && !item.prerelease)
    .map((item) => ({
      tag: item.tag_name,
      numbers: RELEASE_TAG_PARTS.exec(item.tag_name)?.slice(1).map(Number)
    }))
    .filter((item) => item.numbers)
    .sort((a, b) => byVersion(b.numbers, a.numbers))

  if (versions.length === 0) {
    return null
  }

  const { tag } = versions[0]

  return { tag, sha: await tagCommit(octokit, { owner, repo, tag }) }
}

/**
 * Proves a pin's release is the commit it names in ai-platform-infra: a tag
 * must resolve to the SHA, and a SHA pin repeats the SHA as its release.
 *
 * @param {object} octokit - Client that can read ai-platform-infra.
 * @param {string} owner - Organisation of the GitOps repositories.
 * @param {{release: string, sha: string}} pin - The pin.
 * @returns {Promise<void>} Resolves when the pin is consistent.
 */
async function verifyRelease(octokit, owner, { release, sha }) {
  if (!COMMIT_SHA.test(sha)) {
    throw new Error(`the pin's sha ${sha} is not a commit SHA`)
  }

  if (COMMIT_SHA.test(release)) {
    if (release !== sha) {
      throw new Error('a SHA pin repeats its sha as the release')
    }

    return
  }

  if (!RELEASE_TAG.test(release)) {
    throw new Error(`the pin's release ${release} is not a tag vX.Y.Z or SHA`)
  }

  const tagged = await tagCommit(octokit, {
    ...gitopsRepo(owner, 'infra'),
    tag: release
  })

  if (tagged !== sha) {
    throw new Error(`${release} resolves to ${tagged}, not the pinned ${sha}`)
  }
}

/**
 * Starts a workflow on main. A disabled workflow is an engineer's pause, so
 * the dispatch fails with the outcome `workflow-disabled` rather than
 * re-enabling it; the Actions tab of the target repository turns it back on.
 *
 * @param {object} octokit - Client with actions write on the repository.
 * @param {{owner: string, repo: string, workflow: string, inputs: object}} run
 * @returns {Promise<string | null>} The started run's URL.
 */
async function dispatchWorkflow(octokit, { owner, repo, workflow, inputs }) {
  try {
    const { data } = await octokit.rest.actions.createWorkflowDispatch({
      owner,
      repo,
      workflow_id: workflow,
      ref: 'main',
      inputs
    })

    return data?.html_url ?? null
  } catch (error) {
    if (error.status === 422 && /disabled workflow/i.test(error.message)) {
      throw new OutcomeError(
        'workflow-disabled',
        `${owner}/${repo} ${workflow} is disabled; enable it in that repository's Actions tab, then dispatch again`
      )
    }

    throw error
  }
}

/**
 * Whether a commit is on main: main includes it, which the comparison of
 * the commit with main reports as `ahead` or `identical`. A commit GitHub
 * does not know (404), one on a branch (`diverged`) and one past main
 * (`behind`) are not. Any other failure is raised, so nothing is decided on
 * a read that did not happen.
 *
 * @param {object} octokit - Client that can read the repository.
 * @param {{owner: string, repo: string, sha: string}} commit
 * @returns {Promise<boolean>} True when the commit is on main.
 */
async function isOnMain(octokit, { owner, repo, sha }) {
  const response = await unless404(
    octokit.rest.repos.compareCommitsWithBasehead({
      owner,
      repo,
      basehead: `${sha}...main`,
      per_page: 1
    })
  )

  return (
    response?.data.status === 'ahead' || response?.data.status === 'identical'
  )
}

/**
 * Whether a release of ai-platform-infra has a pin schema that accepts a
 * `schemaVersion`, read from the release's own `schemas/pin.schema.json`. A
 * release with no such file (before the schema, or no such tag), or one whose
 * rule cannot be read, does not. Any other failure is raised.
 *
 * @param {object} octokit - Client that can read ai-platform-infra.
 * @param {string} owner - Organisation of the GitOps repositories.
 * @param {string} release - A release tag vX.Y.Z.
 * @param {number} version - The `schemaVersion` asked about.
 * @returns {Promise<boolean>} True when the release accepts it.
 */
async function releaseAcceptsSchema(octokit, owner, release, version) {
  const text = await readFile(octokit, {
    ...gitopsRepo(owner, 'infra'),
    path: 'schemas/pin.schema.json',
    ref: release
  })

  if (text === null) {
    return false
  }

  try {
    return acceptsSchemaVersion(
      JSON.parse(text).properties?.schemaVersion,
      version
    )
  } catch {
    return false
  }
}

/**
 * Where the environments' parameters are copied to: AIP_CONFIG, or `config`
 * in the workspace.
 *
 * @param {NodeJS.ProcessEnv} env - The step's variables.
 * @returns {string} The folder.
 */
function configDir(env) {
  return env.AIP_CONFIG || 'config'
}

// What a settings commit pins of an environment's registry entry (design:
// plan section 3). Every other field is read at main, so an old commit cannot
// bring back a removed writer or a changed runner.
const PINNED_BY_SETTINGS = ['cdp', 'entra']

function composeRegistry(onMain, atCommit, environments, ref) {
  return {
    ...onMain,
    environments: onMain.environments.map((entry) => {
      if (!environments.includes(entry.name)) {
        return entry
      }

      const pinned = atCommit.environments?.find((e) => e.name === entry.name)

      if (!pinned) {
        throw new OutcomeError(
          'checks-failed',
          `ai-platform-environments registry.json at ${ref} has no entry for ${entry.name}`
        )
      }

      const composed = { ...entry }
      for (const field of PINNED_BY_SETTINGS) {
        if (field in pinned) {
          composed[field] = pinned[field]
        } else {
          delete composed[field]
        }
      }

      return composed
    })
  }
}

// A missing file in schema 2 settings is a permanent fault of that commit.
// Schema 1 keeps the previous plain-error behavior so the operation retries.
async function readEnvironmentsFile(
  octokit,
  repository,
  path,
  ref,
  terminalMissing
) {
  const text = await readFile(octokit, { ...repository, path, ref })

  if (text === null) {
    const message = `ai-platform-environments has no ${path}${ref === 'main' ? '' : ` at ${ref}`}`

    if (terminalMissing) {
      throw new OutcomeError('checks-failed', message)
    }

    throw new Error(message)
  }

  return text
}

/**
 * Reads the shared parameters, the registry and each environment's
 * parameters from ai-platform-environments, without writing anything. They
 * are read at `ref`: main, or the commit a pin's `settings` names, or the one
 * commit main was resolved to for a schema 1 pin, so every file comes from the
 * same place. With `compose` the registry is main's, with the `cdp` and
 * `entra` of each environment taken from the commit (a pin names the settings
 * of those two, nothing else of the registry). A missing file at schema 2
 * settings is a `checks-failed` refusal.
 *
 * @param {object} octokit - Client that can read ai-platform-environments.
 * @param {object} input - What to read, and from where.
 * @param {string} input.owner - Organisation of the GitOps repositories.
 * @param {string[]} input.environments - Registry entry names.
 * @param {string} [input.ref] - Branch or commit to read; main by default.
 * @param {boolean} [input.compose] - Compose the registry (above) rather
 *   than read it at `ref`.
 * @returns {Promise<{registry: {environments: object[]},
 *   files: Map<string, string>}>} The registry, and every file by its path
 *   in ai-platform-environments.
 */
async function readEnvironmentsConfig(
  octokit,
  { owner, environments, ref = 'main', compose = false }
) {
  const repository = gitopsRepo(owner, 'environments')
  const paths = [
    'global.tfvars.json',
    ...environments.map((name) => `environments/${name}/platform.tfvars.json`)
  ]
  const files = new Map()
  const registryText = await readEnvironmentsFile(
    octokit,
    repository,
    'registry.json',
    ref,
    compose
  )
  let registry = JSON.parse(registryText)
  files.set('registry.json', registryText)

  if (compose) {
    registry = composeRegistry(
      JSON.parse(
        await readEnvironmentsFile(
          octokit,
          repository,
          'registry.json',
          'main',
          compose
        )
      ),
      registry,
      environments,
      ref
    )
    files.set('registry.json', `${JSON.stringify(registry, null, 2)}\n`)
  }

  for (const path of paths) {
    files.set(
      path,
      await readEnvironmentsFile(octokit, repository, path, ref, compose)
    )
  }

  return { registry, files }
}

/**
 * Copies what `readEnvironmentsConfig` reads into a folder laid out like
 * ai-platform-environments, for the checks and Terraform.
 *
 * @param {object} octokit - Client that can read ai-platform-environments.
 * @param {object} input - As readEnvironmentsConfig, and where to write.
 * @param {string} input.dir - Folder to write.
 * @returns {Promise<{environments: object[]}>} The registry as written.
 */
async function writeEnvironmentsConfig(octokit, { dir, ...read }) {
  const { registry, files } = await readEnvironmentsConfig(octokit, read)

  for (const [path, text] of files) {
    await mkdir(dirname(join(dir, path)), { recursive: true })
    await writeFile(join(dir, path), text)
  }

  return registry
}

/**
 * Appends a heading and lines to the job summary.
 *
 * @param {object} core - The Actions toolkit core module.
 * @param {string} heading - Usually an outcome code.
 * @param {string[]} [lines] - Markdown lines.
 * @returns {Promise<void>} Resolves when written.
 */
async function writeSummary(core, heading, lines = []) {
  await core.summary
    .addRaw(`### ${heading}\n\n${lines.join('\n')}`, true)
    .write()
}

export {
  API_VERSION,
  changedPaths,
  configDir,
  dispatchWorkflow,
  findTagCommit,
  folderExists,
  gitopsRepo,
  headOfMain,
  includesCommit,
  isOnMain,
  lastApplied,
  latestDeployment,
  newestPublishedRelease,
  readBlob,
  readEnvironmentsConfig,
  readFile,
  readJson,
  releaseAcceptsSchema,
  tagCommit,
  verifyRelease,
  withApiVersion,
  writeEnvironmentsConfig,
  writeSummary
}
