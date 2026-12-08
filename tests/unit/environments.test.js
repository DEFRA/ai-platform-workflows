import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import nock from 'nock'

import {
  latestRelease,
  planEnvironmentsValidation,
  stageEnvironments
} from '../../src/environments.js'
import { fileContent, gitRef, release } from '../fixtures/github-api.js'
import {
  INFRA_SHA,
  pin,
  registry,
  registryEntry
} from '../fixtures/gitops-documents.js'
import {
  API,
  commandInput,
  exportedVariables,
  jobSummary,
  OWNER
} from '../helpers/github.js'

const INFRA = `/repos/${OWNER}/ai-platform-infra`
const ENVIRONMENTS = `/repos/${OWNER}/ai-platform-environments`
const DEPLOYMENTS = `/repos/${OWNER}/ai-platform-deployments`
const HEAD = 'b'.repeat(40)
const OLDER_SHA = 'd'.repeat(40)
const LATEST_SHA = 'e'.repeat(40)

describe('latestRelease', () => {
  test('exports the newest infra release and its commit under names that leave the caller own release alone', async () => {
    nock(API).get(`${INFRA}/releases/latest`).reply(200, release('v0.4.0'))
    nock(API)
      .get(`${INFRA}/git/ref/tags%2Fv0.4.0`)
      .reply(200, gitRef('c'.repeat(40)))

    await expect(
      latestRelease(commandInput({}, { repo: 'ai-platform-environments' }))
    ).resolves.toEqual({ release: 'v0.4.0', sha: 'c'.repeat(40) })
    // AIP_TAG and AIP_SHA of a settings release stay as they are.
    expect(exportedVariables()).toEqual({
      AIP_INFRA_RELEASE: 'v0.4.0',
      AIP_INFRA_SHA: 'c'.repeat(40)
    })
  })
})

