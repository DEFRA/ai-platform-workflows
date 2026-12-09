import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import nock from 'nock'

import {
  changedPaths,
  configDir,
  dispatchWorkflow,
  findTagCommit,
  folderExists,
  includesCommit,
  isOnMain,
  lastApplied,
  newestPublishedRelease,
  readFile,
  readJson,
  readEnvironmentsConfig,
  releaseAcceptsSchema,
  tagCommit,
  verifyRelease,
  withApiVersion,
  writeEnvironmentsConfig
} from '../../src/github.js'
import {
  annotatedTag,
  comparison,
  deployment,
  deploymentStatuses,
  dispatchedRun,
  fileContent,
  folderContent,
  gitRef,
  release
} from '../fixtures/github-api.js'
import { API, createOctokit, OWNER } from '../helpers/github.js'

const REPO = { owner: OWNER, repo: 'ai-platform-tenants' }
const INFRA = `/repos/${OWNER}/ai-platform-infra`
const TENANTS = `/repos/${OWNER}/ai-platform-tenants`
const ENVIRONMENTS = `/repos/${OWNER}/ai-platform-environments`

describe('withApiVersion', () => {
  test('sends the contract API version with every request', async () => {
    const scope = nock(API, {
      reqheaders: { 'x-github-api-version': '2026-03-10' }
    })
      .get(`${TENANTS}/git/ref/heads%2Fmain`)
      .reply(200, gitRef('a'.repeat(40)))

    await withApiVersion(createOctokit()).rest.git.getRef({
      ...REPO,
      ref: 'heads/main'
    })

    expect(scope.isDone()).toBe(true)
  })
})

describe('readFile', () => {
  test('decodes the file at the ref', async () => {
    nock(API)
      .get(`${TENANTS}/contents/environments%2Finfradev%2Falpha.json`)
      .query({ ref: 'main' })
      .reply(200, fileContent('{"revision":3}\n'))

    await expect(
      readFile(createOctokit(), {
        ...REPO,
        path: 'environments/infradev/alpha.json',
        ref: 'main'
      })
    ).resolves.toBe('{"revision":3}\n')
  })

  test('is null for a file that does not exist', async () => {
    nock(API).get(`${TENANTS}/contents/missing.json`).query(true).reply(404)

    await expect(
      readFile(createOctokit(), { ...REPO, path: 'missing.json', ref: 'main' })
    ).resolves.toBeNull()
  })

  test('surfaces any other failure', async () => {
    nock(API).get(`${TENANTS}/contents/a.json`).query(true).reply(403, {})

    await expect(
      readFile(createOctokit(), { ...REPO, path: 'a.json', ref: 'main' })
    ).rejects.toMatchObject({ status: 403 })
  })
})

describe('readJson', () => {
  test('parses the file', async () => {
    nock(API)
      .get(`${TENANTS}/contents/a.json`)
      .query(true)
      .reply(200, fileContent({ revision: 3 }))

    await expect(
      readJson(createOctokit(), { ...REPO, path: 'a.json', ref: 'main' })
    ).resolves.toEqual({ revision: 3 })
  })
})

describe('folderExists', () => {
  test('is true for a folder with files', async () => {
    nock(API)
      .get(`${TENANTS}/contents/environments%2Finfradev`)
      .query(true)
      .reply(200, folderContent())

    await expect(
      folderExists(createOctokit(), {
        ...REPO,
        path: 'environments/infradev',
        ref: 'main'
      })
    ).resolves.toBe(true)
  })

  test('is false for a folder that does not exist', async () => {
    nock(API)
      .get(`${TENANTS}/contents/environments%2Fsandbox`)
      .query(true)
      .reply(404)

    await expect(
      folderExists(createOctokit(), {
        ...REPO,
        path: 'environments/sandbox',
        ref: 'main'
      })
    ).resolves.toBe(false)
  })
})

