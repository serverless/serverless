import { describe, beforeEach, it, expect } from '@jest/globals'
import path from 'path'
import { fileURLToPath } from 'url'
import loadCommonJs from '../load-common-js.js'

const handlerPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../../../../../lib/plugins/aws/custom-resources/resources/api-gateway-route-throttles/handler.js',
)

const context = {
  invokedFunctionArn:
    'arn:aws:lambda:us-east-1:123456789012:function:route-throttles',
  logStreamName: 'stream',
}

describe('api-gateway-route-throttles handler', () => {
  let stage
  let sent
  let responses
  let handler

  const command = (name) =>
    class {
      constructor(input) {
        this.name = name
        this.input = input
      }
    }

  beforeEach(() => {
    stage = { methodSettings: {}, variables: {} }
    sent = []
    responses = []
    class APIGatewayClient {
      constructor() {
        this.config = {}
      }

      async send(cmd) {
        sent.push(cmd)
        if (cmd.name === 'GetStage') {
          if (!stage) {
            throw Object.assign(new Error('Invalid stage identifier'), {
              name: 'NotFoundException',
            })
          }
          return structuredClone(stage)
        }
        if (cmd.name === 'UpdateStage') {
          for (const { op, path: patchPath, value } of cmd.input
            .patchOperations) {
            const [resource, method, ...field] = patchPath.slice(1).split('/')
            if (resource === 'variables') {
              if (op === 'remove') delete stage.variables[method]
              else stage.variables[method] = value
              continue
            }
            const key = `${resource}/${method}`
            if (op === 'remove') {
              delete stage.methodSettings[key]
              continue
            }
            const name = {
              'throttling/rateLimit': 'throttlingRateLimit',
              'throttling/burstLimit': 'throttlingBurstLimit',
              'metrics/enabled': 'metricsEnabled',
            }[field.join('/')]
            stage.methodSettings[key] = {
              ...stage.methodSettings[key],
              [name]: name === 'metricsEnabled' ? value === 'true' : +value,
            }
          }
        }
        return {}
      }
    }
    ;({ handler } = loadCommonJs(handlerPath, {
      '@aws-sdk/client-api-gateway': {
        APIGatewayClient,
        GetStageCommand: command('GetStage'),
        UpdateStageCommand: command('UpdateStage'),
      },
      '../utils': {
        ...loadCommonJs(path.join(path.dirname(handlerPath), '../utils.js'), {
          https: {},
        }),
        handlerWrapper: (fn, PhysicalResourceId) => async (event, ctx) =>
          Promise.resolve(fn({ ...event, PhysicalResourceId }, ctx)).then(
            () => responses.push({ status: 'SUCCESS', PhysicalResourceId }),
            (error) =>
              responses.push({
                status: 'FAILED',
                PhysicalResourceId,
                reason: error.message,
              }),
          ),
      },
    }))
  })

  const properties = (throttles, extra = {}) => ({
    ServiceToken: 'arn',
    RestApiId: 'api-id',
    StageName: 'dev',
    Throttles: throttles.map(
      ([Method, ResourcePath, RateLimit, BurstLimit]) => ({
        Method,
        ResourcePath,
        RateLimit: String(RateLimit),
        BurstLimit: String(BurstLimit),
      }),
    ),
    ...extra,
  })

  const invoke = (RequestType, ResourceProperties, OldResourceProperties) =>
    handler({ RequestType, ResourceProperties, OldResourceProperties }, context)

  it('LIFE-01: creates the throttles on the stage in one update', async () => {
    await invoke('Create', properties([['POST', '/orders', 10.5, 20]]))

    expect(responses).toEqual([
      { status: 'SUCCESS', PhysicalResourceId: 'api-id/dev' },
    ])
    expect(sent.filter(({ name }) => name === 'UpdateStage')).toHaveLength(1)
    expect(stage.methodSettings['~1orders/POST']).toEqual({
      throttlingRateLimit: 10.5,
      throttlingBurstLimit: 20,
    })
    expect(stage.variables).toHaveProperty('slsManagedRouteThrottles')
  })

  it('LIFE-02, LIFE-05, LIFE-18 and LIFE-24: an update, and the rollback that reverses it, use the previous properties', async () => {
    const first = properties([['POST', '/orders', 1, 2]])
    const second = properties([['GET', '/items', 3, 4]])
    await invoke('Create', first)
    await invoke('Update', second, first)
    expect(stage.methodSettings).toEqual({
      '~1items/GET': { throttlingRateLimit: 3, throttlingBurstLimit: 4 },
    })

    // CloudFormation's rollback sends the reverse update.
    await invoke('Update', first, second)
    expect(stage.methodSettings).toEqual({
      '~1orders/POST': { throttlingRateLimit: 1, throttlingBurstLimit: 2 },
    })
  })

  it('CFG-17 and LIFE-11: fails without changing the stage on a conflict', async () => {
    stage.methodSettings['~1orders/POST'] = { metricsEnabled: true }

    await invoke('Create', properties([['POST', '/orders', 1, 2]]))

    expect(responses).toEqual([
      expect.objectContaining({
        status: 'FAILED',
        reason: expect.stringMatching(/POST \/orders.*does not manage/),
      }),
    ])
    expect(sent.map(({ name }) => name)).toEqual(['GetStage'])
  })

  it('LIFE-11: a failed create, and the delete that follows it, leave hand-made settings alone', async () => {
    const manual = { throttlingRateLimit: 1, throttlingBurstLimit: 1 }
    stage.methodSettings['~1manual/GET'] = manual
    stage.methodSettings['~1conflict/POST'] = { metricsEnabled: true }
    const failed = properties([
      ['GET', '/manual', 1, 1],
      ['POST', '/conflict', 5, 5],
    ])

    await invoke('Create', failed)
    await invoke('Delete', failed)

    expect(responses.map(({ status }) => status)).toEqual(['FAILED', 'SUCCESS'])
    expect(stage.methodSettings['~1manual/GET']).toEqual(manual)
    expect(stage.methodSettings['~1conflict/POST']).toEqual({
      metricsEnabled: true,
    })
  })

  it('LIFE-25: deleting the resource kept with no throttles makes no AWS request', async () => {
    await invoke('Delete', properties([]))

    expect(sent).toEqual([])
    expect(responses).toEqual([
      { status: 'SUCCESS', PhysicalResourceId: 'api-id/dev' },
    ])
  })

  it('LIFE-19: delete removes the throttles it applied', async () => {
    const applied = properties([['POST', '/orders', 1, 2]])
    await invoke('Create', applied)
    await invoke('Delete', applied)

    expect(stage.methodSettings).toEqual({})
    expect(stage.variables).toEqual({})
    expect(responses.map(({ status }) => status)).toEqual([
      'SUCCESS',
      'SUCCESS',
    ])
  })

  it('LIFE-19: delete succeeds when the stage no longer exists', async () => {
    stage = null

    await invoke('Delete', properties([['POST', '/orders', 1, 2]]))

    expect(responses).toEqual([
      { status: 'SUCCESS', PhysicalResourceId: 'api-id/dev' },
    ])
  })

  it('CFG-17: settings on a different stage are not treated as managed', async () => {
    stage.methodSettings['~1orders/POST'] = {
      throttlingRateLimit: 9,
      throttlingBurstLimit: 9,
    }
    const before = properties([['POST', '/orders', 9, 9]], {
      StageName: 'old',
    })

    await invoke('Update', properties([['POST', '/orders', 1, 2]]), before)

    expect(responses).toEqual([
      expect.objectContaining({
        status: 'FAILED',
        PhysicalResourceId: 'api-id/dev',
      }),
    ])
  })
})
