import { jest } from '@jest/globals'
import fs from 'fs'
import os from 'os'
import path from 'path'

// Packaging REST throttles adds the custom resource's Lambda, which builds a
// zip in the service directory; that is covered by the custom resource tests.
jest.unstable_mockModule(
  '../../../../../../../../lib/plugins/aws/custom-resources/index.js',
  () => ({ addCustomResourceToService: jest.fn(async () => {}) }),
)

const { default: Serverless } =
  await import('../../../../../../../../lib/serverless.js')
const { default: AwsProvider } =
  await import('../../../../../../../../lib/plugins/aws/provider.js')
const { default: AwsCompileApigEvents } =
  await import('../../../../../../../../lib/plugins/aws/package/compile/events/api-gateway/index.js')
const { default: HttpApiEvents } =
  await import('../../../../../../../../lib/plugins/aws/package/compile/events/http-api.js')
const { default: AwsCompileWebsockets } =
  await import('../../../../../../../../lib/plugins/aws/package/compile/events/websockets/index.js')
const { default: AwsCompileAlbEvents } =
  await import('../../../../../../../../lib/plugins/aws/package/compile/events/alb/index.js')
const { default: Deploy } =
  await import('../../../../../../../../lib/plugins/deploy.js')

let cacheDir
let previousCacheDir

beforeAll(() => {
  cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sls-throttle-schema-'))
  previousCacheDir = process.env.SLS_SCHEMA_CACHE_BASE_DIR
  process.env.SLS_SCHEMA_CACHE_BASE_DIR = cacheDir
})

afterAll(() => {
  if (previousCacheDir === undefined) {
    delete process.env.SLS_SCHEMA_CACHE_BASE_DIR
  } else {
    process.env.SLS_SCHEMA_CACHE_BASE_DIR = previousCacheDir
  }
  fs.rmSync(cacheDir, { recursive: true, force: true })
})

// Builds a service with the REST and HTTP API compilers registered, as a
// package run would.
const createService = (functions, mode = 'error') => {
  const config = {
    service: 'orders',
    configValidationMode: mode,
    provider: { name: 'aws', runtime: 'nodejs24.x' },
    functions,
  }
  const serverless = new Serverless({
    commands: ['package'],
    options: {},
    servicePath: process.cwd(),
    serviceConfigFileName: 'serverless.yml',
    service: config,
  })
  serverless.credentialProviders = { aws: { getCredentials: jest.fn() } }
  serverless.service.loadServiceFileParam()
  const options = { stage: 'dev', region: 'us-east-1' }
  const provider = new AwsProvider(serverless, options)
  serverless.setProvider('aws', provider)
  const rest = new AwsCompileApigEvents(serverless, options)
  const http = new HttpApiEvents(serverless)
  // Created on compile: schema validation reads the same provider object.
  const compile = async () => {
    serverless.service.provider.compiledCloudFormationTemplate ??= {
      Resources: {},
      Outputs: {},
    }
    await rest.hooks['package:compileEvents']()
    await http.hooks['package:compileEvents']()
  }
  const resources = () =>
    Object.values(
      serverless.service.provider.compiledCloudFormationTemplate.Resources,
    )
  return {
    config,
    serverless,
    options,
    provider,
    rest,
    http,
    compile,
    resources,
  }
}

const routeEvent = (eventType, throttle) => ({
  [eventType]: {
    path: '/orders',
    method: 'post',
    ...(throttle !== undefined && { throttle }),
  },
})

const validate = async (eventType, throttle, mode = 'error') => {
  const { config, serverless, rest, http } = createService(
    {
      orders: {
        handler: 'handler.orders',
        events: [routeEvent(eventType, throttle)],
      },
    },
    mode,
  )
  await serverless.configSchemaHandler.validateConfig(config)
  if (mode !== 'error') {
    await (eventType === 'http' ? rest : http).hooks['package:compileEvents']()
  }
}