describe('lastApplied', () => {
  function deployments(list) {
    nock(API)
      .get(`${TENANTS}/deployments`)
      .query({ environment: 'infradev', per_page: '30' })
      .reply(200, list)
  }

  function status(id, state) {
    nock(API)
      .get(`${TENANTS}/deployments/${id}/statuses`)
      .query({ per_page: '1' })
      .reply(200, deploymentStatuses(state))
  }

  test('is the commit of the newest deployment that succeeded', async () => {
    deployments([deployment(3, 'c3'), deployment(2, 'c2'), deployment(1, 'c1')])
    status(3, 'failure')
    status(2, 'success')

    await expect(
      lastApplied(createOctokit(), { ...REPO, environment: 'infradev' })
    ).resolves.toBe('c2')
  })

  test('counts a deployment a later success made inactive', async () => {
    deployments([deployment(2, 'c2')])
    status(2, 'inactive')

    await expect(
      lastApplied(createOctokit(), { ...REPO, environment: 'infradev' })
    ).resolves.toBe('c2')
  })

  test('is null before the first successful apply', async () => {
    deployments([deployment(1, 'c1')])
    status(1, 'error')

    await expect(
      lastApplied(createOctokit(), { ...REPO, environment: 'infradev' })
    ).resolves.toBeNull()
  })

  test('asks for the Environment by its exact name', async () => {
    const asked = nock(API)
      .get(`${TENANTS}/deployments`)
      .query({ environment: 'infradev', per_page: '30' })
      .reply(200, [])

    await lastApplied(createOctokit(), { ...REPO, environment: 'infradev' })

    expect(asked.isDone()).toBe(true)
  })
})

describe('changedPaths', () => {
  test('lists every changed path, a rename at both ends', async () => {
    nock(API)
      .get(`${TENANTS}/compare/b1...h1`)
      .query({ per_page: '1' })
      .reply(
        200,
        comparison({
          files: [
            'environments/infradev/alpha.json',
            {
              filename: 'environments/infradev/beta.json',
              previous_filename: 'environments/infradev/gamma.json'
            }
          ]
        })
      )

    await expect(
      changedPaths(createOctokit(), { ...REPO, base: 'b1', head: 'h1' })
    ).resolves.toEqual([
      'environments/infradev/alpha.json',
      'environments/infradev/beta.json',
      'environments/infradev/gamma.json'
    ])
  })

  test('lists nothing for a comparison that has no files', async () => {
    nock(API)
      .get(`${TENANTS}/compare/b1...h1`)
      .query(true)
      .reply(200, { status: 'identical' })

    await expect(
      changedPaths(createOctokit(), { ...REPO, base: 'b1', head: 'h1' })
    ).resolves.toEqual([])
  })

  test('is null when the comparison is too large to list', async () => {
    nock(API)
      .get(`${TENANTS}/compare/b1...h1`)
      .query(true)
      .reply(
        200,
        comparison({
          files: Array.from({ length: 300 }, (_, i) => `file-${i}.json`)
        })
      )

    await expect(
      changedPaths(createOctokit(), { ...REPO, base: 'b1', head: 'h1' })
    ).resolves.toBeNull()
  })
})

describe('configDir', () => {
  test('is where the environments are copied to, config unless a step says otherwise', () => {
    expect(configDir({ AIP_CONFIG: '/tmp/x' })).toBe('/tmp/x')
    expect(configDir({})).toBe('config')
    expect(configDir({ AIP_CONFIG: '' })).toBe('config')
  })
})

describe('includesCommit', () => {
  test('is true for a later commit', async () => {
    nock(API)
      .get(`${TENANTS}/compare/b1...h1`)
      .query(true)
      .reply(200, comparison({ status: 'ahead' }))

    await expect(
      includesCommit(createOctokit(), { ...REPO, base: 'b1', head: 'h1' })
    ).resolves.toBe(true)
  })

  test('is false for an earlier commit', async () => {
    nock(API)
      .get(`${TENANTS}/compare/b1...h1`)
      .query(true)
      .reply(200, comparison({ status: 'behind' }))

    await expect(
      includesCommit(createOctokit(), { ...REPO, base: 'b1', head: 'h1' })
    ).resolves.toBe(false)
  })

  test('is true for the same commit without asking GitHub', async () => {
    await expect(
      includesCommit(createOctokit(), { ...REPO, base: 'c1', head: 'c1' })
    ).resolves.toBe(true)
  })
})

