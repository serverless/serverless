import fs from 'fs'
import os from 'os'
import path from 'path'
import crypto from 'crypto'
import {
  describe,
  it,
  expect,
  jest,
  beforeEach,
  afterEach,
} from '@jest/globals'

jest.unstable_mockModule('@serverless/util', () => ({
  log: {
    warning: jest.fn(),
    get: jest.fn(() => ({ debug: jest.fn() })),
  },
}))

const checkForChangesMixin = (
  await import('../../../../../../../lib/plugins/aws/deploy/lib/check-for-changes.js')
).default
const normalizeFiles = (
  await import('../../../../../../../lib/plugins/aws/lib/normalize-files.js')
).default

const sha256 = (buffer) =>
  crypto.createHash('sha256').update(buffer).digest('base64')

const IGNORE = { ignoreEnvironment: ['SENTRY_RELEASE'] }

const template = ({ release, digest, memorySize = 1024 }) => ({
  Resources: {
    AlphaLambdaFunction: {
      Type: 'AWS::Lambda::Function',
      Properties: {
        Code: { S3Bucket: 'bucket', S3Key: 'k' },
        MemorySize: memorySize,
        Environment: { Variables: { SENTRY_RELEASE: release } },
      },
    },
    [`AlphaLambdaVersion${digest}`]: {
      Type: 'AWS::Lambda::Version',
      Properties: { FunctionName: { Ref: 'AlphaLambdaFunction' } },
    },
  },
})

const state = ({ release, digest, changeDetection }) => ({
  service: {
    service: 'svc',
    provider: {
      environment: { SENTRY_RELEASE: release },
      ...(changeDetection && { changeDetection }),
    },
    functions: {
      alpha: {
        handler: 'a.handler',
        environment: {},
        versionLogicalId: `AlphaLambdaVersion${digest}`,
      },
    },
  },
  package: {},
})

// A service with one function, deployed with SENTRY_RELEASE=aaa111 and
// packaged again with `current`.
describe('checkIfDeploymentIsNecessary with ignored environment variables', () => {
  let tempDir

  beforeEach(() => {
    tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'check-for-changes-ignored-environment-'),
    )
    fs.mkdirSync(path.join(tempDir, '.serverless'))
  })

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  const run = async ({ changeDetection, current, deployedWith }) => {
    const deployed = { release: 'aaa111', digest: 'Abc', ...deployedWith }
    const deployedState = state({ ...deployed, changeDetection })
    const currentState = state({ ...current, changeDetection })
    fs.writeFileSync(
      path.join(tempDir, '.serverless', 'serverless-state.json'),
      JSON.stringify(currentState),
    )
    const service = {
      package: {},
      provider: {
        ...(changeDetection && { changeDetection }),
        compiledCloudFormationTemplate: template(current),
        shouldNotDeploy: false,
      },
      getAllLayers: () => [],
      getAllFunctions: () => ['alpha'],
      getFunction: () => ({}),
    }
    const opts = normalizeFiles.changeDetectionOptions(service)
    // The hashes the last deploy stored, computed as upload-artifacts does.
    const objects = [
      {
        Key: 'serverless/svc/dev/1/compiled-cloudformation-template.json',
        LastModified: new Date('2026-12-10T00:00:01Z'),
        Metadata: {
          filesha256: sha256(
            JSON.stringify(
              normalizeFiles.normalizeCloudFormationTemplate(
                template(deployed),
                opts,
              ),
            ),
          ),
        },
      },
      {
        Key: 'serverless/svc/dev/1/serverless-state.json',
        LastModified: new Date('2026-12-10T00:00:01Z'),
        Metadata: {
          filesha256: sha256(
            JSON.stringify(normalizeFiles.normalizeState(deployedState, opts)),
          ),
        },
      },
    ]
    const ctx = {
      ...checkForChangesMixin,
      stackStatus: 'UPDATE_COMPLETE',
      stackLastUpdatedTime: new Date('2026-12-10T00:00:05Z'),
      previousDeploymentState: deployedState,
      provider: {
        naming: { getServiceStateFileName: () => 'serverless-state.json' },
      },
      serverless: { serviceDir: tempDir, service },
    }
    await ctx.checkIfDeploymentIsNecessary(
      objects,
      new Date('2026-12-10T00:00:02Z'),
    )
    return ctx
  }

  it('skips when only an ignored value changed, and names it', async () => {
    const ctx = await run({
      changeDetection: IGNORE,
      current: { release: 'bbb222', digest: 'Def' },
    })

    expect(ctx.serverless.service.provider.shouldNotDeploy).toBe(true)
    expect(ctx.ignoredEnvironmentVariablesNotDeployed).toEqual([
      'SENTRY_RELEASE',
    ])
  })

  it('skips an unchanged service without naming anything', async () => {
    const ctx = await run({
      changeDetection: IGNORE,
      current: { release: 'aaa111', digest: 'Abc' },
    })

    expect(ctx.serverless.service.provider.shouldNotDeploy).toBe(true)
    expect(ctx.ignoredEnvironmentVariablesNotDeployed).toEqual([])
  })

  it('deploys when something else changed too', async () => {
    const ctx = await run({
      changeDetection: IGNORE,
      current: { release: 'bbb222', digest: 'Def', memorySize: 2048 },
    })

    expect(ctx.serverless.service.provider.shouldNotDeploy).toBe(false)
  })

  it('deploys on a new value without the option, as before', async () => {
    const ctx = await run({ current: { release: 'bbb222', digest: 'Def' } })

    expect(ctx.serverless.service.provider.shouldNotDeploy).toBe(false)
  })
})
