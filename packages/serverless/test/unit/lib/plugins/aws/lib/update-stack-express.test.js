import { describe, it, expect, jest } from '@jest/globals'

jest.unstable_mockModule('@serverless/util', () => ({
  log: { info: jest.fn() },
  progress: { get: jest.fn(() => ({ notice: jest.fn() })) },
}))

const updateStackMixin = (
  await import('../../../../../../lib/plugins/aws/lib/update-stack.js')
).default

const FAILED_STATE_MESSAGE =
  'This stack is currently in a non-terminal [UPDATE_FAILED] state. To update the stack from this state, please use the disable-rollback parameter with update-stack API. To rollback to the last known good state, use the rollback-stack API'

const EXPRESS_FAILED_STATE_MESSAGE =
  'This stack is in a UPDATE_FAILED state from a previous operation that used EXPRESS deployment mode with disable-rollback. Follow-up operations must use the same DeploymentConfig (mode=EXPRESS) until the stack reaches a *_COMPLETE state. To recover, submit the request with DeploymentConfig mode set to EXPRESS.'

const STANDARD_HINT =
  'The previous deployment failed with rollback disabled, so the stack accepts only a deployment with the same settings until one completes. Deploy again with "provider.disableRollback: true", or run "serverless remove" and deploy again.'
const EXPRESS_HINT =
  'The previous deployment failed with rollback disabled, so the stack accepts only a deployment with the same settings until one completes. Deploy again with "provider.deploymentMode: express" and without "provider.disableRollback: false", or run "serverless remove" and deploy again.'

const buildCtx = ({
  deploymentMethod,
  express = false,
  fail,
  stackMode,
  describeFails = false,
}) => {
  const requests = []
  return {
    ...updateStackMixin,
    bucketName: 'bucket',
    requests,
    serverless: {
      service: {
        provider: { deploymentMethod },
        package: { artifactDirectoryName: 'serverless/shop/dev/1' },
      },
    },
    getUpdateStackParams: () => ({ StackName: 'shop-dev' }),
    getCreateStackParams: () => ({ StackName: 'shop-dev' }),
    getCreateChangeSetParams: () => ({ StackName: 'shop-dev' }),
    getExecuteChangeSetParams: () => ({ StackName: 'shop-dev' }),
    waitForChangeSetCreation: async () => ({ Changes: [{}] }),
    monitorStack: jest.fn(async () => {}),
    provider: {
      naming: {
        getStackName: () => 'shop-dev',
        getCompiledTemplateS3Suffix: () => 'compiled.json',
        getStackChangeSetName: () => 'shop-dev-change-set',
      },
      getRegion: () => 'us-east-1',
      getStackRequestOptions: () =>
        express
          ? { sdkVersion: 3, ignoreConfiguredEndpointUrls: true }
          : undefined,
      getDeploymentConfigRequestOptions: () => ({
        sdkVersion: 3,
        ignoreConfiguredEndpointUrls: true,
      }),
      request: jest.fn(async (...args) => {
        requests.push(args)
        if (fail && fail.method === args[1]) {
          throw Object.assign(new Error(fail.message), fail.details)
        }
        if (args[1] === 'describeStacks') {
          if (describeFails) throw new Error('Access denied')
          return {
            Stacks: [
              {
                StackName: 'shop-dev',
                ...(stackMode ? { DeploymentConfig: { Mode: stackMode } } : {}),
              },
            ],
          }
        }
        return {}
      }),
    },
  }
}