describe('tagCommit', () => {
  test('is the commit a lightweight tag points to', async () => {
    nock(API)
      .get(`${INFRA}/git/ref/tags%2Fv0.4.0`)
      .reply(200, gitRef('c'.repeat(40)))

    await expect(
      tagCommit(createOctokit(), {
        owner: OWNER,
        repo: 'ai-platform-infra',
        tag: 'v0.4.0'
      })
    ).resolves.toBe('c'.repeat(40))
  })

  test('follows an annotated tag to its commit', async () => {
    nock(API)
      .get(`${INFRA}/git/ref/tags%2Fv0.4.0`)
      .reply(200, gitRef('d'.repeat(40), 'tag'))
    nock(API)
      .get(`${INFRA}/git/tags/${'d'.repeat(40)}`)
      .reply(200, annotatedTag('c'.repeat(40)))

    await expect(
      tagCommit(createOctokit(), {
        owner: OWNER,
        repo: 'ai-platform-infra',
        tag: 'v0.4.0'
      })
    ).resolves.toBe('c'.repeat(40))
  })
})

describe('findTagCommit', () => {
  const tag = { owner: OWNER, repo: 'ai-platform-environments', tag: 'v0.2.0' }

  test('is the commit a lightweight tag points to', async () => {
    nock(API)
      .get(`${ENVIRONMENTS}/git/ref/tags%2Fv0.2.0`)
      .reply(200, gitRef('c'.repeat(40)))

    await expect(findTagCommit(createOctokit(), tag)).resolves.toBe(
      'c'.repeat(40)
    )
  })

  test('follows an annotated tag to its commit', async () => {
    nock(API)
      .get(`${ENVIRONMENTS}/git/ref/tags%2Fv0.2.0`)
      .reply(200, gitRef('d'.repeat(40), 'tag'))
    nock(API)
      .get(`${ENVIRONMENTS}/git/tags/${'d'.repeat(40)}`)
      .reply(200, annotatedTag('c'.repeat(40)))

    await expect(findTagCommit(createOctokit(), tag)).resolves.toBe(
      'c'.repeat(40)
    )
  })

  test('is null for a tag GitHub has no ref for', async () => {
    nock(API)
      .get(`${ENVIRONMENTS}/git/ref/tags%2Fv0.2.0`)
      .reply(404, { message: 'Not Found' })

    await expect(findTagCommit(createOctokit(), tag)).resolves.toBeNull()
  })

  test('raises any other failure, so a refusal is never decided on a read that did not happen', async () => {
    nock(API)
      .get(`${ENVIRONMENTS}/git/ref/tags%2Fv0.2.0`)
      .reply(502, { message: 'Bad Gateway' })

    await expect(findTagCommit(createOctokit(), tag)).rejects.toMatchObject({
      status: 502
    })
  })
})

