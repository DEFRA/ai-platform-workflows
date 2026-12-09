import { join } from 'node:path'

import nock from 'nock'

import {
  mergeRelease,
  moveMajorTag,
  resolveRelease,
  submitAutoPins,
  submitSettingsPins
} from '../../src/release.js'
import {
  branchRules,
  checkRuns,
  dispatchedRun,
  fileContent,
  gitRef,
  pullRequest,
  release
} from '../fixtures/github-api.js'
import {
  INFRA_SHA,
  OTHER_SETTINGS_SHA,
  OTHER_SETTINGS_TAG,
  pin,
  pinSchema2,
  registry,
  registryEntry,
  SETTINGS_SHA,
  SETTINGS_TAG
} from '../fixtures/gitops-documents.js'
import {
  API,
  commandInput,
  exportedVariables,
  jobSummary,
  OWNER,
  SHA
} from '../helpers/github.js'

const INFRA = `/repos/${OWNER}/ai-platform-infra`
const WORKFLOWS = `/repos/${OWNER}/ai-platform-workflows`
const ENVIRONMENTS = `/repos/${OWNER}/ai-platform-environments`
const DEPLOYMENTS = `/repos/${OWNER}/ai-platform-deployments`
const BRANCH = 'release-please--branches--main'
const HEAD = 'b'.repeat(40)
const REQUIRED = ['infra-checks / validate', 'infra-checks / lint']
const BOT = 'ai-platform-orchestrator[bot]'
const PIN_BLOB = 'ab'.repeat(20)

describe('mergeRelease', () => {
  function input(run = {}) {
    return commandInput(
      { env: { AIP_APP_SLUG: 'ai-platform-orchestrator' } },
      {
        repo: 'ai-platform-infra',
        eventName: 'workflow_run',
        payload: {
          workflow_run: {
            conclusion: 'success',
            head_branch: BRANCH,
            head_sha: HEAD,
            ...run
          }
        }
      }
    )
  }

  function releasePullRequest(
    pulls = [pullRequest({ head: { ref: BRANCH, sha: HEAD } })]
  ) {
    nock(API)
      .get(`${INFRA}/pulls`)
      .query({ head: `${OWNER}:${BRANCH}`, state: 'open', per_page: '1' })
      .reply(200, pulls)
  }

  function commitsBy(...logins) {
    nock(API)
      .get(`${INFRA}/pulls/7/commits`)
      .query({ per_page: '100' })
      .reply(
        200,
        logins.map((login) => ({ sha: HEAD, author: { login } }))
      )
  }

  function requiredChecks(contexts = REQUIRED) {
    nock(API)
      .get(`${INFRA}/rules/branches/main`)
      .query({ per_page: '100' })
      .reply(200, branchRules(contexts))
  }

  function checksOnHead(runs) {
    nock(API)
      .get(`${INFRA}/commits/${HEAD}/check-runs`)
      .query({ per_page: '100' })
      .reply(200, checkRuns(runs))
  }

  test('merges once every required check passed on the head', async () => {
    releasePullRequest()
    commitsBy(BOT, BOT)
    requiredChecks()
    checksOnHead([
      ['infra-checks / validate', 'completed', 'success'],
      ['infra-checks / lint', 'completed', 'skipped'],
      ['CodeQL', 'in_progress', null]
    ])
    const merged = nock(API)
      .put(`${INFRA}/pulls/7/merge`, { merge_method: 'squash', sha: HEAD })
      .reply(200, { merged: true })

    await expect(mergeRelease(input())).resolves.toEqual({
      outcome: 'merged',
      number: 7
    })
    expect(merged.isDone()).toBe(true)
  })

  test('waits for a required check that has not passed', async () => {
    releasePullRequest()
    commitsBy(BOT)
    requiredChecks()
    checksOnHead([
      ['infra-checks / validate', 'completed', 'success'],
      ['infra-checks / lint', 'completed', 'failure']
    ])
    const merged = nock(API).put(`${INFRA}/pulls/7/merge`).reply(200, {})

    await expect(mergeRelease(input())).resolves.toEqual({
      outcome: 'waiting',
      waiting: ['infra-checks / lint']
    })
    expect(merged.isDone()).toBe(false)
  })

  test('never merges unchecked when main requires no checks', async () => {
    releasePullRequest()
    commitsBy(BOT)
    requiredChecks([])

    await expect(mergeRelease(input())).rejects.toMatchObject({
      outcome: 'not-merged'
    })
  })

  test('leaves a release pull request whose head moved on', async () => {
    releasePullRequest([
      pullRequest({ head: { ref: BRANCH, sha: 'f'.repeat(40) } })
    ])

    await expect(mergeRelease(input())).resolves.toEqual({
      outcome: 'not-merged'
    })
    expect(jobSummary()).toContain('has moved on')
  })

  test('refuses a release pull request a person opened on the release branch', async () => {
    releasePullRequest([
      pullRequest({
        head: { ref: BRANCH, sha: HEAD },
        user: { login: 'someone', type: 'User' }
      })
    ])

    await expect(mergeRelease(input())).rejects.toMatchObject({
      outcome: 'not-merged'
    })
  })

  test('refuses a release pull request with a commit someone else wrote', async () => {
    releasePullRequest()
    commitsBy(BOT, 'someone')

    await expect(mergeRelease(input())).rejects.toMatchObject({
      outcome: 'not-merged',
      message: expect.stringContaining('not written only by the release App')
    })
  })

  test.each([
    [{ conclusion: 'failure' }],
    [{ head_branch: 'feature/x' }],
    [{ head_branch: 'release-please--branches--main-x' }]
  ])('ignores a run that is not a green release (%o)', async (run) => {
    await expect(mergeRelease(input(run))).resolves.toEqual({
      outcome: 'not-a-release'
    })
  })
})