describe('planEnvironmentsValidation', () => {
  function input() {
    return commandInput(
      {},
      {
        repo: 'ai-platform-environments',
        eventName: 'pull_request',
        payload: { pull_request: { number: 9, head: { sha: HEAD } } }
      }
    )
  }

  function registryAtHead(entries) {
    nock(API, { reqheaders: { authorization: 'token github-token' } })
      .get(`${ENVIRONMENTS}/contents/registry.json`)
      .query({ ref: HEAD })
      .reply(200, fileContent(registry(entries)))
  }

  function pinnedAt(environment, document) {
    const scope = nock(API, {
      reqheaders: { authorization: 'token app-token' }
    })
      .get(
        `${DEPLOYMENTS}/contents/environments%2F${environment}%2Fplatform.json`
      )
      .query({ ref: 'main' })

    return document ? scope.reply(200, fileContent(document)) : scope.reply(404)
  }

  function tagAt(tag, sha) {
    nock(API).get(`${INFRA}/git/ref/tags%2F${tag}`).reply(200, gitRef(sha))
  }

  function latestIs(tag, sha) {
    nock(API).get(`${INFRA}/releases/latest`).reply(200, release(tag))
    tagAt(tag, sha)
  }

  test('validates each environment at the release its own pin names', async () => {
    registryAtHead([registryEntry(), registryEntry({ name: 'sandbox' })])
    pinnedAt('infradev', pin({ release: 'v0.16.0', sha: INFRA_SHA }))
    pinnedAt('sandbox', pin({ release: 'v0.15.0', sha: OLDER_SHA }))
    tagAt('v0.16.0', INFRA_SHA)
    tagAt('v0.15.0', OLDER_SHA)

    await expect(planEnvironmentsValidation(input())).resolves.toEqual({
      matrix: {
        include: [
          { release: 'v0.16.0', sha: INFRA_SHA, environments: 'infradev' },
          { release: 'v0.15.0', sha: OLDER_SHA, environments: 'sandbox' }
        ]
      }
    })
    expect(jobSummary()).toContain('`infradev` at v0.16.0')
    expect(jobSummary()).toContain('`sandbox` at v0.15.0')
  })

  test('validates environments on the same release together, once', async () => {
    registryAtHead([registryEntry(), registryEntry({ name: 'sandbox' })])
    pinnedAt('infradev', pin({ release: 'v0.16.0', sha: INFRA_SHA }))
    pinnedAt('sandbox', pin({ release: 'v0.16.0', sha: INFRA_SHA }))
    tagAt('v0.16.0', INFRA_SHA)
    tagAt('v0.16.0', INFRA_SHA)

    const { matrix } = await planEnvironmentsValidation(input())

    expect(matrix.include).toEqual([
      {
        release: 'v0.16.0',
        sha: INFRA_SHA,
        environments: 'infradev,sandbox'
      }
    ])
  })

  test('validates an environment with no pin at the latest release, looked up once', async () => {
    registryAtHead([
      registryEntry(),
      registryEntry({ name: 'sandbox' }),
      registryEntry({ name: 'dev' })
    ])
    pinnedAt('infradev', pin({ release: 'v0.15.0', sha: OLDER_SHA }))
    pinnedAt('sandbox', null)
    pinnedAt('dev', null)
    tagAt('v0.15.0', OLDER_SHA)
    latestIs('v0.17.0', LATEST_SHA)

    const { matrix } = await planEnvironmentsValidation(input())

    expect(matrix.include).toEqual([
      { release: 'v0.15.0', sha: OLDER_SHA, environments: 'infradev' },
      { release: 'v0.17.0', sha: LATEST_SHA, environments: 'sandbox,dev' }
    ])
  })

  test('validates at the commit a pin names as its release, for a break-glass pin', async () => {
    registryAtHead([registryEntry()])
    pinnedAt('infradev', pin({ release: OLDER_SHA, sha: OLDER_SHA }))

    const { matrix } = await planEnvironmentsValidation(input())

    expect(matrix.include).toEqual([
      { release: OLDER_SHA, sha: OLDER_SHA, environments: 'infradev' }
    ])
  })

  test('refuses a pin whose release is not the commit it names, as a pin change is refused', async () => {
    registryAtHead([registryEntry()])
    pinnedAt('infradev', pin({ release: 'v0.16.0', sha: INFRA_SHA }))
    tagAt('v0.16.0', OLDER_SHA)

    await expect(planEnvironmentsValidation(input())).rejects.toThrow(
      /v0\.16\.0 resolves to .* not the pinned/
    )
  })

  test('refuses an environment name that is not a registry name, before it reaches a path', async () => {
    registryAtHead([registryEntry({ name: '../x' })])

    await expect(planEnvironmentsValidation(input())).rejects.toMatchObject({
      outcome: 'checks-failed',
      message: expect.stringContaining('invalid environment')
    })
  })

  test.each([
    ['a registry with no environments list', { schemaVersion: 1 }],
    ['an empty registry', { schemaVersion: 1, environments: [] }]
  ])(
    'leaves %s to the checks: one run at the latest release over everything',
    async (_, document) => {
      nock(API)
        .get(`${ENVIRONMENTS}/contents/registry.json`)
        .query({ ref: HEAD })
        .reply(200, fileContent(document))
      latestIs('v0.17.0', LATEST_SHA)

      const { matrix } = await planEnvironmentsValidation(input())

      expect(matrix.include).toEqual([
        { release: 'v0.17.0', sha: LATEST_SHA, environments: '' }
      ])
    }
  )

  test('fails on a pull request whose head has no registry.json', async () => {
    nock(API)
      .get(`${ENVIRONMENTS}/contents/registry.json`)
      .query({ ref: HEAD })
      .reply(404)

    await expect(planEnvironmentsValidation(input())).rejects.toMatchObject({
      outcome: 'checks-failed',
      message: expect.stringContaining('registry.json')
    })
  })
})