describe('newestPublishedRelease', () => {
  const repository = { owner: OWNER, repo: 'ai-platform-environments' }

  function releases(...items) {
    return nock(API)
      .get(`${ENVIRONMENTS}/releases`)
      .query({ per_page: '100' })
      .reply(200, items)
  }

  test('is the tag with the highest version and the commit it points to, not the newest by date or name', async () => {
    releases(
      release('v0.9.0'),
      release('v0.10.0'),
      release('v0.2.0'),
      release('v1.0.0-rc.1')
    )
    nock(API)
      .get(`${ENVIRONMENTS}/git/ref/tags%2Fv0.10.0`)
      .reply(200, gitRef('c'.repeat(40)))

    await expect(
      newestPublishedRelease(createOctokit(), repository)
    ).resolves.toEqual({ tag: 'v0.10.0', sha: 'c'.repeat(40) })
  })

  test('leaves out drafts, pre-releases and tags that are not vX.Y.Z', async () => {
    releases(
      { ...release('v0.9.0'), draft: true },
      { ...release('v0.8.0'), prerelease: true },
      release('latest'),
      release('v0.3.0')
    )
    nock(API)
      .get(`${ENVIRONMENTS}/git/ref/tags%2Fv0.3.0`)
      .reply(200, gitRef('d'.repeat(40), 'tag'))
    nock(API)
      .get(`${ENVIRONMENTS}/git/tags/${'d'.repeat(40)}`)
      .reply(200, annotatedTag('c'.repeat(40)))

    await expect(
      newestPublishedRelease(createOctokit(), repository)
    ).resolves.toEqual({ tag: 'v0.3.0', sha: 'c'.repeat(40) })
  })

  test('reads every page of releases', async () => {
    nock(API)
      .get(`${ENVIRONMENTS}/releases`)
      .query({ per_page: '100' })
      .reply(200, [release('v0.1.0')], {
        link: `<${API}${ENVIRONMENTS}/releases?per_page=100&page=2>; rel="next"`
      })
    nock(API)
      .get(`${ENVIRONMENTS}/releases`)
      .query({ per_page: '100', page: '2' })
      .reply(200, [release('v0.2.0')])
    nock(API)
      .get(`${ENVIRONMENTS}/git/ref/tags%2Fv0.2.0`)
      .reply(200, gitRef('c'.repeat(40)))

    await expect(
      newestPublishedRelease(createOctokit(), repository)
    ).resolves.toMatchObject({ tag: 'v0.2.0' })
  })

  test('is null when nothing is published', async () => {
    releases({ ...release('v0.1.0'), draft: true })

    await expect(
      newestPublishedRelease(createOctokit(), repository)
    ).resolves.toBeNull()
  })

  test('raises a release whose tag has no ref, never naming another release in its place', async () => {
    releases(release('v0.2.0'), release('v0.1.0'))
    nock(API)
      .get(`${ENVIRONMENTS}/git/ref/tags%2Fv0.2.0`)
      .reply(404, { message: 'Not Found' })

    await expect(
      newestPublishedRelease(createOctokit(), repository)
    ).rejects.toMatchObject({ status: 404 })
  })
})

describe('verifyRelease', () => {
  const SHA = 'c'.repeat(40)

  test('accepts a tag that resolves to the pinned SHA', async () => {
    nock(API).get(`${INFRA}/git/ref/tags%2Fv0.4.0`).reply(200, gitRef(SHA))

    await expect(
      verifyRelease(createOctokit(), OWNER, { release: 'v0.4.0', sha: SHA })
    ).resolves.toBeUndefined()
  })

  test('refuses a tag that resolves elsewhere', async () => {
    nock(API)
      .get(`${INFRA}/git/ref/tags%2Fv0.4.0`)
      .reply(200, gitRef('e'.repeat(40)))

    await expect(
      verifyRelease(createOctokit(), OWNER, { release: 'v0.4.0', sha: SHA })
    ).rejects.toThrow(`v0.4.0 resolves to ${'e'.repeat(40)}, not the pinned`)
  })

  test('accepts a SHA pin that repeats its SHA', async () => {
    await expect(
      verifyRelease(createOctokit(), OWNER, { release: SHA, sha: SHA })
    ).resolves.toBeUndefined()
  })

  test.each([
    [{ release: 'e'.repeat(40), sha: SHA }, 'a SHA pin repeats its sha'],
    [{ release: 'latest', sha: SHA }, 'is not a tag vX.Y.Z or SHA'],
    [{ release: 'v0.4.0', sha: 'main' }, 'is not a commit SHA']
  ])('refuses the inconsistent pin %o', async (pin, message) => {
    await expect(verifyRelease(createOctokit(), OWNER, pin)).rejects.toThrow(
      message
    )
  })
})

