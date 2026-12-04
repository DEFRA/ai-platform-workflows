import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import nock from 'nock'

import { prepareValidation } from '../../src/validate.js'
import {
  comparison,
  fileContent,
  gitRef,
  pullRequest,
  pullRequestFile,
  review
} from '../fixtures/github-api.js'
import {
  INFRA_SHA,
  OTHER_SETTINGS_TAG,
  pin,
  pinSchema2,
  registry,
  SETTINGS_SHA
} from '../fixtures/gitops-documents.js'
import {
  API,
  commandInput,
  exportedVariables,
  jobSummary,
  OWNER,
  SHA
} from '../helpers/github.js'

const TENANTS = `/repos/${OWNER}/ai-platform-tenants`
const DEPLOYMENTS = `/repos/${OWNER}/ai-platform-deployments`
const ENVIRONMENTS = `/repos/${OWNER}/ai-platform-environments`
const INFRA = `/repos/${OWNER}/ai-platform-infra`
const PIN = 'environments%2Finfradev%2Fplatform.json'
const HEAD = 'b'.repeat(40)

function input(pull = pullRequest(), repo = 'ai-platform-tenants') {
  return commandInput(
    { env: { AIP_CONFIG: `${process.env.RUNNER_TEMP}/config` } },
    { repo, eventName: 'pull_request', payload: { pull_request: pull } }
  )
}

function changedFiles(repo, files) {
  nock(API)
    .get(`${repo}/pulls/7/files`)
    .query({ per_page: '100' })
    .reply(200, files)
}

function reviews(repo, list) {
  nock(API)
    .get(`${repo}/pulls/7/reviews`)
    .query({ per_page: '100' })
    .reply(200, list)
}

// A schema 1 pin reads the parameters at the one commit main of
// ai-platform-environments is at, resolved once.
const ENV_MAIN = '9'.repeat(40)

function environmentsRepo() {
  nock(API)
    .get(`${ENVIRONMENTS}/git/ref/heads%2Fmain`)
    .reply(200, gitRef(ENV_MAIN))

  for (const path of [
    'registry.json',
    'global.tfvars.json',
    'environments%2Finfradev%2Fplatform.tfvars.json'
  ]) {
    nock(API)
      .get(`${ENVIRONMENTS}/contents/${path}`)
      .query({ ref: ENV_MAIN })
      .reply(200, fileContent(path === 'registry.json' ? registry() : '{}\n'))
  }
}

// A schema 2 pin reads at the commit it names, with the registry composed from
// main. `missing` leaves out the environment's parameter file at the commit.
function environmentsAt(settings, { missing = null } = {}) {
  for (const ref of ['main', settings]) {
    nock(API)
      .get(`${ENVIRONMENTS}/contents/registry.json`)
      .query({ ref })
      .reply(200, fileContent(registry()))
  }

  for (const path of [
    'global.tfvars.json',
    'environments%2Finfradev%2Fplatform.tfvars.json'
  ]) {
    const request = nock(API)
      .get(`${ENVIRONMENTS}/contents/${path}`)
      .query({ ref: settings })

    if (path === missing) {
      request.reply(404, { message: 'Not Found' })
    } else {
      request.reply(200, fileContent(`{"at":"${settings}"}\n`))
    }
  }
}

function tagResolves() {
  nock(API).get(`${INFRA}/git/ref/tags%2Fv0.4.0`).reply(200, gitRef(INFRA_SHA))
}

// The pin schema of a release of ai-platform-infra, as `releaseAcceptsSchema`
// reads it; a null rule is a release with no pin schema.
function releaseSchema(rule, release = 'v0.4.0') {
  return nock(API)
    .get(`${INFRA}/contents/schemas%2Fpin.schema.json`)
    .query({ ref: release })
    .reply(
      rule === null ? 404 : 200,
      rule === null
        ? { message: 'Not Found' }
        : fileContent({ properties: { schemaVersion: rule } })
    )
}

// The settings a pin change proposes: a release tag of ai-platform-environments
// that is not the one the environment runs at.
const NEW_SETTINGS_SHA = '7'.repeat(40)
const NEW_PIN = pinSchema2({
  settings: OTHER_SETTINGS_TAG,
  settingsSha: NEW_SETTINGS_SHA
})

