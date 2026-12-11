import fs from 'fs'
import os from 'os'
import path from 'path'
import { describe, it, expect, jest } from '@jest/globals'

jest.unstable_mockModule('@serverless/util', () => ({
  log: {
    info: jest.fn(),
    debug: jest.fn(),
    warning: jest.fn(),
    get: jest.fn(() => ({ debug: jest.fn() })),
  },
  progress: { get: jest.fn(() => ({ notice: jest.fn(), remove: jest.fn() })) },
}))

const uploadArtifacts = (
  await import('../../../../../../../lib/plugins/aws/deploy/lib/upload-artifacts.js')
).default
const checkForChanges = (
  await import('../../../../../../../lib/plugins/aws/deploy/lib/check-for-changes.js')
).default

// The hashes `upload-artifacts` stores with a deployment and the hashes
// `check-for-changes` computes for the next one, from the same service.
const template = ({ release, digest, memorySize = 512 }) => ({
  Resources: {
    AlphaLambdaFunction: {
      Type: 'AWS::Lambda::Function',
      Properties: {
        Code: { S3Bucket: 'b', S3Key: `serverless/s/dev/${release}/a.zip` },
        MemorySize: memorySize,
        Environment: { Variables: { SENTRY_RELEASE: release, OTHER: 'x' } },
      },
    },
    [`AlphaLambdaVersion${digest}`]: {
      Type: 'AWS::Lambda::Version',
      Properties: {
        FunctionName: { Ref: 'AlphaLambdaFunction' },
        CodeSha256: 'c',
      },
    },
  },
  Outputs: {
    AlphaLambdaFunctionQualifiedArn: {
      Value: { Ref: `AlphaLambdaVersion${digest}` },
    },
  },
})

const state = ({ release, digest, memorySize = 512 }, changeDetection) => ({
  service: {
    service: 's',
    provider: {
      environment: { SENTRY_RELEASE: release, OTHER: 'x' },
      ...(changeDetection && { changeDetection }),
    },
    functions: {
      alpha: {
        handler: 'h',
        memorySize,
        versionLogicalId: `AlphaLambdaVersion${digest}`,
      },
    },
  },
  package: { artifactDirectoryName: `serverless/s/dev/${release}` },
})

const plugin = (config, changeDetection) => {
  const serviceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'change-detection-'))
  fs.mkdirSync(path.join(serviceDir, '.serverless'))
  fs.writeFileSync(
    path.join(serviceDir, '.serverless', 'serverless-state.json'),
    JSON.stringify(state(config, changeDetection)),
  )
  const uploads = []
  const service = {
    service: 's',
    package: { artifactDirectoryName: 'serverless/s/dev/1' },
    provider: {
      ...(changeDetection && { changeDetection }),
      compiledCloudFormationTemplate: template(config),
      shouldNotDeploy: false,
    },
    getAllLayers: () => [],
    getAllFunctions: () => ['alpha'],
    getFunction: () => ({}),
  }
  return {
    uploads,
    service,
    ...uploadArtifacts,
    ...checkForChanges,
    bucketName: 'b',
    options: {},
    stackStatus: 'UPDATE_COMPLETE',
    stackLastUpdatedTime: new Date('2026-12-10T00:00:05Z'),
    provider: {
      naming: {
        getServiceStateFileName: () => 'serverless-state.json',
        getCompiledTemplateS3Suffix: () =>
          'compiled-cloudformation-template.json',
      },
      request: async (service, method, params) => {
        uploads.push(params)
      },
    },
    serverless: { serviceDir, service },
  }
}

const deploy = async (config, changeDetection) => {
  const deployment = plugin(config, changeDetection)
  const compiled = JSON.stringify(
    deployment.service.provider.compiledCloudFormationTemplate,
  )
  await deployment.uploadCloudFormationFile()
  await deployment.uploadStateFile()
  // The deployed template is the compiled one, unmasked and unchanged
  expect(deployment.uploads[0].Body).toBe(compiled)
  expect(
    JSON.stringify(deployment.service.provider.compiledCloudFormationTemplate),
  ).toBe(compiled)
  return {
    objects: deployment.uploads.map((upload) => ({
      Key: upload.Key,
      LastModified: new Date('2026-12-10T00:00:01Z'),
      Metadata: upload.Metadata,
    })),
    state: state(config, changeDetection),
  }
}

const next = async (previous, config, changeDetection) => {
  const deployment = plugin(config, changeDetection)
  deployment.previousDeploymentState = previous.state
  await deployment.checkIfDeploymentIsNecessary(
    previous.objects,
    new Date('2026-12-10T00:00:02Z'),
  )
  return {
    skip: deployment.service.provider.shouldNotDeploy,
    notDeployed: deployment.ignoredEnvironmentVariablesNotDeployed,
  }
}

const IGNORE = { ignoreEnvironment: ['SENTRY_RELEASE'] }
const RELEASE_A = { release: 'aaa', digest: 'Abc' }
const RELEASE_B = { release: 'bbb', digest: 'Def' }

describe('change detection from upload to the next deploy', () => {
  it('skips a deployment that differs only in an ignored value', async () => {
    const previous = await deploy(RELEASE_A, IGNORE)
    expect(await next(previous, RELEASE_B, IGNORE)).toEqual({
      skip: true,
      notDeployed: ['SENTRY_RELEASE'],
    })
    expect(await next(previous, RELEASE_A, IGNORE)).toEqual({
      skip: true,
      notDeployed: [],
    })
  })

  it('deploys when anything else changed too', async () => {
    const previous = await deploy(RELEASE_A, IGNORE)
    const changed = await next(
      previous,
      { ...RELEASE_B, digest: 'Ghi', memorySize: 1024 },
      IGNORE,
    )
    expect(changed.skip).toBe(false)
  })

  it('deploys once when the list is added, extended or removed', async () => {
    const withList = await deploy(RELEASE_A, IGNORE)
    expect((await next(withList, RELEASE_A, undefined)).skip).toBe(false)
    expect(
      (
        await next(withList, RELEASE_A, {
          ignoreEnvironment: ['SENTRY_RELEASE', 'OTHER'],
        })
      ).skip,
    ).toBe(false)
    const withoutList = await deploy(RELEASE_A, undefined)
    expect((await next(withoutList, RELEASE_A, IGNORE)).skip).toBe(false)
    expect((await next(withoutList, RELEASE_A, undefined)).skip).toBe(true)
    expect((await next(withoutList, RELEASE_B, undefined)).skip).toBe(false)
  })
})