describe('dispatchWorkflow', () => {
  test('starts the workflow on main and returns the run', async () => {
    nock(API)
      .post(`${TENANTS}/actions/workflows/apply.yml/dispatches`, {
        ref: 'main',
        inputs: { environment: 'infradev', reason: 'test' }
      })
      .reply(200, dispatchedRun(77))

    await expect(
      dispatchWorkflow(createOctokit(), {
        ...REPO,
        workflow: 'apply.yml',
        inputs: { environment: 'infradev', reason: 'test' }
      })
    ).resolves.toBe(
      'https://github.com/DEFRA/ai-platform-tenants/actions/runs/77'
    )
  })

  test('returns no URL when GitHub does not say which run it started', async () => {
    nock(API)
      .post(`${TENANTS}/actions/workflows/apply.yml/dispatches`)
      .reply(204)

    await expect(
      dispatchWorkflow(createOctokit(), {
        ...REPO,
        workflow: 'apply.yml',
        inputs: {}
      })
    ).resolves.toBeNull()
  })

  test('names a disabled target workflow as the outcome, and never re-enables it', async () => {
    nock(API)
      .post(`${TENANTS}/actions/workflows/apply.yml/dispatches`)
      .reply(422, {
        message: "Cannot trigger a 'workflow_dispatch' on a disabled workflow",
        documentation_url:
          'https://docs.github.com/rest/actions/workflows#create-a-workflow-dispatch-event'
      })

    await expect(
      dispatchWorkflow(createOctokit(), {
        ...REPO,
        workflow: 'apply.yml',
        inputs: {}
      })
    ).rejects.toMatchObject({
      outcome: 'workflow-disabled',
      message: `${OWNER}/ai-platform-tenants apply.yml is disabled; enable it in that repository's Actions tab, then dispatch again`
    })
    expect(nock.pendingMocks()).toEqual([])
  })

  test('surfaces any other dispatch failure as it is', async () => {
    nock(API)
      .post(`${TENANTS}/actions/workflows/apply.yml/dispatches`)
      .reply(422, { message: 'Required input environment not provided' })

    await expect(
      dispatchWorkflow(createOctokit(), {
        ...REPO,
        workflow: 'apply.yml',
        inputs: {}
      })
    ).rejects.toMatchObject({ status: 422, name: 'HttpError' })
  })
})

