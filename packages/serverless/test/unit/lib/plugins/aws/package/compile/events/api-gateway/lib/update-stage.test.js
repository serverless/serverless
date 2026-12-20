import { jest } from '@jest/globals'
import {
  OWNERSHIP_VARIABLE,
  planRestThrottleOperations,
} from '../../../../../../../../../../lib/plugins/aws/package/compile/events/api-gateway/lib/rest-route-throttles.js'
import updateStage from '../../../../../../../../../../lib/plugins/aws/package/compile/events/api-gateway/lib/hack/update-stage.js'

describe('REST API stage updates', () => {
  let context
  let request

  beforeEach(() => {
    request = jest.fn(async (service, operation) => {
      if (service === 'CloudFormation' && operation === 'describeStackResource')
        return {
          StackResourceDetail: {
            ResourceType: 'AWS::ApiGateway::RestApi',
            PhysicalResourceId: 'owned-api',
          },
        }
      if (service === 'APIGateway' && operation === 'getRestApis')
        return {
          items: [
            { id: 'decoy-api', name: 'same-name' },
            { id: 'owned-api', name: 'same-name' },
          ],
        }
      if (service === 'APIGateway' && operation === 'getDeployments')
        return { items: [{ id: 'deployment' }] }
      if (service === 'APIGateway' && operation === 'getStage')
        return { deploymentId: 'deployment' }
      return {}
    })
    context = {
      state: {
        service: {
          provider: { apiGateway: { metrics: true } },
          functions: { handler: { events: [{ http: 'GET /orders' }] } },
        },
      },
      serverless: {
        service: {
          provider: {
            compiledCloudFormationTemplate: {
              Resources: {
                ApiGatewayRestApi: {
                  Type: 'AWS::ApiGateway::RestApi',
                  Properties: { Name: 'same-name' },
                },
                ApiGatewayDeployment: {
                  Type: 'AWS::ApiGateway::Deployment',
                  Properties: { RestApiId: { Ref: 'ApiGatewayRestApi' } },
                },
              },
            },
          },
        },
        utils: { isEventUsed: jest.fn(() => true) },
      },
      provider: {
        request,
        getAccountInfo: jest.fn(async () => ({
          accountId: '123456789012',
          partition: 'aws',
        })),
        getApiGatewayStage: jest.fn(() => 'staging'),
        naming: {
          getStackName: jest.fn(() => 'service-staging'),
          getApiGatewayName: jest.fn(() => 'same-name'),
        },
      },
      options: { region: 'us-east-1' },
    }
  })

  it('LIFE-17 and LIFE-20: updates the stack-owned API when another API has the same name', async () => {
    await updateStage.updateStage.call(context)

    expect(request).toHaveBeenCalledWith(
      'CloudFormation',
      'describeStackResource',
      {
        StackName: 'service-staging',
        LogicalResourceId: 'ApiGatewayRestApi',
      },
    )
    expect(request).toHaveBeenCalledWith(
      'APIGateway',
      'updateStage',
      expect.objectContaining({ restApiId: 'owned-api', stageName: 'staging' }),
    )
    expect(request).not.toHaveBeenCalledWith(
      'APIGateway',
      'updateStage',
      expect.objectContaining({ restApiId: 'decoy-api' }),
    )
  })

  it('LIFE-17: fails without updating a stage when a name match is ambiguous', async () => {
    context.serverless.service.provider.compiledCloudFormationTemplate.Resources =
      {}

    await expect(updateStage.updateStage.call(context)).rejects.toMatchObject({
      code: 'API_GATEWAY_REST_API_ID_AMBIGUOUS',
    })
    expect(request).not.toHaveBeenCalledWith(
      'APIGateway',
      'updateStage',
      expect.anything(),
    )
  })

  it('LIFE-20: does not update an externally managed REST API', async () => {
    context.state.service.provider.apiGateway.restApiId = 'external-api'

    await updateStage.updateStage.call(context)

    expect(request).not.toHaveBeenCalledWith(
      'CloudFormation',
      'describeStackResource',
      expect.anything(),
    )
    expect(request).not.toHaveBeenCalledWith(
      'APIGateway',
      'updateStage',
      expect.anything(),
    )
  })

  it('LIFE-17: surfaces a CloudFormation lookup failure without updating a stage', async () => {
    request.mockRejectedValue(new Error('CloudFormation access denied'))

    await expect(updateStage.updateStage.call(context)).rejects.toThrow(
      'CloudFormation access denied',
    )
    expect(request).not.toHaveBeenCalledWith(
      'APIGateway',
      'updateStage',
      expect.anything(),
    )
  })

  it('LIFE-16: throttles routes on an existing stage of the stack-owned API', async () => {
    context.state.service.provider = {}
    context.state.service.functions = {
      orders: {
        events: [
          {
            http: {
              method: 'post',
              path: 'orders',
              throttle: { rateLimit: 1, burstLimit: 1 },
            },
          },
        ],
      },
    }

    await updateStage.updateStage.call(context)

    expect(request).toHaveBeenCalledWith('APIGateway', 'updateStage', {
      restApiId: 'owned-api',
      stageName: 'staging',
      patchOperations: [
        {
          op: 'replace',
          path: '/~1orders/POST/throttling/rateLimit',
          value: '1',
        },
        {
          op: 'replace',
          path: '/~1orders/POST/throttling/burstLimit',
          value: '1',
        },
        {
          op: 'replace',
          path: `/variables/${OWNERSHIP_VARIABLE}`,
          value: ownership(['POST /orders']),
        },
      ],
    })
  })

  it('LIFE-13: makes no stage request for a service that never used route throttles', async () => {
    context.state.service.provider = {}

    await updateStage.updateStage.call(context)

    expect(request).not.toHaveBeenCalledWith(
      'APIGateway',
      'updateStage',
      expect.anything(),
    )
  })

  it('LIFE-17: does not clean up throttles on a REST API matched only by name', async () => {
    context.state.service.provider = {}
    context.serverless.service.provider.compiledCloudFormationTemplate.Resources =
      {}
    const respond = request.getMockImplementation()
    request.mockImplementation(async (service, operation, params) => {
      if (operation === 'getRestApis')
        return { items: [{ id: 'other-api', name: 'same-name' }] }
      if (operation === 'getStage')
        return {
          methodSettings: { '~1orders/GET': { throttlingRateLimit: 1 } },
          variables: { [OWNERSHIP_VARIABLE]: ownership(['GET /orders']) },
        }
      return respond(service, operation, params)
    })

    await updateStage.updateStage.call(context)

    expect(request).not.toHaveBeenCalledWith(
      'APIGateway',
      'updateStage',
      expect.anything(),
    )
  })

  it('LIFE-13: does not fail an unthrottled deploy when the stage cannot be read', async () => {
    context.state.service.provider = {}
    request.mockImplementation(async (service, operation) => {
      if (operation === 'getStage') throw new Error('AccessDenied')
      return {
        StackResourceDetail: {
          ResourceType: 'AWS::ApiGateway::RestApi',
          PhysicalResourceId: 'owned-api',
        },
      }
    })

    await expect(updateStage.updateStage.call(context)).resolves.toBeNull()
  })

  // Serves getStage from `stage` and applies updateStage patch operations to
  // it, so a test can check the stage a sequence of deployments leaves behind.
  const simulateStage = (stage) => {
    const fields = {
      'metrics/enabled': ['metricsEnabled', (value) => value === 'true'],
      'throttling/rateLimit': ['throttlingRateLimit', Number],
      'throttling/burstLimit': ['throttlingBurstLimit', Number],
    }
    const applyPatch = ({ op, path, value }) => {
      const [first, ...rest] = path.slice(1).split('/')
      if (first === 'variables') {
        if (op === 'remove') delete stage.variables[rest[0]]
        else stage.variables[rest[0]] = value
        return
      }
      const key = `${first}/${rest[0]}`
      if (op === 'remove') {
        delete stage.methodSettings[key]
        return
      }
      const [field, parse] = fields[rest.slice(1).join('/')]
      stage.methodSettings[key] = {
        ...stage.methodSettings[key],
        [field]: parse(value),
      }
    }
    const simulator = {
      failUpdate: false,
      respondWith: (mock) => {
        const respond = mock.getMockImplementation()
        return async (service, operation, params) => {
          if (operation === 'getStage') return structuredClone(stage)
          if (operation === 'updateStage') {
            if (simulator.failUpdate) throw new Error('TooManyRequests')
            params.patchOperations.forEach(applyPatch)
            return {}
          }
          return respond(service, operation, params)
        }
      },
    }
    return simulator
  }

  it('LIFE-11: keeps the previous throttle when an update fails, and recovers on redeploy', async () => {
    context.state.service.provider = {}
    const event = {
      method: 'get',
      path: 'orders',
      throttle: { rateLimit: 1, burstLimit: 2 },
    }
    context.state.service.functions.orders = { events: [{ http: event }] }
    const stage = {
      deploymentId: 'deployment',
      methodSettings: { '*/*': { metricsEnabled: true } },
      variables: {},
    }
    const simulator = simulateStage(stage)
    request.mockImplementation(simulator.respondWith(request))
    await updateStage.updateStage.call(context)
    const deployed = structuredClone(stage)
    expect(deployed.methodSettings['~1orders/GET']).toMatchObject({
      throttlingRateLimit: 1,
      throttlingBurstLimit: 2,
    })

    event.throttle = { rateLimit: 3, burstLimit: 4 }
    simulator.failUpdate = true
    await expect(updateStage.updateStage.call(context)).rejects.toMatchObject({
      code: 'API_GATEWAY_THROTTLE_UPDATE_FAILED',
      message: expect.stringMatching(
        /CloudFormation deployment succeeded.*deploy again/,
      ),
    })
    expect(stage).toEqual(deployed)

    simulator.failUpdate = false
    await updateStage.updateStage.call(context)
    expect(stage.methodSettings['~1orders/GET']).toEqual({
      metricsEnabled: true,
      throttlingRateLimit: 3,
      throttlingBurstLimit: 4,
    })
    expect(stage.variables[OWNERSHIP_VARIABLE]).toBe(ownership(['GET /orders']))
  })

  it('LIFE-18: reports a failed throttle update as retryable and converges on retry', async () => {
    context.state.service.provider = {}
    context.state.service.functions.orders = {
      events: [
        {
          http: {
            method: 'get',
            path: 'orders',
            throttle: { rateLimit: 1, burstLimit: 2 },
          },
        },
      ],
    }
    const stage = {
      deploymentId: 'deployment',
      methodSettings: {
        '*/*': { metricsEnabled: true },
        '~1health/GET': { loggingLevel: 'ERROR' },
      },
      variables: { other: 'kept' },
    }
    const simulator = simulateStage(stage)
    simulator.failUpdate = true
    request.mockImplementation(simulator.respondWith(request))
    const initial = structuredClone(stage)

    await expect(updateStage.updateStage.call(context)).rejects.toMatchObject({
      code: 'API_GATEWAY_THROTTLE_UPDATE_FAILED',
    })
    expect(stage).toEqual(initial)

    simulator.failUpdate = false
    await updateStage.updateStage.call(context)

    expect(stage).toEqual({
      deploymentId: 'deployment',
      methodSettings: {
        '*/*': { metricsEnabled: true },
        '~1health/GET': { loggingLevel: 'ERROR' },
        '~1orders/GET': {
          metricsEnabled: true,
          throttlingRateLimit: 1,
          throttlingBurstLimit: 2,
        },
      },
      variables: {
        other: 'kept',
        [OWNERSHIP_VARIABLE]: ownership(['GET /orders']),
      },
    })

    request.mockClear()
    await updateStage.updateStage.call(context)
    expect(request).not.toHaveBeenCalledWith(
      'APIGateway',
      'updateStage',
      expect.anything(),
    )
  })

  it('LIFE-19: reconciles a stack-owned REST API that has no function http events', async () => {
    context.state.service.provider = {}
    context.state.service.functions = {}
    context.serverless.utils.isEventUsed.mockReturnValue(false)
    const respond = request.getMockImplementation()
    request.mockImplementation(async (service, operation, params) => {
      if (operation === 'getStage')
        return {
          methodSettings: { '~1orders/GET': { throttlingRateLimit: 1 } },
          variables: { [OWNERSHIP_VARIABLE]: ownership(['GET /orders']) },
        }
      return respond(service, operation, params)
    })

    await updateStage.updateStage.call(context)

    expect(request).toHaveBeenCalledWith('APIGateway', 'updateStage', {
      restApiId: 'owned-api',
      stageName: 'staging',
      patchOperations: [
        { op: 'remove', path: '/~1orders/GET' },
        { op: 'remove', path: `/variables/${OWNERSHIP_VARIABLE}` },
      ],
    })
  })

  it('LIFE-17: resolves the deployed REST API when resources declare another one', async () => {
    const { Resources } =
      context.serverless.service.provider.compiledCloudFormationTemplate
    Resources.UnrelatedRestApi = {
      Type: 'AWS::ApiGateway::RestApi',
      Properties: { Name: 'unrelated' },
    }
    context.state.service.provider = {}
    context.state.service.functions.orders = {
      events: [
        {
          http: {
            method: 'post',
            path: 'orders',
            throttle: { rateLimit: 1, burstLimit: 1 },
          },
        },
      ],
    }

    await updateStage.updateStage.call(context)

    expect(request).toHaveBeenCalledWith(
      'CloudFormation',
      'describeStackResource',
      {
        StackName: 'service-staging',
        LogicalResourceId: 'ApiGatewayRestApi',
      },
    )
    expect(request).not.toHaveBeenCalledWith(
      'APIGateway',
      'getRestApis',
      expect.anything(),
    )
    expect(request).toHaveBeenCalledWith(
      'APIGateway',
      'updateStage',
      expect.objectContaining({ restApiId: 'owned-api' }),
    )
  })
})