describe('resolveRelease', () => {
  function input(env, attempt = '1') {
    return commandInput(
      { env: { GITHUB_RUN_ATTEMPT: attempt, ...env } },
      { repo: 'ai-platform-infra', eventName: 'push' }
    )
  }

  test('takes the release release-please created', async () => {
    await expect(
      resolveRelease(
        input({ AIP_CREATED: 'true', AIP_TAG: 'v1.4.2', AIP_SHA: HEAD })
      )
    ).resolves.toEqual({ released: true, tag: 'v1.4.2', sha: HEAD })
    expect(exportedVariables()).toEqual({ AIP_TAG: 'v1.4.2', AIP_SHA: HEAD })
  })

  test('finds the release of this commit on a rerun', async () => {
    nock(API)
      .get(`${INFRA}/releases`)
      .query({ per_page: '10' })
      .reply(200, [{ tag_name: 'v1.4.3' }, { tag_name: 'v1.4.2' }])
    nock(API)
      .get(`${INFRA}/git/ref/tags%2Fv1.4.3`)
      .reply(200, { object: { sha: 'c'.repeat(40) } })
    nock(API)
      .get(`${INFRA}/git/ref/tags%2Fv1.4.2`)
      .reply(200, { object: { sha: SHA } })

    await expect(
      resolveRelease(input({ AIP_CREATED: 'false' }, '2'))
    ).resolves.toEqual({ released: true, tag: 'v1.4.2', sha: SHA })
    expect(exportedVariables().AIP_TAG).toBe('v1.4.2')
  })

  test.each([
    ['a first attempt with no release', '1', null],
    ['a rerun of a commit with no release', '2', [{ tag_name: 'latest' }]]
  ])('reports no release for %s', async (_, attempt, releases) => {
    // A first attempt never looks: release-please would have reported it.
    if (releases) {
      nock(API).get(`${INFRA}/releases`).query(true).reply(200, releases)
    }

    await expect(
      resolveRelease(input({ AIP_CREATED: 'false' }, attempt))
    ).resolves.toEqual({ released: false })
    expect(exportedVariables()).toEqual({})
  })
})