describe('writeEnvironmentsConfig', () => {
  test('copies the shared and environment parameters from main', async () => {
    for (const [path, text] of [
      ['registry.json', '{"schemaVersion":1}\n'],
      ['global.tfvars.json', '{"location":"uksouth"}\n'],
      [
        'environments%2Finfradev%2Fplatform.tfvars.json',
        '{"environment":"infradev"}\n'
      ]
    ]) {
      nock(API)
        .get(`${ENVIRONMENTS}/contents/${path}`)
        .query({ ref: 'main' })
        .reply(200, fileContent(text))
    }
    const dir = join(process.env.RUNNER_TEMP, 'config')

    await writeEnvironmentsConfig(createOctokit(), {
      owner: OWNER,
      environments: ['infradev'],
      dir
    })

    expect(
      readFileSync(
        join(dir, 'environments', 'infradev', 'platform.tfvars.json'),
        'utf8'
      )
    ).toBe('{"environment":"infradev"}\n')
    expect(readFileSync(join(dir, 'global.tfvars.json'), 'utf8')).toBe(
      '{"location":"uksouth"}\n'
    )
  })

  test('keeps a missing schema 1 parameter file as a plain error', async () => {
    nock(API)
      .get(`${ENVIRONMENTS}/contents/registry.json`)
      .query(true)
      .reply(200, fileContent('{}'))
    nock(API)
      .get(`${ENVIRONMENTS}/contents/global.tfvars.json`)
      .query(true)
      .reply(200, fileContent('{}'))
    nock(API)
      .get(
        `${ENVIRONMENTS}/contents/environments%2Fsandbox%2Fplatform.tfvars.json`
      )
      .query(true)
      .reply(404)

    const error = await writeEnvironmentsConfig(createOctokit(), {
      owner: OWNER,
      environments: ['sandbox'],
      dir: join(process.env.RUNNER_TEMP, 'config')
    }).catch((caught) => caught)

    expect(error).toMatchObject({
      message:
        'ai-platform-environments has no environments/sandbox/platform.tfvars.json'
    })
    expect(error).not.toHaveProperty('outcome')
  })

  describe('at a settings commit', () => {
    const SETTINGS = '5'.repeat(40)
    const dir = () => join(process.env.RUNNER_TEMP, 'config-at-commit')
    const written = (path) => readFileSync(join(dir(), path), 'utf8')

    function entry(name, overrides = {}) {
      return {
        name,
        class: 'platform-test',
        autoPin: true,
        writers: ['ai-platform-orchestrator[bot]'],
        cdp: { environment: 'dev', awsAccount: '111111111111' },
        entra: { enabled: true, tenantId: 'tenant-on-main' },
        runner: { labels: ['ubuntu-26.04'] },
        ...overrides
      }
    }

    function filesAt(ref, registry) {
      for (const [path, text] of [
        ['global.tfvars.json', `{"at":"${ref}"}\n`],
        [
          'environments%2Finfradev%2Fplatform.tfvars.json',
          `{"environment":"infradev","at":"${ref}"}\n`
        ]
      ]) {
        nock(API)
          .get(`${ENVIRONMENTS}/contents/${path}`)
          .query({ ref })
          .reply(200, fileContent(text))
      }

      nock(API)
        .get(`${ENVIRONMENTS}/contents/registry.json`)
        .query({ ref })
        .reply(200, fileContent(registry))
    }

    const write = (options) =>
      writeEnvironmentsConfig(createOctokit(), {
        owner: OWNER,
        environments: ['infradev'],
        dir: dir(),
        ...options
      })

    test('reads every file at the one commit when the registry is not composed (schema 1)', async () => {
      filesAt(SETTINGS, { environments: [entry('infradev')] })

      const registry = await write({ ref: SETTINGS })

      expect(registry.environments[0].name).toBe('infradev')
      expect(written('global.tfvars.json')).toBe(`{"at":"${SETTINGS}"}\n`)
      expect(written('environments/infradev/platform.tfvars.json')).toContain(
        SETTINGS
      )
      expect(JSON.parse(written('registry.json')).environments).toEqual([
        entry('infradev')
      ])
      expect(nock.pendingMocks()).toEqual([])
    })

    test('reads the parameters at the commit and cdp and entra at the commit, every other registry field at main (D3)', async () => {
      filesAt(SETTINGS, {
        environments: [
          entry('infradev', {
            writers: ['someone-removed[bot]'],
            autoPin: false,
            cdp: { environment: 'dev', awsAccount: '222222222222' },
            entra: { enabled: false, tenantId: 'tenant-at-commit' },
            runner: { labels: ['old-runner'] }
          })
        ]
      })
      nock(API)
        .get(`${ENVIRONMENTS}/contents/registry.json`)
        .query({ ref: 'main' })
        .reply(200, fileContent({ environments: [entry('infradev')] }))

      const registry = await write({ ref: SETTINGS, compose: true })

      expect(registry.environments).toEqual([
        entry('infradev', {
          cdp: { environment: 'dev', awsAccount: '222222222222' },
          entra: { enabled: false, tenantId: 'tenant-at-commit' }
        })
      ])
      expect(JSON.parse(written('registry.json'))).toEqual(registry)
      expect(written('global.tfvars.json')).toBe(`{"at":"${SETTINGS}"}\n`)
    })

    test('leaves the other environments of the registry as main has them', async () => {
      filesAt(SETTINGS, { environments: [entry('infradev')] })
      nock(API)
        .get(`${ENVIRONMENTS}/contents/registry.json`)
        .query({ ref: 'main' })
        .reply(
          200,
          fileContent({ environments: [entry('infradev'), entry('sandbox')] })
        )

      const registry = await write({ ref: SETTINGS, compose: true })

      expect(registry.environments.map((e) => e.name)).toEqual([
        'infradev',
        'sandbox'
      ])
    })

    test('drops a cdp that the commit does not have, since cdp is what the commit pins', async () => {
      const { cdp, ...withoutCdp } = entry('infradev')
      filesAt(SETTINGS, { environments: [withoutCdp] })
      nock(API)
        .get(`${ENVIRONMENTS}/contents/registry.json`)
        .query({ ref: 'main' })
        .reply(200, fileContent({ environments: [entry('infradev')] }))

      const registry = await write({ ref: SETTINGS, compose: true })

      expect(registry.environments[0]).not.toHaveProperty('cdp')
    })

    test('refuses a commit whose registry has no entry for the environment', async () => {
      filesAt(SETTINGS, { environments: [entry('sandbox')] })
      nock(API)
        .get(`${ENVIRONMENTS}/contents/registry.json`)
        .query({ ref: 'main' })
        .reply(200, fileContent({ environments: [entry('infradev')] }))

      await expect(
        write({ ref: SETTINGS, compose: true })
      ).rejects.toMatchObject({
        outcome: 'checks-failed',
        message: `ai-platform-environments registry.json at ${SETTINGS} has no entry for infradev`
      })
    })

    test('keeps the registry of main as it is where main has no entry for the environment', async () => {
      filesAt(SETTINGS, { environments: [entry('infradev')] })
      nock(API)
        .get(`${ENVIRONMENTS}/contents/registry.json`)
        .query({ ref: 'main' })
        .reply(200, fileContent({ environments: [entry('sandbox')] }))

      const registry = await write({ ref: SETTINGS, compose: true })

      expect(registry.environments.map((e) => e.name)).toEqual(['sandbox'])
    })

    test('refuses a commit with no registry.json', async () => {
      nock(API)
        .get(`${ENVIRONMENTS}/contents/registry.json`)
        .query({ ref: SETTINGS })
        .reply(404)
      nock(API)
        .get(`${ENVIRONMENTS}/contents/registry.json`)
        .query({ ref: 'main' })
        .reply(200, fileContent({ environments: [entry('infradev')] }))
      nock(API)
        .get(`${ENVIRONMENTS}/contents/global.tfvars.json`)
        .query(true)
        .reply(200, fileContent('{}'))
      nock(API)
        .get(
          `${ENVIRONMENTS}/contents/environments%2Finfradev%2Fplatform.tfvars.json`
        )
        .query(true)
        .reply(200, fileContent('{}'))

      await expect(
        write({ ref: SETTINGS, compose: true })
      ).rejects.toMatchObject({
        outcome: 'checks-failed',
        message: `ai-platform-environments has no registry.json at ${SETTINGS}`
      })
    })

    test('reads the files without writing any, for a check before a commit', async () => {
      filesAt(SETTINGS, { environments: [entry('infradev')] })
      nock(API)
        .get(`${ENVIRONMENTS}/contents/registry.json`)
        .query({ ref: 'main' })
        .reply(200, fileContent({ environments: [entry('infradev')] }))
      const { registry, files } = await readEnvironmentsConfig(
        createOctokit(),
        {
          owner: OWNER,
          environments: ['infradev'],
          ref: SETTINGS,
          compose: true
        }
      )

      expect(registry.environments[0].name).toBe('infradev')
      expect([...files.keys()].sort()).toEqual([
        'environments/infradev/platform.tfvars.json',
        'global.tfvars.json',
        'registry.json'
      ])
    })
  })
})