describe('update in Express mode', () => {
  it('sends updateStack through AWS SDK v3', async () => {
    const ctx = buildCtx({ express: true })
    await ctx.update()
    expect(ctx.requests[0].slice(1)).toEqual([
      'updateStack',
      { StackName: 'shop-dev' },
      { sdkVersion: 3, ignoreConfiguredEndpointUrls: true },
    ])
  })

  it('sends createChangeSet through AWS SDK v3', async () => {
    const ctx = buildCtx({ express: true, deploymentMethod: 'changesets' })
    await ctx.update()
    const createChangeSet = ctx.requests.find(
      ([, method]) => method === 'createChangeSet',
    )
    expect(createChangeSet[3]).toEqual({
      sdkVersion: 3,
      ignoreConfiguredEndpointUrls: true,
    })
  })

  it.each([
    ['createStack', undefined],
    ['createChangeSet', 'changesets'],
  ])(
    'sends %s of a first deployment through AWS SDK v3',
    async (method, deploymentMethod) => {
      const ctx = buildCtx({ express: true, deploymentMethod })
      await ctx.createFallback()
      expect(ctx.requests.find(([, m]) => m === method)[3]).toEqual({
        sdkVersion: 3,
        ignoreConfiguredEndpointUrls: true,
      })
    },
  )

  it('treats "No updates are to be performed" from SDK v3 as no change', async () => {
    const ctx = buildCtx({
      express: true,
      fail: {
        method: 'updateStack',
        message: 'No updates are to be performed.',
      },
    })
    await expect(ctx.update()).resolves.toBe(false)
  })
})

describe('update onto a stack left failed with rollback disabled', () => {
  it.each([
    ['updateStack', undefined],
    ['createChangeSet', 'changesets'],
    ['executeChangeSet', 'changesets'],
  ])(
    'adds how to deploy again when %s is refused after a standard-mode failure',
    async (method, deploymentMethod) => {
      const ctx = buildCtx({
        deploymentMethod,
        stackMode: 'STANDARD',
        fail: { method, message: FAILED_STATE_MESSAGE },
      })
      const error = await ctx.update().catch((e) => e)
      expect(error.code).toBe(
        'AWS_CLOUDFORMATION_STACK_FAILED_WITH_ROLLBACK_DISABLED',
      )
      expect(error.message).toBe(`${FAILED_STATE_MESSAGE}\n${STANDARD_HINT}`)
      expect(
        ctx.requests.find(([, m]) => m === 'describeStacks').slice(2),
      ).toEqual([
        { StackName: 'shop-dev' },
        { sdkVersion: 3, ignoreConfiguredEndpointUrls: true },
      ])
    },
  )

  it('keeps the AWS details of the refused call', async () => {
    const providerError = { code: 'ValidationError', statusCode: 400 }
    const ctx = buildCtx({
      stackMode: 'STANDARD',
      fail: {
        method: 'updateStack',
        message: FAILED_STATE_MESSAGE,
        details: { providerError, statusCode: 400, requestId: 'req-1' },
      },
    })
    const error = await ctx.update().catch((e) => e)
    expect(error.providerError).toBe(providerError)
    expect(error.statusCode).toBe(400)
    expect(error.requestId).toBe('req-1')
  })

  it('names express mode when the failed deployment used it', async () => {
    const ctx = buildCtx({
      express: true,
      stackMode: 'EXPRESS',
      fail: { method: 'updateStack', message: FAILED_STATE_MESSAGE },
    })
    const error = await ctx.update().catch((e) => e)
    expect(error.message).toBe(`${FAILED_STATE_MESSAGE}\n${EXPRESS_HINT}`)
  })

  it('names express mode from the CloudFormation message without a lookup', async () => {
    const ctx = buildCtx({
      fail: { method: 'updateStack', message: EXPRESS_FAILED_STATE_MESSAGE },
    })
    const error = await ctx.update().catch((e) => e)
    expect(error.code).toBe(
      'AWS_CLOUDFORMATION_STACK_FAILED_WITH_ROLLBACK_DISABLED',
    )
    expect(error.message).toBe(
      `${EXPRESS_FAILED_STATE_MESSAGE}\n${EXPRESS_HINT}`,
    )
    expect(ctx.requests.some(([, m]) => m === 'describeStacks')).toBe(false)
  })

  it('keeps the standard hint when the stack lookup fails', async () => {
    const ctx = buildCtx({
      describeFails: true,
      fail: { method: 'updateStack', message: FAILED_STATE_MESSAGE },
    })
    const error = await ctx.update().catch((e) => e)
    expect(error.message).toBe(`${FAILED_STATE_MESSAGE}\n${STANDARD_HINT}`)
  })

  it('passes other errors through unchanged', async () => {
    const original = new Error('Access denied')
    const ctx = buildCtx({
      fail: { method: 'updateStack', message: 'Access denied' },
    })
    const error = await ctx.update().catch((e) => e)
    expect(error.message).toBe(original.message)
    expect(error.code).toBeUndefined()
  })
})