function newSettingsTag(sha = NEW_SETTINGS_SHA) {
  return nock(API)
    .get(`${ENVIRONMENTS}/git/ref/tags%2F${OTHER_SETTINGS_TAG}`)
    .reply(200, gitRef(sha))
}

function newSettingsCompare(status) {
  return nock(API)
    .get(`${ENVIRONMENTS}/compare/${NEW_SETTINGS_SHA}...main`)
    .query(true)
    .reply(status === 404 ? 404 : 200, comparison({ status }))
}

// The pin the pull request proposes at its head, and the pin in force at its base.
function pinChange({ head = NEW_PIN, base = pinSchema2() } = {}) {
  changedFiles(DEPLOYMENTS, [
    pullRequestFile('environments/infradev/platform.json')
  ])
  nock(API)
    .get(`${DEPLOYMENTS}/contents/${PIN}`)
    .query({ ref: HEAD })
    .reply(200, fileContent(head))

  const baseRead = nock(API)
    .get(`${DEPLOYMENTS}/contents/${PIN}`)
    .query({ ref: SHA })

  if (base === null) {
    baseRead.reply(404, { message: 'Not Found' })
  } else {
    baseRead.reply(200, fileContent(base))
  }

  tagResolves()
  reviews(DEPLOYMENTS, [])
}

function validatePinChange() {
  return prepareValidation(
    input(
      pullRequest({ head: { ref: 'engineer/pin', sha: HEAD } }),
      'ai-platform-deployments'
    )
  )
}