describe('isOnMain', () => {
  const SETTINGS = '5'.repeat(40)
  const asked = (reply, status = 200) =>
    nock(API)
      .get(`${ENVIRONMENTS}/compare/${SETTINGS}...main`)
      .query(true)
      .reply(status, reply)

  test.each(['ahead', 'identical'])(
    'is true when main is %s of the commit, which is then one of main',
    async (status) => {
      asked(comparison({ status }))

      await expect(
        isOnMain(createOctokit(), {
          owner: OWNER,
          repo: 'ai-platform-environments',
          sha: SETTINGS
        })
      ).resolves.toBe(true)
    }
  )

  test.each(['behind', 'diverged'])(
    'is false when main is %s the commit, which is then on a branch',
    async (status) => {
      asked(comparison({ status }))

      await expect(
        isOnMain(createOctokit(), {
          owner: OWNER,
          repo: 'ai-platform-environments',
          sha: SETTINGS
        })
      ).resolves.toBe(false)
    }
  )

  test('is false for a commit GitHub does not know', async () => {
    asked({ message: 'Not Found' }, 404)

    await expect(
      isOnMain(createOctokit(), {
        owner: OWNER,
        repo: 'ai-platform-environments',
        sha: SETTINGS
      })
    ).resolves.toBe(false)
  })

  test('fails, and so decides nothing, when GitHub is down', async () => {
    asked({ message: 'Server Error' }, 502)

    await expect(
      isOnMain(createOctokit(), {
        owner: OWNER,
        repo: 'ai-platform-environments',
        sha: SETTINGS
      })
    ).rejects.toMatchObject({ status: 502 })
  })
})

