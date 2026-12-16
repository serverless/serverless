import { describe, it, expect, jest } from '@jest/globals'

jest.unstable_mockModule('@serverless/util', () => ({
  log: { info: jest.fn() },
  progress: { get: jest.fn(() => ({ notice: jest.fn() })) },
}))

const createStackMixin = (
  await import('../../../../../../../lib/plugins/aws/deploy/lib/create-stack.js')
).default

const stackId = 'arn:aws:cloudformation:us-east-1:000000000000:stack/shop-dev/1'

const buildCtx = ({ status, express }) => {
  const requests = []
  return {
    ...createStackMixin,
    serverless: { service: { provider: {} } },
    monitorStack: jest.fn(async () => {}),
    requests,
    provider: {
      naming: { getStackName: () => 'shop-dev' },
      request: jest.fn(async (...args) => {
        requests.push(args)
        if (args[1] === 'describeStacks') {
          return {
            Stacks: [
              {
                StackId: stackId,
                StackStatus: status,
                CreationTime: new Date('2026-12-01T00:00:00Z'),
              },
            ],
          }
        }
        return {}
      }),
      isS3TransferAccelerationEnabled: () => false,
      isLegacyDeploymentBucketEnabled: false,
      isExpressDeployment: () => express,
      getCustomDeploymentRole: () => undefined,
    },
  }
}

describe('createStack with a stack whose first deployment rolled back', () => {
  it.each(['ROLLBACK_COMPLETE', 'ROLLBACK_IN_PROGRESS'])(
    'deletes the stack in %s and creates it again in Express mode',
    async (status) => {
      const ctx = buildCtx({ status, express: true })

      await ctx.createStack()

      expect(ctx.requests[1]).toEqual([
        'CloudFormation',
        'deleteStack',
        { StackName: stackId, DeploymentConfig: { Mode: 'EXPRESS' } },
        { sdkVersion: 3 },
      ])
      expect(ctx.monitorStack).toHaveBeenCalledWith('delete', {
        StackId: stackId,
      })
      expect(ctx.createLater).toBe(true)
      expect(ctx.stackStatus).toBeUndefined()
    },
  )

  it('leaves the stack as it is in standard mode', async () => {
    const ctx = buildCtx({ status: 'ROLLBACK_COMPLETE', express: false })

    await ctx.createStack()

    expect(ctx.requests).toHaveLength(1)
    expect(ctx.monitorStack).not.toHaveBeenCalled()
    expect(ctx.createLater).toBeUndefined()
    expect(ctx.stackStatus).toBe('ROLLBACK_COMPLETE')
  })

  it('updates a stack in CREATE_FAILED in Express mode', async () => {
    const ctx = buildCtx({ status: 'CREATE_FAILED', express: true })

    await ctx.createStack()

    expect(ctx.requests).toHaveLength(1)
    expect(ctx.createLater).toBeUndefined()
  })
})