it.each(['http', 'httpApi'])(
  'CFG-01: accepts a numeric throttle in the %s schema',
  async (eventType) => {
    await expect(
      validate(eventType, { rateLimit: 10.5, burstLimit: 20 }),
    ).resolves.toBeUndefined()
  },
)

describe.each(['http', 'httpApi'])('%s CFG-08 and CFG-10', (eventType) => {
  const invalid = [
    null,
    '10',
    false,
    -1,
    -0.5,
    NaN,
    Infinity,
    -Infinity,
    { Ref: 'Limit' },
  ]
  it.each(
    ['rateLimit', 'burstLimit'].flatMap((field) =>
      invalid.map((value) => [field, value]),
    ),
  )(
    'rejects invalid %s value %p even when validation is off',
    async (field, value) => {
      await expect(
        validate(
          eventType,
          { rateLimit: 10, burstLimit: 20, [field]: value },
          'off',
        ),
      ).rejects.toThrow(new RegExp(field))
    },
  )
})

describe.each(['http', 'httpApi'])('%s CFG-11', (eventType) => {
  it.each([
    ['missing burst', { rateLimit: 10 }],
    ['unknown property', { rateLimit: 10, burstLimit: 20, perIp: true }],
    ['invalid number', { rateLimit: -1, burstLimit: 20 }],
  ])('rejects %s in every config validation mode', async (_label, throttle) => {
    for (const mode of ['error', 'warn', 'off']) {
      await expect(
        validate(eventType, structuredClone(throttle), mode),
      ).rejects.toThrow()
    }
  })
})

it.each(['http', 'httpApi'])(
  'CFG-05: rejects an array containing a throttle in the %s schema',
  async (eventType) => {
    await expect(
      validate(eventType, [{ rateLimit: 10, burstLimit: 20 }]),
    ).rejects.toThrow()
  },
)

it.each(['http', 'httpApi'])(
  'CFG-02: accepts zero limits in the %s schema',
  async (eventType) => {
    await expect(
      validate(eventType, { rateLimit: 0, burstLimit: 0 }),
    ).resolves.toBeUndefined()
  },
)

it.each(['http', 'httpApi'])(
  'CFG-08: rejects a numeric string in the %s schema',
  async (eventType) => {
    await expect(
      validate(eventType, { rateLimit: '10', burstLimit: 20 }),
    ).rejects.toThrow()
  },
)

it.each(['http', 'httpApi'])(
  'CFG-04: synthesizes no throttle for %s events without one or in shorthand',
  async (eventType) => {
    const events = [
      { [eventType]: { path: '/orders', method: 'post' } },
      { [eventType]: 'GET /shorthand' },
    ]
    const { config, serverless, compile, resources } = createService({
      orders: { handler: 'handler.orders', events: structuredClone(events) },
    })

    await serverless.configSchemaHandler.validateConfig(config)
    await compile()

    const [objectEvent, shorthandEvent] =
      serverless.service.functions.orders.events
    expect(objectEvent[eventType]).not.toHaveProperty('throttle')
    expect(shorthandEvent[eventType]).toBe('GET /shorthand')
    for (const resource of resources()) {
      expect(JSON.stringify(resource)).not.toMatch(/Throttl/)
    }
  },
)

describe.each(['http', 'httpApi'])('%s CFG-12', (eventType) => {
  it.each([
    [{ rateLimit: 10, burstLimit: 1.5 }, 'burstLimit must be an integer'],
    [{ rateLimit: -1, burstLimit: 20 }, 'rateLimit must be a finite number'],
    [
      { rateLimit: 10, burstLimit: 20, perIp: true },
      'unknown properties: perIp',
    ],
    [{ rateLimit: 10 }, 'burstLimit must be an integer'],
  ])(
    'names the event type, function, route and property of %p',
    async (throttle, problem) => {
      const { rest, http } = createService(
        {
          createOrder: {
            handler: 'handler.create',
            events: [
              {
                [eventType]: {
                  path: '/orders/{id}',
                  method: 'post',
                  throttle,
                },
              },
            ],
          },
        },
        'off',
      )

      const compileEvents = (eventType === 'http' ? rest : http).hooks[
        'package:compileEvents'
      ]
      await expect((async () => compileEvents())()).rejects.toThrow(
        `Invalid ${eventType} throttle for function "createOrder" route "POST /orders/{id}": ${problem}`,
      )
    },
  )
})