describe('prepareValidation', () => {
  test('exports what the checks need for a team file change', async () => {
    changedFiles(TENANTS, [pullRequestFile('environments/infradev/alpha.json')])
    nock(API)
      .get(`${DEPLOYMENTS}/contents/${PIN}`)
      .query({ ref: 'main' })
      .reply(200, fileContent(pin()))
    tagResolves()
    reviews(TENANTS, [
      review('engineer-1', 'APPROVED', HEAD),
      review('engineer-2', 'APPROVED', HEAD),
      review('engineer-2', 'CHANGES_REQUESTED', HEAD),
      review('engineer-3', 'APPROVED', 'old-commit')
    ])
    environmentsRepo()

    await expect(prepareValidation(input())).resolves.toEqual({
      environment: 'infradev',
      release: 'v0.4.0'
    })
    expect(exportedVariables()).toEqual({
      AIP_KIND: 'tenants',
      AIP_ENVIRONMENT: 'infradev',
      AIP_RELEASE: 'v0.4.0',
      AIP_SHA: INFRA_SHA,
      AIP_BASE_SHA: SHA,
      AIP_HEAD_SHA: HEAD,
      AIP_AUTHOR: 'ai-platform-orchestrator[bot]',
      AIP_LABELS: 'gitops,env:infradev',
      AIP_APPROVERS: 'engineer-1'
    })
    expect(jobSummary()).toContain('### infradev at v0.4.0')
  })

  test('validates a team file at the settings the environment pin names (schema 2)', async () => {
    changedFiles(TENANTS, [pullRequestFile('environments/infradev/alpha.json')])
    nock(API)
      .get(`${DEPLOYMENTS}/contents/${PIN}`)
      .query({ ref: 'main' })
      .reply(200, fileContent(pinSchema2()))
    tagResolves()
    reviews(TENANTS, [])
    environmentsAt(SETTINGS_SHA)

    await expect(prepareValidation(input())).resolves.toEqual({
      environment: 'infradev',
      release: 'v0.4.0'
    })
    expect(
      readFileSync(
        join(process.env.RUNNER_TEMP, 'config', 'global.tfvars.json'),
        'utf8'
      )
    ).toBe(`{"at":"${SETTINGS_SHA}"}\n`)
  })

  describe('a pin change that proposes schema 2 settings', () => {
    test('validates at the settings of the pin it replaces, once the proposed settings are proved', async () => {
      pinChange()
      newSettingsTag()
      newSettingsCompare('ahead')
      releaseSchema({ enum: [1, 2] })
      // The proposed settings are read first (proved complete), then the
      // settings of the pin in force, which the checks run on.
      environmentsAt(NEW_SETTINGS_SHA)
      environmentsAt(SETTINGS_SHA)

      await expect(validatePinChange()).resolves.toEqual({
        environment: 'infradev',
        release: 'v0.4.0'
      })

      expect(
        readFileSync(
          join(process.env.RUNNER_TEMP, 'config', 'global.tfvars.json'),
          'utf8'
        )
      ).toBe(`{"at":"${SETTINGS_SHA}"}\n`)
      expect(nock.isDone()).toBe(true)
    })

    test('proves the settings of an environment’s first pin too', async () => {
      pinChange({ base: null })
      newSettingsTag('8'.repeat(40))

      await expect(validatePinChange()).rejects.toMatchObject({
        outcome: 'checks-failed',
        message: expect.stringContaining('not the pinned settingsSha')
      })
    })

    // The refusals submit makes, as one refusal of the checks.
    test.each([
      [
        'a settings tag that does not exist',
        () =>
          nock(API)
            .get(`${ENVIRONMENTS}/git/ref/tags%2F${OTHER_SETTINGS_TAG}`)
            .reply(404, { message: 'Not Found' }),
        `settings ${OTHER_SETTINGS_TAG} is not a tag of ai-platform-environments`
      ],
      [
        'a settings tag that names another commit than the pin does',
        () => newSettingsTag('8'.repeat(40)),
        `settings ${OTHER_SETTINGS_TAG} is ${'8'.repeat(40)} in ai-platform-environments, not the pinned settingsSha ${NEW_SETTINGS_SHA}`
      ],
      [
        'a settings commit on a branch',
        () => {
          newSettingsTag()
          newSettingsCompare('diverged')
        },
        `settings ${OTHER_SETTINGS_TAG} (${NEW_SETTINGS_SHA}) is not a commit on main of ai-platform-environments`
      ],
      [
        'a settings commit that is behind main',
        () => {
          newSettingsTag()
          newSettingsCompare('behind')
        },
        'is not a commit on main of ai-platform-environments'
      ],
      [
        'settings with no parameters for the environment',
        () => {
          newSettingsTag()
          newSettingsCompare('ahead')
          releaseSchema({ enum: [1, 2] })
          environmentsAt(NEW_SETTINGS_SHA, {
            missing: 'environments%2Finfradev%2Fplatform.tfvars.json'
          })
        },
        `ai-platform-environments has no environments/infradev/platform.tfvars.json at ${NEW_SETTINGS_SHA}`
      ],
      [
        'a target release before schema 2',
        () => {
          newSettingsTag()
          newSettingsCompare('ahead')
          releaseSchema({ const: 1 })
        },
        'ai-platform-infra v0.4.0 has no pin schema that accepts schema 2; choose a release that does'
      ],
      [
        'a target release with no pin schema',
        () => {
          newSettingsTag()
          newSettingsCompare('ahead')
          releaseSchema(null)
        },
        'ai-platform-infra v0.4.0 has no pin schema that accepts schema 2; choose a release that does'
      ],
      [
        'a target release whose version rule cannot be read',
        () => {
          newSettingsTag()
          newSettingsCompare('ahead')
          releaseSchema({ oneOf: [{ const: 2 }] })
        },
        'ai-platform-infra v0.4.0 has no pin schema that accepts schema 2; choose a release that does'
      ]
    ])(
      'is refused as checks-failed for %s, before anything is exported',
      async (_why, arrange, message) => {
        pinChange()
        arrange()

        await expect(validatePinChange()).rejects.toMatchObject({
          outcome: 'checks-failed',
          message: expect.stringContaining(message)
        })
        expect(exportedVariables()).not.toHaveProperty('AIP_RELEASE')
      }
    )

    test.each([
      [
        'settings that are not a release tag',
        { settings: 'main' },
        'settings must be a release tag vX.Y.Z'
      ],
      [
        'a settingsSha that is not a commit SHA',
        { settingsSha: 'main' },
        'settingsSha must be a lowercase 40-character commit SHA'
      ],
      [
        'a release that is not a tag',
        { release: 'c'.repeat(40), sha: 'c'.repeat(40) },
        'release must be a tag vX.Y.Z at schema 2'
      ]
    ])(
      'is refused as checks-failed for %s, before it asks GitHub anything',
      async (_why, overrides, message) => {
        pinChange({ head: pinSchema2(overrides) })

        await expect(validatePinChange()).rejects.toMatchObject({
          outcome: 'checks-failed',
          message
        })
      }
    )

    test.each([
      [
        'tag',
        () =>
          nock(API)
            .get(`${ENVIRONMENTS}/git/ref/tags%2F${OTHER_SETTINGS_TAG}`)
            .reply(502, { message: 'Bad Gateway' })
      ],
      [
        'comparison with main',
        () => {
          newSettingsTag()
          nock(API)
            .get(`${ENVIRONMENTS}/compare/${NEW_SETTINGS_SHA}...main`)
            .query(true)
            .reply(502, { message: 'Bad Gateway' })
        }
      ],
      [
        'target release schema read',
        () => {
          newSettingsTag()
          newSettingsCompare('ahead')
          nock(API)
            .get(`${INFRA}/contents/schemas%2Fpin.schema.json`)
            .query({ ref: 'v0.4.0' })
            .reply(502, { message: 'Bad Gateway' })
        }
      ],
      [
        'parameter read',
        () => {
          newSettingsTag()
          newSettingsCompare('ahead')
          releaseSchema({ enum: [1, 2] })
          nock(API)
            .get(`${ENVIRONMENTS}/contents/registry.json`)
            .query({ ref: NEW_SETTINGS_SHA })
            .reply(502, { message: 'Bad Gateway' })
        }
      ]
    ])(
      'is not refused when GitHub fails the %s: the outage is raised so the check can run again',
      async (_what, arrange) => {
        pinChange()
        arrange()

        const error = await validatePinChange().catch((thrown) => thrown)

        expect(error).toMatchObject({ status: 502 })
        expect(error.outcome).toBeUndefined()
      }
    )

    test('reads the release the pin proposes, not the one the environment runs at', async () => {
      pinChange({ head: pinSchema2({ ...NEW_PIN, release: 'v0.5.0' }) })
      newSettingsTag()
      newSettingsCompare('ahead')
      releaseSchema({ const: 1 }, 'v0.5.0')

      await expect(validatePinChange()).rejects.toMatchObject({
        outcome: 'checks-failed',
        message:
          'ai-platform-infra v0.5.0 has no pin schema that accepts schema 2; choose a release that does'
      })
    })

    test('is not proved again when the pull request does not change the pin', async () => {
      changedFiles(DEPLOYMENTS, [
        pullRequestFile('environments/infradev/notes.json')
      ])
      nock(API)
        .get(`${DEPLOYMENTS}/contents/${PIN}`)
        .query({ ref: HEAD })
        .reply(200, fileContent(NEW_PIN))
      nock(API)
        .get(`${DEPLOYMENTS}/contents/${PIN}`)
        .query({ ref: SHA })
        .reply(200, fileContent(pinSchema2()))
      tagResolves()
      reviews(DEPLOYMENTS, [])
      environmentsAt(SETTINGS_SHA)

      await expect(validatePinChange()).resolves.toMatchObject({
        environment: 'infradev'
      })
    })
  })

  test('validates a pin change that names no settings (schema 1) without proving any', async () => {
    pinChange({ head: pin(), base: pin() })
    environmentsRepo()

    await expect(validatePinChange()).resolves.toMatchObject({
      environment: 'infradev'
    })
  })

  test('validates a pin change at the release the environment runs now', async () => {
    changedFiles(DEPLOYMENTS, [
      pullRequestFile('environments/infradev/platform.json')
    ])
    nock(API)
      .get(`${DEPLOYMENTS}/contents/${PIN}`)
      .query({ ref: HEAD })
      .reply(200, fileContent(pin({ release: 'v0.5.0' })))
    nock(API)
      .get(`${DEPLOYMENTS}/contents/${PIN}`)
      .query({ ref: SHA })
      .reply(200, fileContent(pin()))
    tagResolves()
    reviews(DEPLOYMENTS, [])
    environmentsRepo()

    await expect(
      prepareValidation(
        input(
          pullRequest({ head: { ref: 'engineer/pin', sha: HEAD } }),
          'ai-platform-deployments'
        )
      )
    ).resolves.toEqual({ environment: 'infradev', release: 'v0.4.0' })
    expect(exportedVariables()).toMatchObject({
      AIP_KIND: 'pins',
      AIP_APPROVERS: ''
    })
  })

  test.each([
    [
      [
        pullRequestFile('environments/infradev/alpha.json'),
        pullRequestFile('environments/sandbox/alpha.json')
      ],
      2
    ],
    [
      [
        pullRequestFile(
          'environments/sandbox/alpha.json',
          'environments/infradev/alpha.json'
        )
      ],
      2
    ],
    [[pullRequestFile('environments/README.md')], 0],
    [[pullRequestFile('README.md'), pullRequestFile('environments/x.json')], 0]
  ])('refuses a pull request that changes %j', async (files, count) => {
    changedFiles(TENANTS, files)

    await expect(prepareValidation(input())).rejects.toMatchObject({
      outcome: 'checks-failed',
      message: expect.stringContaining(`this one changes ${count}`)
    })
  })

  describe('a pull request that changes nothing under environments/', () => {
    const files = [
      pullRequestFile('.github/CODEOWNERS'),
      pullRequestFile('README.md')
    ]

    test('passes once someone has approved its head, and skips the file checks', async () => {
      changedFiles(TENANTS, files)
      reviews(TENANTS, [
        review('admin-1', 'APPROVED', HEAD),
        review('admin-2', 'COMMENTED', HEAD)
      ])

      await expect(prepareValidation(input())).resolves.toEqual({
        environment: null,
        release: null,
        outcome: 'approved'
      })
      expect(exportedVariables()).toEqual({ AIP_SKIP_VALIDATION: 'true' })
      expect(jobSummary()).toContain('### approved')
      expect(jobSummary()).toContain('admin-1')
    })

    test('keeps an approval that a later comment-only review did not withdraw', async () => {
      changedFiles(TENANTS, files)
      reviews(TENANTS, [
        review('admin-1', 'APPROVED', HEAD),
        review('admin-1', 'COMMENTED', HEAD)
      ])

      await expect(prepareValidation(input())).resolves.toMatchObject({
        outcome: 'approved'
      })
      expect(jobSummary()).toContain('admin-1')
    })

    test.each([
      ['has no review', []],
      ['only has a comment', [review('a', 'COMMENTED', HEAD)]],
      [
        'was approved only before its head moved',
        [review('a', 'APPROVED', 'old')]
      ],
      [
        'had its approval withdrawn',
        [review('a', 'APPROVED', HEAD), review('a', 'CHANGES_REQUESTED', HEAD)]
      ],
      [
        'had its approval dismissed',
        [review('a', 'APPROVED', HEAD), review('a', 'DISMISSED', HEAD)]
      ]
    ])('fails closed when it %s', async (_why, list) => {
      changedFiles(TENANTS, files)
      reviews(TENANTS, list)

      await expect(prepareValidation(input())).rejects.toMatchObject({
        outcome: 'checks-failed',
        message:
          'A pull request that changes nothing under environments/ needs an approving review of its head commit.'
      })
      expect(exportedVariables()).toEqual({})
    })

    test('is still validated when it also changes an environment', async () => {
      changedFiles(TENANTS, [
        ...files,
        pullRequestFile('environments/infradev/alpha.json')
      ])
      nock(API)
        .get(`${DEPLOYMENTS}/contents/${PIN}`)
        .query({ ref: 'main' })
        .reply(200, fileContent(pin()))
      tagResolves()
      reviews(TENANTS, [])
      environmentsRepo()

      await expect(prepareValidation(input())).resolves.toEqual({
        environment: 'infradev',
        release: 'v0.4.0'
      })
      expect(exportedVariables()).not.toHaveProperty('AIP_SKIP_VALIDATION')
    })
  })
})