describe('moveMajorTag', () => {
  function input(env = {}) {
    return commandInput(
      { env: { AIP_TAG: 'v1.4.2', AIP_SHA: HEAD, ...env } },
      { repo: 'ai-platform-workflows' }
    )
  }

  test('moves the major tag to the release commit', async () => {
    const moved = nock(API)
      .patch(`${WORKFLOWS}/git/refs/tags%2Fv1`, { sha: HEAD, force: true })
      .reply(200, {})

    await expect(moveMajorTag(input())).resolves.toEqual({
      major: 'v1',
      sha: HEAD
    })
    expect(moved.isDone()).toBe(true)
    expect(jobSummary()).toContain('Moved v1 to v1.4.2')
  })

  test('creates the major tag at the first release of a major', async () => {
    nock(API).patch(`${WORKFLOWS}/git/refs/tags%2Fv2`).reply(422, {})
    const created = nock(API)
      .post(`${WORKFLOWS}/git/refs`, { ref: 'refs/tags/v2', sha: HEAD })
      .reply(201, {})

    await moveMajorTag(input({ AIP_TAG: 'v2.0.0' }))

    expect(created.isDone()).toBe(true)
  })

  test('refuses a release without a semantic version tag', async () => {
    await expect(
      moveMajorTag(input({ AIP_TAG: 'latest' }))
    ).rejects.toMatchObject({ outcome: 'failed' })
  })

  test('refuses a run with no release at all', async () => {
    await expect(
      moveMajorTag(commandInput({ env: {} }, { repo: 'ai-platform-workflows' }))
    ).rejects.toMatchObject({
      outcome: 'failed',
      message: 'a release needs a tag vX.Y.Z and a SHA'
    })
  })

  test('surfaces any other failure to move the tag', async () => {
    nock(API).patch(`${WORKFLOWS}/git/refs/tags%2Fv1`).reply(500, {})

    await expect(moveMajorTag(input())).rejects.toMatchObject({ status: 500 })
  })
})

// The published releases of ai-platform-environments, newest first, and the
// commit the newest one's tag points to (the only tag resolved).
function publishedSettings(tags = [SETTINGS_TAG, OTHER_SETTINGS_TAG]) {
  const lookup = nock(API)
    .get(`${ENVIRONMENTS}/releases`)
    .query({ per_page: '100' })
    .reply(
      200,
      tags.map((tag) => release(tag))
    )

  if (tags.length > 0) {
    nock(API)
      .get(`${ENVIRONMENTS}/git/ref/tags%2F${[...tags].sort(compare).at(-1)}`)
      .reply(200, gitRef(SETTINGS_SHA))
  }

  return lookup
}

function compare(a, b) {
  const [x, y] = [a, b].map((tag) => tag.slice(1).split('.').map(Number))

  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]
}

function registryOf(entries) {
  nock(API)
    .get(`${ENVIRONMENTS}/contents/registry.json`)
    .query({ ref: 'main' })
    .reply(200, fileContent(registry(entries)))
}

function currentPin(environment, document, blob = PIN_BLOB) {
  nock(API)
    .get(
      `${DEPLOYMENTS}/contents/environments%2F${environment}%2Fplatform.json`
    )
    .query({ ref: 'main' })
    .reply(
      document ? 200 : 404,
      document ? fileContent(document, blob) : undefined
    )
}

function submissions(times = 1) {
  const inputs = []

  nock(API)
    .post(`${DEPLOYMENTS}/actions/workflows/submit.yml/dispatches`, (body) =>
      inputs.push(body.inputs)
    )
    .times(times)
    .reply(200, dispatchedRun(501, 'ai-platform-deployments'))

  return inputs
}