it('ROUTE-08: keeps REST and HTTP throttles on their own API stages', async () => {
  const { serverless, compile, resources } = createService({
    restOrders: {
      handler: 'handler.rest',
      events: [routeEvent('http', { rateLimit: 10, burstLimit: 20 })],
    },
    httpOrders: {
      handler: 'handler.http',
      events: [routeEvent('httpApi', { rateLimit: 30, burstLimit: 40 })],
    },
  })

  await compile()

  const httpStage = resources().find(
    (resource) => resource.Type === 'AWS::ApiGatewayV2::Stage',
  )
  expect(httpStage.Properties.RouteSettings).toEqual({
    'POST /orders': { ThrottlingRateLimit: 30, ThrottlingBurstLimit: 40 },
  })
  const restThrottles = resources().find(
    (resource) => resource.Type === 'Custom::ApiGatewayRouteThrottles',
  )
  expect(restThrottles.Properties.Throttles).toEqual([
    { Method: 'POST', ResourcePath: '/orders', RateLimit: 10, BurstLimit: 20 },
  ])
  const restDeployment = resources().find(
    (resource) => resource.Type === 'AWS::ApiGateway::Deployment',
  )
  expect(restDeployment.Properties).not.toHaveProperty('StageDescription')
})

it.each(['http', 'httpApi'])(
  'LIFE-12: an invalid %s throttle stops deploy before any AWS request',
  async (eventType) => {
    const { serverless, options, provider, compile } = createService(
      {
        orders: {
          handler: 'handler.orders',
          events: [routeEvent(eventType, { rateLimit: 10, burstLimit: 1.5 })],
        },
      },
      'off',
    )
    const request = jest.spyOn(provider, 'request')
    serverless.pluginManager.spawn = jest.fn(async (name) => {
      if (name === 'package') await compile()
    })

    await expect(
      new Deploy(serverless, options).hooks['before:deploy:deploy'](),
    ).rejects.toMatchObject({ code: 'INVALID_API_GATEWAY_ROUTE_THROTTLE' })
    expect(serverless.pluginManager.spawn).toHaveBeenCalledWith('package')
    expect(request).not.toHaveBeenCalled()
  },
)

it('BEH-03: adds no throttle to WebSocket or ALB event resources', async () => {
  const compileOthers = async (throttle) => {
    const { serverless, options, compile, resources } = createService({
      orders: {
        handler: 'handler.orders',
        events: [
          routeEvent('http', throttle),
          routeEvent('httpApi', throttle),
          { websocket: { route: '$connect' } },
          {
            alb: {
              listenerArn:
                'arn:aws:elasticloadbalancing:us-east-1:123456789012:listener/app/orders/50dc6c495c0c9188/f2f7dc8efc522ab2',
              priority: 1,
              conditions: { path: '/alb' },
            },
          },
        ],
      },
    })
    await compile()
    await new AwsCompileWebsockets(serverless, options).hooks[
      'package:compileEvents'
    ]()
    await new AwsCompileAlbEvents(serverless, options).hooks[
      'package:compileEvents'
    ]()
    return resources().filter(
      (resource) =>
        resource.Type.startsWith('AWS::ElasticLoadBalancingV2::') ||
        JSON.stringify(resource).includes('WebsocketsApi'),
    )
  }

  const unthrottled = await compileOthers()
  const throttled = await compileOthers({ rateLimit: 10, burstLimit: 20 })
  expect(throttled.length).toBeGreaterThan(0)
  expect(throttled).toEqual(unthrottled)
  for (const resource of throttled) {
    expect(JSON.stringify(resource)).not.toMatch(/Throttl/)
  }
})