describe('stageEnvironments', () => {
  let root

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'aip-stage-'))
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  function write(path, text) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }

  function checkout(names = ['alpha', 'beta', 'gamma']) {
    write(
      'source/registry.json',
      JSON.stringify(
        registry(names.map((name) => registryEntry({ name }))),
        null,
        2
      )
    )
    write('source/global.tfvars.json', '{"shared":true}')

    for (const name of names) {
      write(
        `source/environments/${name}/platform.tfvars.json`,
        `{"environment":"${name}"}`
      )
    }
  }

  function stage(environments) {
    return stageEnvironments({
      ...commandInput(),
      env: {
        AIP_SOURCE: join(root, 'source'),
        AIP_CONFIG: join(root, 'stage'),
        AIP_ENVIRONMENTS: environments
      }
    })
  }

  function staged() {
    const registered = JSON.parse(
      readFileSync(join(root, 'stage/registry.json'), 'utf8')
    ).environments.map((entry) => entry.name)

    return {
      registered,
      folders: readdirSync(join(root, 'stage/environments')).sort()
    }
  }

  test('copies the shared parameters and only the listed environments, the registry cut to them', async () => {
    checkout()

    await expect(stage('alpha,gamma')).resolves.toEqual({
      environments: ['alpha', 'gamma']
    })

    expect(staged()).toEqual({
      registered: ['alpha', 'gamma'],
      folders: ['alpha', 'gamma']
    })
    expect(readFileSync(join(root, 'stage/global.tfvars.json'), 'utf8')).toBe(
      '{"shared":true}'
    )
    expect(
      readFileSync(
        join(root, 'stage/environments/gamma/platform.tfvars.json'),
        'utf8'
      )
    ).toBe('{"environment":"gamma"}')
  })

  test('keeps every other field of a registry entry', async () => {
    checkout()

    await stage('beta')

    const [entry] = JSON.parse(
      readFileSync(join(root, 'stage/registry.json'), 'utf8')
    ).environments

    expect(entry).toEqual(registryEntry({ name: 'beta' }))
  })

  test('copies everything when no environment is listed', async () => {
    checkout()

    await expect(stage('')).resolves.toEqual({
      environments: ['alpha', 'beta', 'gamma']
    })
    expect(staged().folders).toEqual(['alpha', 'beta', 'gamma'])
  })

  test('leaves a missing file or folder for the checks to report', async () => {
    checkout(['alpha'])
    rmSync(join(root, 'source/global.tfvars.json'))
    rmSync(join(root, 'source/environments/alpha'), { recursive: true })

    await stage('alpha')

    expect(existsSync(join(root, 'stage/global.tfvars.json'))).toBe(false)
    expect(existsSync(join(root, 'stage/environments/alpha'))).toBe(false)
    expect(
      JSON.parse(
        readFileSync(join(root, 'stage/registry.json'), 'utf8')
      ).environments.map((entry) => entry.name)
    ).toEqual(['alpha'])
  })

  test('refuses a folder under environments/ that the registry does not list, which the staged copy would hide', async () => {
    checkout()
    write('source/environments/orphan/platform.tfvars.json', '{}')

    await expect(stage('alpha')).rejects.toMatchObject({
      outcome: 'checks-failed',
      message: 'environments/orphan is not in the registry'
    })
  })

  test('refuses a regular file under environments/ that the registry does not list, as the checks would', async () => {
    checkout()
    write('source/environments/orphan', 'not a folder')

    await expect(stage('alpha')).rejects.toMatchObject({
      outcome: 'checks-failed',
      message: 'environments/orphan is not in the registry'
    })
  })

  test('copies an unregistered file too when everything is staged, so the checks see it', async () => {
    checkout()
    write('source/environments/README.md', 'stray')

    await stage('')

    expect(
      readFileSync(join(root, 'stage/environments/README.md'), 'utf8')
    ).toBe('stray')
  })

  test.each([
    ['one the registry does not list', 'alpha,delta', /delta is not in the/],
    ['a name that is not a registry name', '../etc', /invalid environment/]
  ])('refuses %s', async (_, names, message) => {
    checkout()

    await expect(stage(names)).rejects.toMatchObject({
      outcome: 'checks-failed',
      message: expect.stringMatching(message)
    })
  })

  test('stages everything when AIP_ENVIRONMENTS is not set at all', async () => {
    checkout()

    await expect(stage(undefined)).resolves.toEqual({
      environments: ['alpha', 'beta', 'gamma']
    })
    expect(staged().folders).toEqual(['alpha', 'beta', 'gamma'])
  })

  test('stages a checkout with no environments/ folder, leaving the checks to report each missing parameters file', async () => {
    checkout(['alpha'])
    rmSync(join(root, 'source/environments'), { recursive: true })

    await expect(stage('alpha')).resolves.toEqual({
      environments: ['alpha']
    })
    expect(existsSync(join(root, 'stage/environments'))).toBe(false)
    expect(existsSync(join(root, 'stage/registry.json'))).toBe(true)
  })

  test.each([
    ['one environment is listed', 'alpha', ['alpha']],
    ['none is listed', '', []]
  ])(
    'copies a registry with no environments list as it is, for the checks to judge, when %s',
    async (_, names, expected) => {
      write('source/registry.json', '{"schemaVersion":1}')
      write('source/environments/alpha/platform.tfvars.json', '{}')

      await expect(stage(names)).resolves.toEqual({ environments: expected })
      expect(
        JSON.parse(readFileSync(join(root, 'stage/registry.json'), 'utf8'))
      ).toEqual({ schemaVersion: 1 })
      expect(
        existsSync(join(root, 'stage/environments/alpha/platform.tfvars.json'))
      ).toBe(true)
    }
  )

  test.each([
    ['no registry.json', null],
    ['a registry that is not JSON', '{']
  ])('refuses a checkout with %s', async (_, text) => {
    write('source/global.tfvars.json', '{}')

    if (text !== null) {
      write('source/registry.json', text)
    }

    await expect(stage('')).rejects.toMatchObject({
      outcome: 'checks-failed',
      message: expect.stringContaining('registry.json')
    })
  })
})