// The pin schema of an infra release, as the checks of that release read it:
// `rule` is its schemaVersion rule, or null for a release with no pin schema.
function releaseSchema(tag, rule = { enum: [1, 2] }) {
  return nock(API)
    .get(`${INFRA}/contents/schemas%2Fpin.schema.json`)
    .query({ ref: tag })
    .reply(
      rule === null ? 404 : 200,
      rule === null
        ? { message: 'Not Found' }
        : fileContent({ properties: { schemaVersion: rule } })
    )
}

const BEFORE_SCHEMA_2 = { enum: [1] }

describe('submitAutoPins', () => {
  function input() {
    return commandInput(
      {
        env: {
          AIP_TAG: 'v0.5.0',
          AIP_SHA: INFRA_SHA,
          AIP_APP_SLUG: 'ai-platform-orchestrator',
          AIP_CANONICAL_MODULE: join(
            import.meta.dirname,
            '..',
            'fixtures',
            'canonical-json.js'
          )
        }
      },
      { repo: 'ai-platform-infra', eventName: 'push', runId: 98765 }
    )
  }

  test('submits a schema 2 pin of the release for each autoPin environment, over schema 1 or none at the newest published settings', async () => {
    registryOf([
      registryEntry(),
      registryEntry({ name: 'sandbox' }),
      registryEntry({ name: 'dev', autoPin: false })
    ])
    currentPin('infradev', pin())
    currentPin('sandbox', null)
    // The release being made and the release the pin in force runs are asked
    // once each, whatever the number of environments.
    releaseSchema('v0.5.0')
    releaseSchema('v0.4.0')
    // One lookup serves both environments.
    publishedSettings()
    const submitted = submissions(2)

    await expect(submitAutoPins(input())).resolves.toEqual({
      submitted: ['infradev', 'sandbox']
    })

    const [infradev, sandbox] = submitted
    expect(infradev).toMatchObject({
      action: 'write',
      environment: 'infradev',
      path: 'environments/infradev/platform.json',
      operation_id: 'rel-infradev-v0-5-0-98765',
      requested_by: 'app:ai-platform-orchestrator'
    })
    expect(sandbox.operation_id).toBe('rel-sandbox-v0-5-0-98765')
    // Every write names its base (AC20): the blob the pin has on main now,
    // or 0 for a pin that does not exist yet.
    expect(infradev.expected_base).toBe(PIN_BLOB)
    expect(sandbox.expected_base).toBe('0')
    expect(infradev).not.toHaveProperty('abandon')

    const document = JSON.parse(infradev.document)
    expect(document).toMatchObject({
      schemaVersion: 2,
      environment: 'infradev',
      release: 'v0.5.0',
      sha: INFRA_SHA,
      previousRelease: 'v0.4.0',
      settings: SETTINGS_TAG,
      settingsSha: SETTINGS_SHA,
      previousSettings: null,
      operationId: 'rel-infradev-v0-5-0-98765'
    })
    expect(Object.keys(document)).toEqual([...Object.keys(document)].sort())
    expect(infradev.document.endsWith('}\n')).toBe(true)
    expect(JSON.parse(sandbox.document)).toMatchObject({
      schemaVersion: 2,
      previousRelease: null,
      settings: SETTINGS_TAG,
      settingsSha: SETTINGS_SHA,
      previousSettings: null
    })
  })

  test('carries the settings and their commit forward from a schema 2 pin, and names them as the previous settings', async () => {
    registryOf([registryEntry()])
    currentPin(
      'infradev',
      pinSchema2({
        settings: OTHER_SETTINGS_TAG,
        settingsSha: OTHER_SETTINGS_SHA,
        previousSettings: null
      })
    )
    // The release being made is asked about even over a schema 2 pin; no
    // lookup of ai-platform-environments releases: nock refuses one.
    releaseSchema('v0.5.0')
    const submitted = submissions()

    await submitAutoPins(input())

    expect(JSON.parse(submitted[0].document)).toMatchObject({
      schemaVersion: 2,
      release: 'v0.5.0',
      previousRelease: 'v0.4.0',
      settings: OTHER_SETTINGS_TAG,
      settingsSha: OTHER_SETTINGS_SHA,
      previousSettings: OTHER_SETTINGS_TAG
    })
  })

  test.each([
    ['a pin schema that accepts only schema 1', BEFORE_SCHEMA_2],
    ['no pin schema at all', null]
  ])(
    'skips, before any dispatch and with an error in the job summary, a schema 2 pin when the release being made has %s: schema 1 over schema 2 is refused by the ledger, so it is never written',
    async (_, rule) => {
      registryOf([registryEntry(), registryEntry({ name: 'sandbox' })])
      currentPin('infradev', pinSchema2())
      currentPin('sandbox', pin({ release: 'v0.4.0' }))
      releaseSchema('v0.5.0', rule)
      const submitted = submissions()

      await expect(submitAutoPins(input())).resolves.toEqual({
        submitted: ['sandbox']
      })

      // The environment still at schema 1 gets schema 1, as before.
      expect(submitted).toHaveLength(1)
      expect(JSON.parse(submitted[0].document)).toMatchObject({
        environment: 'sandbox',
        schemaVersion: 1
      })
      expect(jobSummary()).toContain(
        '`infradev`: error, skipped: its pin is schema 2 and v0.5.0 has no pin schema that accepts schema 2'
      )
    }
  )

  test('reports a run where every pin was skipped as skipped, not as having no autoPin environment', async () => {
    registryOf([registryEntry()])
    currentPin('infradev', pinSchema2())
    releaseSchema('v0.5.0', BEFORE_SCHEMA_2)

    await expect(submitAutoPins(input())).resolves.toEqual({ submitted: [] })
    expect(jobSummary()).toContain('`infradev`: error, skipped')
    expect(jobSummary()).not.toContain('No environment has autoPin.')
  })

  test('writes the pin it read as the base, so a settings release pin that lands first makes submit refuse it as stale-revision, never overwrite the settings', async () => {
    registryOf([registryEntry()])
    currentPin(
      'infradev',
      pinSchema2({ settings: OTHER_SETTINGS_TAG }),
      PIN_BLOB
    )
    releaseSchema('v0.5.0')
    const submitted = submissions()

    await submitAutoPins(input())

    // The settings in the document are those of the blob named as the base: a
    // pin written after that blob changes the blob, and submit refuses this one
    // (stale-revision) rather than write the older settings over the newer.
    expect(submitted[0].expected_base).toBe(PIN_BLOB)
    expect(JSON.parse(submitted[0].document).settings).toBe(OTHER_SETTINGS_TAG)
  })

  test('leaves out drafts and pre-releases of ai-platform-environments when it names the newest settings', async () => {
    registryOf([registryEntry()])
    currentPin('infradev', null)
    releaseSchema('v0.5.0')
    nock(API)
      .get(`${ENVIRONMENTS}/releases`)
      .query({ per_page: '100' })
      .reply(200, [
        { ...release('v0.9.0'), draft: true },
        { ...release('v0.8.0'), prerelease: true },
        release('v0.10.0'),
        release('v0.2.0')
      ])
    nock(API)
      .get(`${ENVIRONMENTS}/git/ref/tags%2Fv0.10.0`)
      .reply(200, gitRef(SETTINGS_SHA))
    const submitted = submissions()

    await submitAutoPins(input())

    expect(JSON.parse(submitted[0].document)).toMatchObject({
      settings: 'v0.10.0',
      settingsSha: SETTINGS_SHA
    })
  })

  test('fails naming the missing settings release and writes nothing, not even for an environment that has a schema 2 pin', async () => {
    registryOf([registryEntry(), registryEntry({ name: 'sandbox' })])
    currentPin('infradev', pinSchema2())
    currentPin('sandbox', pin())
    releaseSchema('v0.5.0')
    releaseSchema('v0.4.0')
    publishedSettings([])
    const submitted = submissions()

    await expect(submitAutoPins(input())).rejects.toMatchObject({
      outcome: 'failed',
      message: expect.stringContaining(
        'ai-platform-environments has no published release'
      )
    })
    expect(submitted).toEqual([])
  })

  test('writes a schema 1 pin, as before, where the checks in force would refuse schema 2: the pin runs a release before it, and says so', async () => {
    registryOf([registryEntry()])
    currentPin('infradev', pin({ release: 'v0.15.4' }))
    releaseSchema('v0.5.0')
    releaseSchema('v0.15.4', BEFORE_SCHEMA_2)
    // No lookup of settings releases: nock refuses one.
    const submitted = submissions()

    await expect(submitAutoPins(input())).resolves.toEqual({
      submitted: ['infradev']
    })

    const document = JSON.parse(submitted[0].document)
    expect(document).toMatchObject({
      schemaVersion: 1,
      release: 'v0.5.0',
      previousRelease: 'v0.15.4'
    })
    for (const field of ['settings', 'settingsSha', 'previousSettings']) {
      expect(document).not.toHaveProperty(field)
    }
    expect(jobSummary()).toContain('schema 1')
    expect(jobSummary()).toContain('v0.15.4')
  })

  test.each([
    ['a release with no pin schema at all', null],
    ['a pin schema that accepts only schema 1', BEFORE_SCHEMA_2]
  ])('writes schema 1 when the release being made has %s', async (_, rule) => {
    registryOf([registryEntry()])
    currentPin('infradev', null)
    releaseSchema('v0.5.0', rule)
    const submitted = submissions()

    await submitAutoPins(input())

    expect(JSON.parse(submitted[0].document)).toMatchObject({
      schemaVersion: 1,
      previousRelease: null
    })
  })

  test('moves each environment on its own: one pinned before schema 2 stays at schema 1, another takes schema 2 at the newest settings', async () => {
    registryOf([registryEntry(), registryEntry({ name: 'sandbox' })])
    currentPin('infradev', pin({ release: 'v0.15.4' }))
    currentPin('sandbox', pin({ release: 'v0.16.0' }))
    releaseSchema('v0.5.0')
    releaseSchema('v0.15.4', BEFORE_SCHEMA_2)
    releaseSchema('v0.16.0')
    publishedSettings()
    const submitted = submissions(2)

    await submitAutoPins(input())

    const [infradev, sandbox] = submitted.map((s) => JSON.parse(s.document))
    expect(infradev.schemaVersion).toBe(1)
    expect(sandbox).toMatchObject({
      schemaVersion: 2,
      settings: SETTINGS_TAG,
      previousSettings: null
    })
  })

  test('says so when no environment has autoPin', async () => {
    registryOf([registryEntry({ autoPin: false })])

    await expect(submitAutoPins(input())).resolves.toEqual({ submitted: [] })
    expect(jobSummary()).toContain('No environment has autoPin.')
  })

  test('records a dispatch GitHub did not name a run for as started', async () => {
    registryOf([registryEntry()])
    currentPin('infradev', null)
    releaseSchema('v0.5.0')
    publishedSettings()
    nock(API)
      .post(`${DEPLOYMENTS}/actions/workflows/submit.yml/dispatches`)
      .reply(204)

    await submitAutoPins(input())

    expect(jobSummary()).toContain('(`rel-infradev-v0-5-0-98765`): started')
  })
})

