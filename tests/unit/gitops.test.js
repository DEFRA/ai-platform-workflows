import nock from 'nock'

import {
  createSettingsReader,
  environmentName,
  kindOf,
  OutcomeError,
  pinnedRelease
} from '../../src/gitops.js'
import { fileContent, gitRef } from '../fixtures/github-api.js'
import {
  INFRA_SHA,
  pin,
  pinSchema2,
  SETTINGS_SHA,
  SETTINGS_TAG
} from '../fixtures/gitops-documents.js'
import { API, createContext, createOctokit, OWNER } from '../helpers/github.js'

const DEPLOYMENTS = `/repos/${OWNER}/ai-platform-deployments`
const ENVIRONMENTS = `/repos/${OWNER}/ai-platform-environments`
const INFRA = `/repos/${OWNER}/ai-platform-infra`
const PIN = 'environments%2Finfradev%2Fplatform.json'
const MAIN = '9'.repeat(40)

function tagResolves(sha = INFRA_SHA) {
  nock(API).get(`${INFRA}/git/ref/tags%2Fv0.4.0`).reply(200, gitRef(sha))
}

const AT_SCHEMA_1 = {
  release: 'v0.4.0',
  sha: INFRA_SHA,
  schemaVersion: 1,
  settings: null,
  settingsSha: null
}

describe('environmentName', () => {
  test('accepts a registry entry name', () => {
    expect(environmentName('infradev')).toBe('infradev')
  })

  test.each(['Infradev', '../x', '', undefined])(
    'refuses %s as checks-failed',
    (value) => {
      expect(() => environmentName(value)).toThrow(OutcomeError)
      expect(() => environmentName(value)).toThrow('invalid environment')
    }
  )
})

describe('kindOf', () => {
  test.each([
    ['ai-platform-tenants', 'tenants'],
    ['ai-platform-deployments', 'pins']
  ])('knows %s holds %s', (repo, kind) => {
    expect(kindOf(repo)).toBe(kind)
  })

  test('refuses any other repository', () => {
    expect(() => kindOf('ai-platform-infra')).toThrow(
      'this runs only in ai-platform-tenants or ai-platform-deployments'
    )
  })
})