describe('releaseAcceptsSchema', () => {
  const SCHEMA = 'schemas%2Fpin.schema.json'
  const schemaAt = (ref, document, status = 200) =>
    nock(API)
      .get(`${INFRA}/contents/${SCHEMA}`)
      .query({ ref })
      .reply(status, status === 200 ? fileContent(document) : document)

  test('is true for a release whose pin schema accepts the version', async () => {
    schemaAt('v0.16.0', { properties: { schemaVersion: { enum: [1, 2] } } })

    await expect(
      releaseAcceptsSchema(createOctokit(), OWNER, 'v0.16.0', 2)
    ).resolves.toBe(true)
  })

  test('is false for a release from before it, which only knows schema 1', async () => {
    schemaAt('v0.15.0', { properties: { schemaVersion: { const: 1 } } })

    await expect(
      releaseAcceptsSchema(createOctokit(), OWNER, 'v0.15.0', 2)
    ).resolves.toBe(false)
  })

  test('is false for a release that has no pin schema, or no such tag', async () => {
    schemaAt('v0.1.0', { message: 'Not Found' }, 404)

    await expect(
      releaseAcceptsSchema(createOctokit(), OWNER, 'v0.1.0', 2)
    ).resolves.toBe(false)
  })

  test('is false for a schema it cannot read the version rule of', async () => {
    schemaAt('v9.0.0', { properties: {} })

    await expect(
      releaseAcceptsSchema(createOctokit(), OWNER, 'v9.0.0', 2)
    ).resolves.toBe(false)
  })

  test('is false for a pin schema that is not JSON', async () => {
    nock(API)
      .get(`${INFRA}/contents/${SCHEMA}`)
      .query({ ref: 'v9.0.1' })
      .reply(200, fileContent('not json'))

    await expect(
      releaseAcceptsSchema(createOctokit(), OWNER, 'v9.0.1', 2)
    ).resolves.toBe(false)
  })

  test('fails, and so decides nothing, when GitHub is down', async () => {
    schemaAt('v0.16.0', { message: 'Server Error' }, 502)

    await expect(
      releaseAcceptsSchema(createOctokit(), OWNER, 'v0.16.0', 2)
    ).rejects.toMatchObject({ status: 502 })
  })
})