describe('submitSettingsPins', () => {
  function input(env = {}) {
    return commandInput(
      {
        env: {
          AIP_TAG: 'v0.3.0',
          AIP_SHA: SETTINGS_SHA,
          AIP_APP_SLUG: 'ai-platform-orchestrator',
          AIP_CANONICAL_MODULE: join(
            import.meta.dirname,
            '..',
            'fixtures',
            'canonical-json.js'
          ),
          ...env
        }
      },
      {
        repo: 'ai-platform-environments',
        eventName: 'push',
        runId: 98766
      }
    )
  }

  test('pins every autoPin environment at its current release with the new settings, and leaves one without autoPin alone', async () => {
    registryOf([
      registryEntry(),
      registryEntry({ name: 'sandbox' }),
      registryEntry({ name: 'dev', autoPin: false })
    ])
    currentPin(
      'infradev',
      pinSchema2({
        settings: SETTINGS_TAG,
        settingsSha: SETTINGS_SHA,
        release: 'v0.16.0',
        sha: INFRA_SHA,
        previousRelease: 'v0.15.0'
      })
    )
    currentPin('sandbox', pin({ release: 'v0.15.0' }))
    releaseSchema('v0.15.0')
    const submitted = submissions(2)

    await expect(submitSettingsPins(input())).resolves.toEqual({
      submitted: ['infradev', 'sandbox']
    })

    const [infradev, sandbox] = submitted
    expect(infradev).toMatchObject({
      action: 'write',
      environment: 'infradev',
      path: 'environments/infradev/platform.json',
      operation_id: 'set-infradev-v0-3-0-98766',
      requested_by: 'app:ai-platform-orchestrator',
      expected_base: PIN_BLOB
    })
    expect(sandbox.operation_id).toBe('set-sandbox-v0-3-0-98766')
    expect(JSON.parse(infradev.document)).toMatchObject({
      schemaVersion: 2,
      environment: 'infradev',
      release: 'v0.16.0',
      sha: INFRA_SHA,
      previousRelease: 'v0.16.0',
      settings: 'v0.3.0',
      settingsSha: SETTINGS_SHA,
      previousSettings: SETTINGS_TAG,
      requestedBy: 'app:ai-platform-orchestrator',
      operationId: 'set-infradev-v0-3-0-98766'
    })
    expect(Object.keys(JSON.parse(infradev.document))).toEqual(
      Object.keys(JSON.parse(infradev.document)).sort()
    )
    expect(infradev.document.endsWith('}\n')).toBe(true)
    // `dev` has no autoPin: no read of its pin (nock refuses one) and no write.
    expect(submitted).toHaveLength(2)
  })

  test('over a schema 1 pin the previous settings are null, and the release stays the pin release', async () => {
    registryOf([registryEntry()])
    currentPin('infradev', pin({ release: 'v0.15.0' }))
    releaseSchema('v0.15.0')
    const submitted = submissions()

    await submitSettingsPins(input())

    expect(JSON.parse(submitted[0].document)).toMatchObject({
      schemaVersion: 2,
      release: 'v0.15.0',
      previousRelease: 'v0.15.0',
      settings: 'v0.3.0',
      settingsSha: SETTINGS_SHA,
      previousSettings: null
    })
  })

  test('skips a pin that names a commit SHA as its release, with an error in the job summary, and pins the others', async () => {
    registryOf([registryEntry(), registryEntry({ name: 'sandbox' })])
    currentPin('infradev', pin({ release: INFRA_SHA }))
    currentPin('sandbox', pin({ release: 'v0.15.0' }))
    releaseSchema('v0.15.0')
    const submitted = submissions()

    await expect(submitSettingsPins(input())).resolves.toEqual({
      submitted: ['sandbox']
    })

    expect(submitted).toHaveLength(1)
    expect(submitted[0].environment).toBe('sandbox')
    expect(jobSummary()).toContain(
      '`infradev`: error, skipped: its pin names a commit SHA as its release'
    )
  })

  test.each([
    ['a pin schema that accepts only schema 1', BEFORE_SCHEMA_2],
    ['no pin schema at all', null]
  ])(
    'skips, before any dispatch and with an error in the job summary, an environment pinned to a release with %s, and pins the others',
    async (_, rule) => {
      registryOf([registryEntry(), registryEntry({ name: 'sandbox' })])
      currentPin('infradev', pin({ release: 'v0.15.4' }))
      currentPin('sandbox', pin({ release: 'v0.16.0' }))
      releaseSchema('v0.15.4', rule)
      releaseSchema('v0.16.0')
      const submitted = submissions()

      await expect(submitSettingsPins(input())).resolves.toEqual({
        submitted: ['sandbox']
      })

      expect(submitted).toHaveLength(1)
      expect(submitted[0].environment).toBe('sandbox')
      expect(jobSummary()).toContain(
        '`infradev`: error, skipped: its pin runs v0.15.4, which has no pin schema that accepts schema 2; move it to a release that does first'
      )
    }
  )

  test('asks once about a release that two environments run', async () => {
    registryOf([registryEntry(), registryEntry({ name: 'sandbox' })])
    currentPin('infradev', pin({ release: 'v0.16.0' }))
    currentPin('sandbox', pin({ release: 'v0.16.0' }))
    // One answer only: nock refuses a second request.
    releaseSchema('v0.16.0')
    submissions(2)

    await expect(submitSettingsPins(input())).resolves.toEqual({
      submitted: ['infradev', 'sandbox']
    })
  })

  test('says an environment with no pin has none to move: its first pin takes the newest settings', async () => {
    registryOf([registryEntry()])
    currentPin('infradev', null)

    await expect(submitSettingsPins(input())).resolves.toEqual({
      submitted: []
    })
    expect(jobSummary()).toContain('`infradev`: no pin yet')
  })

  test('writes nothing again on a rerun of a release already pinned', async () => {
    registryOf([registryEntry()])
    currentPin(
      'infradev',
      pinSchema2({ settings: 'v0.3.0', settingsSha: SETTINGS_SHA })
    )

    await expect(submitSettingsPins(input())).resolves.toEqual({
      submitted: []
    })
    expect(jobSummary()).toContain('`infradev`: already at v0.3.0')
  })

  test('says so when no environment has autoPin', async () => {
    registryOf([registryEntry({ autoPin: false })])

    await expect(submitSettingsPins(input())).resolves.toEqual({
      submitted: []
    })
    expect(jobSummary()).toContain('No environment has autoPin.')
  })

  test('reads ai-platform-environments with the job token, and reads and dispatches in ai-platform-deployments with the App token', async () => {
    const asJob = { reqheaders: { authorization: 'token github-token' } }
    const asApp = { reqheaders: { authorization: 'token app-token' } }
    nock(API, asJob)
      .get(`${ENVIRONMENTS}/contents/registry.json`)
      .query({ ref: 'main' })
      .reply(200, fileContent(registry()))
    nock(API, asApp)
      .get(`${DEPLOYMENTS}/contents/environments%2Finfradev%2Fplatform.json`)
      .query({ ref: 'main' })
      .reply(200, fileContent(pin({ release: 'v0.15.0' }), PIN_BLOB))
    releaseSchema('v0.15.0')
    const dispatched = nock(API, asApp)
      .post(`${DEPLOYMENTS}/actions/workflows/submit.yml/dispatches`)
      .reply(200, dispatchedRun(501, 'ai-platform-deployments'))

    await submitSettingsPins(input())

    expect(dispatched.isDone()).toBe(true)
  })

  test('refuses to run without the App token it needs for ai-platform-deployments', async () => {
    const withoutApp = { ...input(), app: null }

    await expect(submitSettingsPins(withoutApp)).rejects.toMatchObject({
      outcome: 'failed',
      message: expect.stringContaining('needs an App token')
    })
  })

  test('refuses a run with no settings release', async () => {
    await expect(
      submitSettingsPins(input({ AIP_TAG: 'latest' }))
    ).rejects.toMatchObject({
      outcome: 'failed',
      message: 'a release needs a tag vX.Y.Z and a SHA'
    })
  })
})