const ownership = (routes) =>
  Buffer.from(JSON.stringify(routes)).toString('base64url')

describe('planRestThrottleOperations', () => {
  const throttle = (method, resourcePath, rateLimit, burstLimit) => [
    `${method} ${resourcePath}`,
    { method, resourcePath, rateLimit, burstLimit },
  ]

  it('LIFE-08: copies stage-wide settings onto a new method setting', () => {
    expect(
      planRestThrottleOperations({
        stage: {
          methodSettings: {
            '*/*': { metricsEnabled: true, loggingLevel: 'INFO' },
          },
        },
        desired: new Map([throttle('GET', '/', 2, 3)]),
      }),
    ).toEqual([
      { op: 'replace', path: '/~1/GET/metrics/enabled', value: 'true' },
      { op: 'replace', path: '/~1/GET/logging/loglevel', value: 'INFO' },
      { op: 'replace', path: '/~1/GET/throttling/rateLimit', value: '2' },
      { op: 'replace', path: '/~1/GET/throttling/burstLimit', value: '3' },
      {
        op: 'replace',
        path: `/variables/${OWNERSHIP_VARIABLE}`,
        value: ownership(['GET /']),
      },
    ])
  })

  it('LIFE-02: changes only differing values on a managed setting, using its stored key', () => {
    expect(
      planRestThrottleOperations({
        stage: {
          methodSettings: {
            '/orders/{id}/POST': {
              throttlingRateLimit: 1,
              throttlingBurstLimit: 5,
            },
          },
          variables: {
            [OWNERSHIP_VARIABLE]: ownership(['POST /orders/{id}']),
          },
        },
        desired: new Map([throttle('POST', '/orders/{id}', 2, 5)]),
      }),
    ).toEqual([
      {
        op: 'replace',
        path: '//orders/{id}/POST/throttling/rateLimit',
        value: '2',
      },
    ])
  })

  it('LIFE-05, LIFE-09 and LIFE-19: removes only stale managed settings', () => {
    expect(
      planRestThrottleOperations({
        stage: {
          methodSettings: {
            '*/*': { metricsEnabled: true },
            '~1orders/POST': { throttlingRateLimit: 1 },
            '~1manual/GET': { metricsEnabled: true },
          },
          variables: {
            [OWNERSHIP_VARIABLE]: ownership(['POST /orders']),
            other: 'kept',
          },
        },
        desired: new Map(),
      }),
    ).toEqual([
      { op: 'remove', path: '/~1orders/POST' },
      { op: 'remove', path: `/variables/${OWNERSHIP_VARIABLE}` },
    ])
  })

  it('LIFE-22: copies stage-wide caching onto GET routes only', () => {
    const stage = {
      methodSettings: {
        '*/*': {
          metricsEnabled: true,
          cachingEnabled: true,
          cacheTtlInSeconds: 60,
        },
      },
    }
    const paths = planRestThrottleOperations({
      stage,
      desired: new Map([
        throttle('GET', '/orders', 1, 1),
        throttle('POST', '/orders', 1, 1),
        throttle('ANY', '/items', 1, 1),
      ]),
    }).map(({ path }) => path)
    expect(paths).toEqual(
      expect.arrayContaining([
        '/~1orders/GET/caching/enabled',
        '/~1orders/GET/caching/ttlInSeconds',
        '/~1orders/POST/metrics/enabled',
      ]),
    )
    expect(paths.filter((path) => path.includes('caching'))).toEqual([
      '/~1orders/GET/caching/enabled',
      '/~1orders/GET/caching/ttlInSeconds',
    ])
  })

  it('LIFE-23: turns off caching on a managed non-GET setting', () => {
    expect(
      planRestThrottleOperations({
        stage: {
          methodSettings: {
            '*/*': { cachingEnabled: true },
            '~1orders/POST': {
              cachingEnabled: true,
              throttlingRateLimit: 1,
              throttlingBurstLimit: 1,
            },
          },
          variables: { [OWNERSHIP_VARIABLE]: ownership(['POST /orders']) },
        },
        desired: new Map([throttle('POST', '/orders', 1, 1)]),
      }),
    ).toEqual([
      { op: 'replace', path: '/~1orders/POST/caching/enabled', value: 'false' },
    ])
  })

  it('CFG-17: rejects a route with a method setting the Framework does not manage', () => {
    expect(() =>
      planRestThrottleOperations({
        stage: {
          stageName: 'staging',
          methodSettings: { '~1manual/GET': { metricsEnabled: true } },
        },
        desired: new Map([throttle('GET', '/manual', 1, 1)]),
      }),
    ).toThrow(/GET \/manual.*does not manage/)
  })

  it('LIFE-21: rejects duplicate stored keys for a configured or managed route', () => {
    const methodSettings = { '~1orders/GET': {}, '/orders/GET': {} }
    expect(() =>
      planRestThrottleOperations({
        stage: { methodSettings },
        desired: new Map([throttle('GET', '/orders', 1, 1)]),
      }),
    ).toThrow(/duplicate method settings/)
    expect(() =>
      planRestThrottleOperations({
        stage: {
          methodSettings,
          variables: { [OWNERSHIP_VARIABLE]: ownership(['GET /orders']) },
        },
        desired: new Map(),
      }),
    ).toThrow(/duplicate method settings/)
  })

  it('LIFE-21: ignores duplicate stored keys for an unrelated route', () => {
    expect(
      planRestThrottleOperations({
        stage: {
          methodSettings: { '~1orders/GET': {}, '/orders/GET': {} },
        },
        desired: new Map(),
      }),
    ).toEqual([])
  })
})