describe('pinnedRelease', () => {
  test('reads a tenants change at the pin on main of the deployments repository', async () => {
    nock(API)
      .get(`${DEPLOYMENTS}/contents/${PIN}`)
      .query({ ref: 'main' })
      .reply(200, fileContent(pin()))
    tagResolves()

    await expect(
      pinnedRelease({
        github: createOctokit(),
        app: createOctokit('app'),
        context: createContext(),
        kind: 'tenants',
        environment: 'infradev'
      })
    ).resolves.toEqual(AT_SCHEMA_1)
  })

  test('reads a pin change at the pin it replaces', async () => {
    nock(API)
      .get(`${DEPLOYMENTS}/contents/${PIN}`)
      .query({ ref: 'base-sha' })
      .reply(200, fileContent(pin()))
    tagResolves()

    await expect(
      pinnedRelease({
        github: createOctokit(),
        app: createOctokit('app'),
        context: createContext({ repo: 'ai-platform-deployments' }),
        kind: 'pins',
        environment: 'infradev',
        ref: 'base-sha',
        fallback: pin({ release: 'v0.5.0' })
      })
    ).resolves.toEqual(AT_SCHEMA_1)
  })

  test("reads an environment's first pin at its own release", async () => {
    nock(API).get(`${DEPLOYMENTS}/contents/${PIN}`).query(true).reply(404)
    tagResolves()

    await expect(
      pinnedRelease({
        github: createOctokit(),
        app: createOctokit('app'),
        context: createContext({ repo: 'ai-platform-deployments' }),
        kind: 'pins',
        environment: 'infradev',
        ref: 'base-sha',
        fallback: pin()
      })
    ).resolves.toEqual(AT_SCHEMA_1)
  })

  test('names the settings release of a schema 2 pin, its tag and its commit', async () => {
    nock(API)
      .get(`${DEPLOYMENTS}/contents/${PIN}`)
      .query({ ref: 'main' })
      .reply(200, fileContent(pinSchema2()))
    tagResolves()

    await expect(
      pinnedRelease({
        github: createOctokit(),
        app: createOctokit('app'),
        context: createContext(),
        kind: 'tenants',
        environment: 'infradev'
      })
    ).resolves.toEqual({
      release: 'v0.4.0',
      sha: INFRA_SHA,
      schemaVersion: 2,
      settings: SETTINGS_TAG,
      settingsSha: SETTINGS_SHA
    })
    // Only the infra release's tag was read: the settings tag is never
    // resolved outside submit.
    expect(nock.pendingMocks()).toEqual([])
  })

  test('names the settings of the pin being written, when it is the first', async () => {
    nock(API).get(`${DEPLOYMENTS}/contents/${PIN}`).query(true).reply(404)
    tagResolves()

    await expect(
      pinnedRelease({
        github: createOctokit(),
        app: createOctokit('app'),
        context: createContext({ repo: 'ai-platform-deployments' }),
        kind: 'pins',
        environment: 'infradev',
        ref: 'main',
        fallback: pinSchema2()
      })
    ).resolves.toMatchObject({
      schemaVersion: 2,
      settings: SETTINGS_TAG,
      settingsSha: SETTINGS_SHA
    })
  })

  test('treats a pin with no schemaVersion as schema 1, with no settings', async () => {
    const { schemaVersion, ...legacy } = pin()
    nock(API)
      .get(`${DEPLOYMENTS}/contents/${PIN}`)
      .query(true)
      .reply(200, fileContent(legacy))
    tagResolves()

    await expect(
      pinnedRelease({
        github: createOctokit(),
        app: createOctokit('app'),
        context: createContext(),
        kind: 'tenants',
        environment: 'infradev'
      })
    ).resolves.toMatchObject({
      schemaVersion: 1,
      settings: null,
      settingsSha: null
    })
  })

  test('refuses an environment with no pin yet', async () => {
    nock(API).get(`${DEPLOYMENTS}/contents/${PIN}`).query(true).reply(404)

    await expect(
      pinnedRelease({
        github: createOctokit(),
        app: createOctokit('app'),
        context: createContext(),
        kind: 'tenants',
        environment: 'infradev'
      })
    ).rejects.toMatchObject({
      outcome: 'checks-failed',
      message: 'infradev has no platform pin yet'
    })
  })
})

describe('createSettingsReader', () => {
  function headOfEnvironments() {
    return nock(API)
      .get(`${ENVIRONMENTS}/git/ref/heads%2Fmain`)
      .reply(200, gitRef(MAIN))
  }

  test('reads a schema 2 pin at its settingsSha, composing the registry, and asks GitHub nothing (the tag is never resolved)', async () => {
    const read = createSettingsReader(createOctokit('app'), OWNER)

    await expect(
      read({
        schemaVersion: 2,
        settings: SETTINGS_TAG,
        settingsSha: SETTINGS_SHA
      })
    ).resolves.toEqual({ ref: SETTINGS_SHA, compose: true })
    expect(nock.pendingMocks()).toEqual([])
  })

  test('reads a schema 1 pin at the one commit main of ai-platform-environments is at', async () => {
    const asked = headOfEnvironments()
    const read = createSettingsReader(createOctokit('app'), OWNER)

    await expect(
      read({ schemaVersion: 1, settings: null, settingsSha: null })
    ).resolves.toEqual({
      ref: MAIN,
      compose: false
    })
    expect(asked.isDone()).toBe(true)
  })

  test('resolves main once for every schema 1 pin it reads, so they all read the same commit', async () => {
    headOfEnvironments()
    const read = createSettingsReader(createOctokit('app'), OWNER)
    const schema1 = { schemaVersion: 1, settings: null, settingsSha: null }

    const first = await read(schema1)
    const second = await read(schema1)

    expect(second).toEqual(first)
    expect(nock.pendingMocks()).toEqual([])
  })

  test('does not resolve main for a reader that only meets schema 2 pins', async () => {
    const read = createSettingsReader(createOctokit('app'), OWNER)
    const schema2 = {
      schemaVersion: 2,
      settings: SETTINGS_TAG,
      settingsSha: SETTINGS_SHA
    }

    await read(schema2)
    await read(schema2)
  })
})
