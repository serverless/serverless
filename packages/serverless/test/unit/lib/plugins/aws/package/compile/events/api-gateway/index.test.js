import { jest } from '@jest/globals'

// Mock Utils
jest.unstable_mockModule('@serverless/util', () => ({
  getOrCreateGlobalDeploymentBucket: jest.fn(),
  log: {
    debug: jest.fn(),
    warning: jest.fn(),
    get: jest.fn(() => ({ debug: jest.fn(), warning: jest.fn() })),
  },
  progress: { get: jest.fn() },
  style: { aside: jest.fn() },
  writeText: jest.fn(),
  ServerlessError: class ServerlessError extends Error {
    constructor(message, code) {
      super(message)
      this.code = code
    }
  },
  ServerlessErrorCodes: { INVALID_CONFIG: 'INVALID_CONFIG' },
  addProxyToAwsClient: jest.fn((client) => client),
  stringToSafeColor: jest.fn((str) => str),
  getPluginWriters: jest.fn(() => ({})),
  getPluginConstructors: jest.fn(() => ({})),
  write: jest.fn(),
}))

const addCustomResourceToService = jest.fn(async () => {})
jest.unstable_mockModule(
  '../../../../../../../../../lib/plugins/aws/custom-resources/index.js',
  () => ({ addCustomResourceToService }),
)

const { log } = await import('@serverless/util')
const { default: Serverless } =
  await import('../../../../../../../../../lib/serverless.js')
const { default: AwsProvider } =
  await import('../../../../../../../../../lib/plugins/aws/provider.js')
const { default: AwsCompileApigEvents } =
  await import('../../../../../../../../../lib/plugins/aws/package/compile/events/api-gateway/index.js')

const THROTTLES_RESOURCE = 'CustomApiGatewayRouteThrottles'

describe('AwsCompileApigEvents', () => {
  let serverless
  let awsCompileApigEvents
  let options

  // The REST throttles as packaged: the custom resource's Throttles property.
  const packagedThrottles = () =>
    (
      serverless.service.provider.compiledCloudFormationTemplate.Resources[
        THROTTLES_RESOURCE
      ]?.Properties.Throttles ?? []
    ).map((throttle) => ({
      method: throttle.Method,
      resourcePath: throttle.ResourcePath,
      rateLimit: throttle.RateLimit,
      burstLimit: throttle.BurstLimit,
    }))

  beforeEach(() => {
    addCustomResourceToService.mockClear()
    serverless = new Serverless({ commands: [], options: {} })
    serverless.credentialProviders = {
      aws: { getCredentials: jest.fn() },
    }
    options = { stage: 'dev', region: 'us-east-1' }
    serverless.setProvider('aws', new AwsProvider(serverless, options))
    serverless.service.service = 'first-service'
    serverless.service.provider.compiledCloudFormationTemplate = {
      Resources: {},
      Outputs: {},
    }
    serverless.service.functions = {
      First: {},
      Second: {},
      Third: {},
    }

    awsCompileApigEvents = new AwsCompileApigEvents(serverless, options)
    awsCompileApigEvents.apiGatewayRestApiLogicalId = 'ApiGatewayRestApi'
    awsCompileApigEvents.apiGatewayMethodLogicalIds = []
    awsCompileApigEvents.validated = { events: [] }
  })

  it('ROUTE-01: packages the throttle on the REST method', async () => {
    serverless.service.functions = {
      orders: {
        handler: 'handler.orders',
        events: [
          {
            http: {
              method: 'post',
              path: 'orders',
              throttle: { rateLimit: 10.5, burstLimit: 20 },
            },
          },
        ],
      },
    }

    await awsCompileApigEvents.hooks['package:compileEvents']()

    const resources =
      serverless.service.provider.compiledCloudFormationTemplate.Resources
    const deployment = Object.values(resources).find(
      (resource) => resource.Type === 'AWS::ApiGateway::Deployment',
    )
    expect(deployment.Properties).not.toHaveProperty('StageDescription')
    expect(packagedThrottles()).toEqual([
      {
        method: 'POST',
        resourcePath: '/orders',
        rateLimit: 10.5,
        burstLimit: 20,
      },
    ])
  })

  it('BEH-01 and BEH-02: preserves REST method authorization and integration', async () => {
    const compileMethodResources = async (throttle) => {
      serverless.service.functions = {
        orders: {
          handler: 'handler.orders',
          events: [
            {
              http: {
                method: 'post',
                path: 'orders',
                authorizer: 'aws_iam',
                ...(throttle && { throttle }),
              },
            },
          ],
        },
      }
      serverless.service.provider.compiledCloudFormationTemplate = {
        Resources: {},
        Outputs: {},
      }
      const compiler = new AwsCompileApigEvents(serverless, options)
      await compiler.hooks['package:compileEvents']()
      return Object.values(
        serverless.service.provider.compiledCloudFormationTemplate.Resources,
      ).filter((resource) =>
        [
          'AWS::ApiGateway::Method',
          'AWS::ApiGateway::GatewayResponse',
        ].includes(resource.Type),
      )
    }

    const baseline = await compileMethodResources()
    expect(baseline).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          Type: 'AWS::ApiGateway::Method',
          Properties: expect.objectContaining({
            AuthorizationType: 'AWS_IAM',
            Integration: expect.any(Object),
          }),
        }),
      ]),
    )
    expect(
      await compileMethodResources({ rateLimit: 10, burstLimit: 20 }),
    ).toEqual(baseline)
  })

  it('ROUTE-03, ROUTE-06 and ROUTE-07: keeps REST method settings independent', async () => {
    serverless.service.functions = {
      orders: {
        handler: 'handler.orders',
        events: [
          {
            http: {
              method: 'get',
              path: '/',
              throttle: { rateLimit: 1, burstLimit: 2 },
            },
          },
          {
            http: {
              method: 'get',
              path: 'orders/{id}',
              throttle: { rateLimit: 3, burstLimit: 4 },
            },
          },
          {
            http: {
              method: 'post',
              path: '/orders/{id}/',
              throttle: { rateLimit: 5, burstLimit: 6 },
            },
          },
          {
            http: {
              method: 'get',
              path: 'files/{proxy+}',
              throttle: { rateLimit: 7, burstLimit: 8 },
            },
          },
          { http: 'GET /unlimited' },
        ],
      },
    }

    await awsCompileApigEvents.hooks['package:compileEvents']()

    const resources =
      serverless.service.provider.compiledCloudFormationTemplate.Resources
    const deployment = Object.values(resources).find(
      (resource) => resource.Type === 'AWS::ApiGateway::Deployment',
    )
    expect(deployment.Properties).not.toHaveProperty('StageDescription')
    expect(packagedThrottles()).toEqual([
      {
        method: 'GET',
        resourcePath: '/',
        rateLimit: 1,
        burstLimit: 2,
      },
      {
        method: 'GET',
        resourcePath: '/orders/{id}',
        rateLimit: 3,
        burstLimit: 4,
      },
      {
        method: 'POST',
        resourcePath: '/orders/{id}',
        rateLimit: 5,
        burstLimit: 6,
      },
      {
        method: 'GET',
        resourcePath: '/files/{proxy+}',
        rateLimit: 7,
        burstLimit: 8,
      },
    ])
    // Only the configured routes are throttled; nothing stage-wide.
    expect(
      Object.values(resources).some((resource) =>
        JSON.stringify(resource).includes('MethodSettings'),
      ),
    ).toBe(false)
  })

  it('ROUTE-04: normalizes REST path and method spellings to one route', async () => {
    const compile = async (path, method) => {
      serverless.service.functions = {
        orders: {
          handler: 'handler.orders',
          events: [
            {
              http: {
                method,
                path,
                throttle: { rateLimit: 10, burstLimit: 20 },
              },
            },
          ],
        },
      }
      serverless.service.provider.compiledCloudFormationTemplate = {
        Resources: {},
        Outputs: {},
      }
      await new AwsCompileApigEvents(serverless, options).hooks[
        'package:compileEvents'
      ]()
      return packagedThrottles()
    }

    const expected = [
      {
        method: 'POST',
        resourcePath: '/orders',
        rateLimit: 10,
        burstLimit: 20,
      },
    ]
    expect(await compile('orders', 'post')).toEqual(expected)
    expect(await compile('/orders/', 'POST')).toEqual(expected)
  })

  it('LIFE-10: keeps the usage plan throttle beside a private route throttle', async () => {
    const compile = async (throttle) => {
      serverless.service.provider.apiGateway = {
        apiKeys: ['orders-key'],
        usagePlan: { throttle: { rateLimit: 50, burstLimit: 100 } },
      }
      serverless.service.functions = {
        orders: {
          handler: 'handler.orders',
          events: [
            {
              http: {
                method: 'post',
                path: 'orders',
                private: true,
                ...(throttle && { throttle }),
              },
            },
          ],
        },
      }
      serverless.service.provider.compiledCloudFormationTemplate = {
        Resources: {},
        Outputs: {},
      }
      await new AwsCompileApigEvents(serverless, options).hooks[
        'package:compileEvents'
      ]()
      return Object.values(
        serverless.service.provider.compiledCloudFormationTemplate.Resources,
      ).filter((resource) =>
        [
          'AWS::ApiGateway::UsagePlan',
          'AWS::ApiGateway::ApiKey',
          'AWS::ApiGateway::UsagePlanKey',
          'AWS::ApiGateway::Method',
        ].includes(resource.Type),
      )
    }

    const baseline = await compile()
    expect(baseline).toContainEqual(
      expect.objectContaining({
        Type: 'AWS::ApiGateway::UsagePlan',
        Properties: expect.objectContaining({
          Throttle: { RateLimit: 50, BurstLimit: 100 },
        }),
      }),
    )
    expect(baseline).toContainEqual(
      expect.objectContaining({
        Type: 'AWS::ApiGateway::Method',
        Properties: expect.objectContaining({ ApiKeyRequired: true }),
      }),
    )
    expect(await compile({ rateLimit: 10, burstLimit: 20 })).toEqual(baseline)
    expect(packagedThrottles()).toEqual([
      {
        method: 'POST',
        resourcePath: '/orders',
        rateLimit: 10,
        burstLimit: 20,
      },
    ])
  })

  it('ROUTE-09: does not apply the route throttle to generated CORS preflight', async () => {
    serverless.service.functions = {
      orders: {
        handler: 'handler.orders',
        events: [
          {
            http: {
              method: 'get',
              path: 'orders',
              cors: true,
              throttle: { rateLimit: 10, burstLimit: 20 },
            },
          },
        ],
      },
    }

    await awsCompileApigEvents.hooks['package:compileEvents']()
    const resources =
      serverless.service.provider.compiledCloudFormationTemplate.Resources
    const deployment = Object.values(resources).find(
      (resource) => resource.Type === 'AWS::ApiGateway::Deployment',
    )
    expect(deployment.Properties).not.toHaveProperty('StageDescription')
    expect(packagedThrottles()).toEqual([
      {
        method: 'GET',
        resourcePath: '/orders',
        rateLimit: 10,
        burstLimit: 20,
      },
    ])
    expect(Object.values(resources)).toContainEqual(
      expect.objectContaining({
        Type: 'AWS::ApiGateway::Method',
        Properties: expect.objectContaining({ HttpMethod: 'OPTIONS' }),
      }),
    )
  })

  it('ROUTE-10: packages a throttled explicit OPTIONS method without CORS', async () => {
    serverless.service.functions = {
      orders: {
        handler: 'handler.orders',
        events: [
          {
            http: {
              method: 'options',
              path: 'orders',
              throttle: { rateLimit: 10, burstLimit: 20 },
            },
          },
        ],
      },
    }

    await awsCompileApigEvents.hooks['package:compileEvents']()
    const deployment = Object.values(
      serverless.service.provider.compiledCloudFormationTemplate.Resources,
    ).find((resource) => resource.Type === 'AWS::ApiGateway::Deployment')
    expect(deployment.Properties).not.toHaveProperty('StageDescription')
    expect(packagedThrottles()).toEqual([
      {
        method: 'OPTIONS',
        resourcePath: '/orders',
        rateLimit: 10,
        burstLimit: 20,
      },
    ])
  })

  it('ROUTE-15: leaves REST stage settings absent without throttles', async () => {
    serverless.service.functions = {
      orders: { handler: 'handler.orders', events: [{ http: 'GET /orders' }] },
    }
    await awsCompileApigEvents.hooks['package:compileEvents']()
    const resources =
      serverless.service.provider.compiledCloudFormationTemplate.Resources
    const deployment = Object.values(resources).find(
      (resource) => resource.Type === 'AWS::ApiGateway::Deployment',
    )
    expect(deployment.Properties).not.toHaveProperty('StageDescription')
  })

  it('ROUTE-14: does not require or create an API key for a throttled REST method', async () => {
    serverless.service.functions = {
      orders: {
        handler: 'handler.orders',
        events: [
          {
            http: {
              method: 'post',
              path: 'orders',
              throttle: { rateLimit: 10, burstLimit: 20 },
            },
          },
        ],
      },
    }
    await awsCompileApigEvents.hooks['package:compileEvents']()
    const resources = Object.values(
      serverless.service.provider.compiledCloudFormationTemplate.Resources,
    )
    expect(resources).toContainEqual(
      expect.objectContaining({
        Type: 'AWS::ApiGateway::Method',
        Properties: expect.objectContaining({ ApiKeyRequired: false }),
      }),
    )
    expect(
      resources.some((resource) => resource.Type === 'AWS::ApiGateway::ApiKey'),
    ).toBe(false)
    expect(
      resources.some(
        (resource) => resource.Type === 'AWS::ApiGateway::UsagePlan',
      ),
    ).toBe(false)
  })

  it.each([
    [null],
    [false],
    ['10'],
    [[]],
    [{}],
    [{ rateLimit: 10 }],
    [{ burstLimit: 20 }],
    [{ rateLimit: -1, burstLimit: 20 }],
    [{ rateLimit: 10, burstLimit: 1.5 }],
    [{ rateLimit: 10, burstLimit: 20, perIp: true }],
  ])(
    'CFG-05 through CFG-09: rejects invalid REST throttle %p',
    async (throttle) => {
      serverless.service.functions = {
        orders: {
          handler: 'handler.orders',
          events: [{ http: { method: 'post', path: 'orders', throttle } }],
        },
      }

      await expect(
        awsCompileApigEvents.hooks['package:compileEvents'](),
      ).rejects.toThrow(/http throttle.*orders.*POST \/orders/i)
    },
  )

  it('CFG-14: rejects throttling on an external REST API', async () => {
    serverless.service.provider.apiGateway = {
      restApiId: 'existing-api',
      restApiRootResourceId: 'existing-root',
    }
    serverless.service.functions = {
      orders: {
        handler: 'handler.orders',
        events: [
          {
            http: {
              method: 'post',
              path: 'orders',
              throttle: { rateLimit: 10, burstLimit: 20 },
            },
          },
        ],
      },
    }

    await expect(
      awsCompileApigEvents.hooks['package:compileEvents'](),
    ).rejects.toThrow(/external.*stage.*owner/i)
  })

  it('CFG-16: leaves external REST APIs without throttles supported', async () => {
    serverless.service.provider.apiGateway = {
      restApiId: 'existing-api',
      restApiRootResourceId: 'existing-root',
    }
    serverless.service.functions = {
      orders: {
        handler: 'handler.orders',
        events: [{ http: 'GET /orders' }],
      },
    }
    await expect(
      awsCompileApigEvents.hooks['package:compileEvents'](),
    ).resolves.toBeUndefined()
    const deployment = Object.values(
      serverless.service.provider.compiledCloudFormationTemplate.Resources,
    ).find((resource) => resource.Type === 'AWS::ApiGateway::Deployment')
    expect(deployment.Properties).not.toHaveProperty('StageDescription')
  })

  it.each(['any', '*'])(
    'CFG-19 and CATCH-03: rejects an unverified REST catch-all %s',
    async (method) => {
      serverless.service.functions = {
        orders: {
          handler: 'handler.orders',
          events: [
            {
              http: {
                method,
                path: 'orders',
                throttle: { rateLimit: 10, burstLimit: 20 },
              },
            },
          ],
        },
      }

      await expect(
        awsCompileApigEvents.hooks['package:compileEvents'](),
      ).rejects.toThrow(/http throttle.*catch.all.*unsupported/i)
    },
  )

  it('CFG-13: rejects a duplicate normalized REST route when one is throttled', async () => {
    serverless.service.functions = {
      first: {
        handler: 'handler.first',
        events: [
          {
            http: {
              method: 'post',
              path: 'orders',
              throttle: { rateLimit: 10, burstLimit: 20 },
            },
          },
        ],
      },
      second: {
        handler: 'handler.second',
        events: [{ http: { method: 'POST', path: '/orders/' } }],
      },
    }

    await expect(
      awsCompileApigEvents.hooks['package:compileEvents'](),
    ).rejects.toThrow(/first.*second.*POST \/orders/i)
  })

  it('CFG-13: rejects throttled routes whose REST resource IDs collide', async () => {
    serverless.service.functions = {
      first: {
        handler: 'handler.first',
        events: [
          {
            http: {
              method: 'get',
              path: 'foo_bar/orders',
              throttle: { rateLimit: 10, burstLimit: 20 },
            },
          },
        ],
      },
      second: {
        handler: 'handler.second',
        events: [{ http: { method: 'get', path: 'foobar/orders' } }],
      },
    }

    await expect(
      awsCompileApigEvents.hooks['package:compileEvents'](),
    ).rejects.toThrow(/first.*second.*foo_bar\/orders.*foobar\/orders/i)
  })

  it('CFG-13: rejects throttled routes whose REST ancestor resource IDs collide', async () => {
    serverless.service.functions = {
      first: {
        handler: 'handler.first',
        events: [
          {
            http: {
              method: 'get',
              path: 'foo_bar/orders',
              throttle: { rateLimit: 10, burstLimit: 20 },
            },
          },
        ],
      },
      second: {
        handler: 'handler.second',
        events: [{ http: { method: 'get', path: 'foobar/items' } }],
      },
    }

    await expect(
      awsCompileApigEvents.hooks['package:compileEvents'](),
    ).rejects.toMatchObject({
      code: 'API_GATEWAY_THROTTLED_RESOURCE_COLLISION',
    })
  })

  it('CFG-13: allows throttled routes that share a real ancestor or path', async () => {
    serverless.service.functions = {
      first: {
        handler: 'handler.first',
        events: [
          {
            http: {
              method: 'get',
              path: 'orders/{id}',
              throttle: { rateLimit: 10, burstLimit: 20 },
            },
          },
          {
            http: {
              method: 'delete',
              path: 'orders/{id}',
              throttle: { rateLimit: 5, burstLimit: 10 },
            },
          },
        ],
      },
      second: {
        handler: 'handler.second',
        events: [{ http: { method: 'get', path: 'orders' } }],
      },
    }

    await expect(
      awsCompileApigEvents.hooks['package:compileEvents'](),
    ).resolves.not.toThrow()
  })

  it('CFG-13: allows a throttled root route next to a path whose ID matches the root', async () => {
    serverless.service.functions = {
      first: {
        handler: 'handler.first',
        events: [
          {
            http: {
              method: 'get',
              path: '/',
              throttle: { rateLimit: 10, burstLimit: 20 },
            },
          },
        ],
      },
      second: {
        handler: 'handler.second',
        events: [
          { http: { method: 'post', path: '_' } },
          { http: { method: 'get', path: '_/items' } },
        ],
      },
    }

    await expect(
      awsCompileApigEvents.hooks['package:compileEvents'](),
    ).resolves.not.toThrow()
  })

  it('CFG-13: rejects a throttled root route whose method ID collides with another path', async () => {
    serverless.service.functions = {
      first: {
        handler: 'handler.first',
        events: [
          {
            http: {
              method: 'get',
              path: '/',
              throttle: { rateLimit: 10, burstLimit: 20 },
            },
          },
        ],
      },
      second: {
        handler: 'handler.second',
        events: [{ http: { method: 'get', path: '_' } }],
      },
    }

    await expect(
      awsCompileApigEvents.hooks['package:compileEvents'](),
    ).rejects.toMatchObject({
      code: 'API_GATEWAY_THROTTLED_METHOD_COLLISION',
    })
  })

  it('CFG-18: rejects a throttled OPTIONS method that conflicts with CORS', async () => {
    serverless.service.functions = {
      orders: {
        handler: 'handler.orders',
        events: [
          { http: { method: 'get', path: 'orders', cors: true } },
          {
            http: {
              method: 'options',
              path: 'orders',
              throttle: { rateLimit: 10, burstLimit: 20 },
            },
          },
        ],
      },
    }

    await expect(
      awsCompileApigEvents.hooks['package:compileEvents'](),
    ).rejects.toThrow(/OPTIONS \/orders.*CORS/i)
  })

  it('CFG-20: rejects throttled routes too many to record in a stage variable before deployment', async () => {
    serverless.service.functions = {
      orders: {
        handler: 'handler.orders',
        events: Array.from({ length: 30 }, (_, index) => ({
          http: {
            method: 'get',
            path: `orders-${index}`,
            throttle: { rateLimit: 10, burstLimit: 20 },
          },
        })),
      },
    }

    await expect(
      awsCompileApigEvents.hooks['package:compileEvents'](),
    ).rejects.toMatchObject({
      code: 'API_GATEWAY_THROTTLE_OWNERSHIP_TOO_LARGE',
    })
  })

  it('ROUTE-01, LIFE-16 and LIFE-26: applies REST throttles with a custom resource in the stack update', async () => {
    // The real helper adds the shared custom resources role.
    addCustomResourceToService.mockImplementationOnce(async (provider) => {
      provider.serverless.service.provider.compiledCloudFormationTemplate.Resources.IamRoleCustomResourcesLambdaExecution =
        { Type: 'AWS::IAM::Role' }
    })
    serverless.service.functions = {
      orders: {
        handler: 'handler.orders',
        events: [
          {
            http: {
              method: 'post',
              path: 'orders',
              throttle: { rateLimit: 10.5, burstLimit: 20 },
            },
          },
        ],
      },
    }

    await awsCompileApigEvents.hooks['package:compileEvents']()

    const { Resources } =
      serverless.service.provider.compiledCloudFormationTemplate
    const deploymentId = Object.keys(Resources).find(
      (id) => Resources[id].Type === 'AWS::ApiGateway::Deployment',
    )
    expect(Resources[THROTTLES_RESOURCE]).toEqual({
      Type: 'Custom::ApiGatewayRouteThrottles',
      Version: '1.0',
      DependsOn: [deploymentId, 'CustomApiGatewayRouteThrottlesPolicy'],
      Properties: {
        ServiceToken: {
          'Fn::GetAtt': [
            'CustomDashresourceDashapigwDashrouteDashthrottlesLambdaFunction',
            'Arn',
          ],
        },
        RestApiId: { Ref: 'ApiGatewayRestApi' },
        StageName: 'dev',
        Throttles: [
          {
            Method: 'POST',
            ResourcePath: '/orders',
            RateLimit: 10.5,
            BurstLimit: 20,
          },
        ],
      },
    })
    expect(addCustomResourceToService).toHaveBeenCalledWith(
      expect.anything(),
      'apiGatewayRouteThrottles',
      [],
    )
    // Its own policy, so dropping the resource deletes it before the policy.
    expect(Resources.CustomApiGatewayRouteThrottlesPolicy).toMatchObject({
      Type: 'AWS::IAM::Policy',
      Properties: {
        Roles: [{ Ref: 'IamRoleCustomResourcesLambdaExecution' }],
        PolicyDocument: {
          Statement: [
            {
              Effect: 'Allow',
              Action: ['apigateway:GET', 'apigateway:PATCH'],
              Resource: {
                'Fn::Sub':
                  'arn:${AWS::Partition}:apigateway:${AWS::Region}::/restapis/*/stages/*',
              },
            },
          ],
        },
      },
    })
  })

  it('ROUTE-01: adds no policy when the custom resources use the deployment role', async () => {
    serverless.service.functions = {
      orders: {
        handler: 'handler.orders',
        events: [
          {
            http: {
              method: 'post',
              path: 'orders',
              throttle: { rateLimit: 1, burstLimit: 2 },
            },
          },
        ],
      },
    }

    await awsCompileApigEvents.hooks['package:compileEvents']()

    expect(
      serverless.service.provider.compiledCloudFormationTemplate.Resources,
    ).not.toHaveProperty('CustomApiGatewayRouteThrottlesPolicy')
  })

  it('LIFE-08: passes the configured stage-wide settings to the custom resource', async () => {
    serverless.service.provider.apiGateway = { metrics: true }
    serverless.service.provider.logs = {
      restApi: { level: 'ERROR', fullExecutionData: false },
    }
    serverless.service.functions = {
      orders: {
        handler: 'handler.orders',
        events: [
          {
            http: {
              method: 'post',
              path: 'orders',
              throttle: { rateLimit: 1, burstLimit: 2 },
            },
          },
        ],
      },
    }

    await awsCompileApigEvents.hooks['package:compileEvents']()

    const resource =
      serverless.service.provider.compiledCloudFormationTemplate.Resources[
        THROTTLES_RESOURCE
      ]
    expect(resource.Properties.StageSettings).toEqual({
      MetricsEnabled: true,
      LoggingLevel: 'ERROR',
      DataTraceEnabled: false,
    })
    // Route logging waits for the account's CloudWatch role.
    expect(resource.DependsOn).toContain(
      'CustomApiGatewayAccountCloudWatchRole',
    )
  })

  it('LIFE-13 and ROUTE-15: adds no custom resource without REST throttles', async () => {
    serverless.service.functions = {
      orders: { handler: 'handler.orders', events: [{ http: 'GET /orders' }] },
    }

    await awsCompileApigEvents.hooks['package:compileEvents']()

    expect(
      serverless.service.provider.compiledCloudFormationTemplate.Resources,
    ).not.toHaveProperty(THROTTLES_RESOURCE)
    expect(addCustomResourceToService).not.toHaveBeenCalled()
  })

  describe('LIFE-25: removing the last REST throttle', () => {
    const retain = () =>
      awsCompileApigEvents.hooks['before:aws:deploy:deploy:checkForChanges']()
    const deployedTemplate = (throttles) => ({
      TemplateBody: JSON.stringify({
        Resources: {
          [THROTTLES_RESOURCE]: {
            Type: 'Custom::ApiGatewayRouteThrottles',
            Properties: { Throttles: throttles },
          },
        },
      }),
    })
    let request

    beforeEach(async () => {
      serverless.service.functions = {
        orders: {
          handler: 'handler.orders',
          events: [{ http: 'POST /orders' }],
        },
      }
      await awsCompileApigEvents.hooks['package:compileEvents']()
      request = jest.spyOn(awsCompileApigEvents.provider, 'request')
    })

    it('keeps the resource with no throttles while the deployed one has some', async () => {
      request.mockResolvedValue(
        deployedTemplate([
          {
            Method: 'POST',
            ResourcePath: '/orders',
            RateLimit: '1',
            BurstLimit: '2',
          },
        ]),
      )

      await retain()

      expect(request).toHaveBeenCalledWith('CloudFormation', 'getTemplate', {
        StackName: 'first-service-dev',
        TemplateStage: 'Original',
      })
      expect(packagedThrottles()).toEqual([])
      expect(
        serverless.service.provider.compiledCloudFormationTemplate.Resources,
      ).toHaveProperty(THROTTLES_RESOURCE)
    })

    it('drops the resource once the deployed one has no throttles', async () => {
      request.mockResolvedValue(deployedTemplate([]))

      await retain()

      expect(
        serverless.service.provider.compiledCloudFormationTemplate.Resources,
      ).not.toHaveProperty(THROTTLES_RESOURCE)
    })

    it('adds nothing for a stack that does not exist yet', async () => {
      request.mockRejectedValue(
        new Error('Stack with id first-service-dev does not exist'),
      )

      await retain()

      expect(
        serverless.service.provider.compiledCloudFormationTemplate.Resources,
      ).not.toHaveProperty(THROTTLES_RESOURCE)
    })

    it('warns and adds nothing when the deployed template cannot be read', async () => {
      request.mockRejectedValue(new Error('AccessDenied'))

      await expect(retain()).resolves.toBeUndefined()
      expect(log.warning).toHaveBeenCalledWith(
        expect.stringContaining('AccessDenied'),
      )

      expect(
        serverless.service.provider.compiledCloudFormationTemplate.Resources,
      ).not.toHaveProperty(THROTTLES_RESOURCE)
    })

    it('makes no request while REST throttles are configured', async () => {
      serverless.service.provider.compiledCloudFormationTemplate.Resources[
        THROTTLES_RESOURCE
      ] = { Type: 'Custom::ApiGatewayRouteThrottles', Properties: {} }

      await retain()

      expect(request).not.toHaveBeenCalled()
    })
  })

  describe('#constructor()', () => {
    it('should have hooks', () => {
      expect(awsCompileApigEvents.hooks).toBeDefined()
    })

    it('should set the provider variable to be an instanceof AwsProvider', () => {
      expect(awsCompileApigEvents.provider).toBeInstanceOf(AwsProvider)
    })

    it('should setup an empty array to gather the method logical ids', () => {
      expect(awsCompileApigEvents.apiGatewayMethodLogicalIds).toEqual([])
    })
  })

  describe('#validate()', () => {
    it('should ignore non-http events', () => {
      awsCompileApigEvents.serverless.service.functions = {
        first: {
          events: [{ ignored: {} }],
        },
      }
      const validated = awsCompileApigEvents.validate()
      expect(validated.events).toHaveLength(0)
    })

    it('should reject an invalid http event', () => {
      awsCompileApigEvents.serverless.service.functions = {
        first: {
          events: [{ http: true }],
        },
      }
      expect(() => awsCompileApigEvents.validate()).toThrow()
    })

    it('should filter non-http events', () => {
      awsCompileApigEvents.serverless.service.functions = {
        first: {
          events: [{ http: { method: 'GET', path: 'foo/bar' } }, {}],
        },
        second: {
          events: [{ other: {} }],
        },
      }

      const validated = awsCompileApigEvents.validate()
      expect(validated.events).toHaveLength(1)
    })

    it('should discard a starting slash from paths', () => {
      awsCompileApigEvents.serverless.service.functions = {
        first: {
          events: [
            { http: { method: 'POST', path: '/foo/bar' } },
            { http: 'GET /foo/bar' },
          ],
        },
      }
      const validated = awsCompileApigEvents.validate()
      expect(validated.events).toHaveLength(2)
      expect(validated.events[0].http.path).toBe('foo/bar')
      expect(validated.events[1].http.path).toBe('foo/bar')
    })

    it('should accept the simplified string syntax', () => {
      awsCompileApigEvents.serverless.service.functions = {
        first: {
          events: [{ http: 'GET foo/bar' }],
        },
      }
      const validated = awsCompileApigEvents.validate()
      expect(validated.events).toHaveLength(1)
      expect(validated.events[0].http.method).toBe('get')
      expect(validated.events[0].http.path).toBe('foo/bar')
    })

    it('should process cors defaults', () => {
      awsCompileApigEvents.serverless.service.functions = {
        first: {
          events: [
            {
              http: {
                method: 'POST',
                path: 'foo/bar',
                cors: true,
              },
            },
          ],
        },
      }
      const validated = awsCompileApigEvents.validate()
      expect(validated.events[0].http.cors).toBeDefined()
      // CORS is set to true, and the corsPreflight is populated
      expect(validated.corsPreflight).toBeDefined()
    })

    it('should process cors configuration', () => {
      awsCompileApigEvents.serverless.service.functions = {
        first: {
          events: [
            {
              http: {
                method: 'POST',
                path: 'foo/bar',
                cors: {
                  origins: ['example.com'],
                  headers: ['X-Custom-Header'],
                },
              },
            },
          ],
        },
      }
      const validated = awsCompileApigEvents.validate()
      expect(validated.events[0].http.cors.origins).toEqual(['example.com'])
      expect(validated.events[0].http.cors.headers).toContain('X-Custom-Header')
    })
  })

  describe('#registerExternalHttpEvents()', () => {
    it('merges externally registered events into validate() output', () => {
      awsCompileApigEvents.registerExternalHttpEvents([
        {
          functionName: 'crm',
          http: {
            path: 'crm/mcp',
            method: 'any',
            integration: 'AWS_PROXY',
            timeoutInMillis: 120000,
            response: { transferMode: 'STREAM' },
          },
        },
      ])
      serverless.service.functions = { crm: {} }
      const validated = awsCompileApigEvents.validate()
      expect(validated.events).toEqual([
        expect.objectContaining({
          functionName: 'crm',
          http: expect.objectContaining({ path: 'crm/mcp', method: 'any' }),
        }),
      ])
    })

    it('rejects externally registered events naming a non-existent function', () => {
      awsCompileApigEvents.registerExternalHttpEvents([
        {
          functionName: 'ghost',
          http: {
            path: 'g/mcp',
            method: 'any',
            integration: 'AWS_PROXY',
          },
        },
      ])
      serverless.service.functions = {}
      expect(() => awsCompileApigEvents.validate()).toThrow(
        expect.objectContaining({
          code: 'API_GATEWAY_EXTERNAL_EVENT_UNKNOWN_FUNCTION',
        }),
      )
    })

    it('appends external events after function-derived events', () => {
      awsCompileApigEvents.registerExternalHttpEvents([
        {
          functionName: 'crm',
          http: {
            path: 'crm/mcp',
            method: 'any',
            integration: 'AWS_PROXY',
          },
        },
      ])
      serverless.service.functions = {
        first: {
          events: [{ http: { method: 'POST', path: 'foo/bar', cors: true } }],
        },
        crm: {},
      }

      const validated = awsCompileApigEvents.validate()

      expect(validated.events).toHaveLength(2)
      expect(validated.events[0].http.path).toBe('foo/bar')
      expect(validated.events[1].functionName).toBe('crm')
      expect(Object.keys(validated.corsPreflight)).toEqual(['foo/bar'])
    })

    it('normalizes an external event authorizer into a compilable authorizer', () => {
      awsCompileApigEvents.registerExternalHttpEvents([
        {
          functionName: 'crm',
          http: {
            path: 'crm/mcp',
            method: 'any',
            integration: 'AWS_PROXY',
            authorizer: { name: 'myAuth' },
          },
        },
      ])
      serverless.service.functions = { crm: {}, myAuth: {} }

      awsCompileApigEvents.validated = awsCompileApigEvents.validate()
      awsCompileApigEvents.compileResources()
      awsCompileApigEvents.compileMethods()
      awsCompileApigEvents.compileAuthorizers()
      awsCompileApigEvents.compilePermissions()

      const resources =
        awsCompileApigEvents.serverless.service.provider
          .compiledCloudFormationTemplate.Resources

      expect(resources.MyAuthApiGatewayAuthorizer).toBeDefined()
      expect(resources.MyAuthApiGatewayAuthorizer.Type).toBe(
        'AWS::ApiGateway::Authorizer',
      )
      expect(
        resources.ApiGatewayMethodCrmMcpAny.Properties.AuthorizerId,
      ).toEqual({ Ref: 'MyAuthApiGatewayAuthorizer' })
      expect(resources.MyAuthLambdaPermissionApiGateway).toBeDefined()
      expect(resources.MyAuthLambdaPermissionApiGateway.Type).toBe(
        'AWS::Lambda::Permission',
      )
    })

    it('rejects an external event colliding with a function-declared route', () => {
      awsCompileApigEvents.registerExternalHttpEvents([
        {
          functionName: 'crm',
          http: {
            path: 'crm/mcp',
            method: 'any',
            integration: 'AWS_PROXY',
          },
        },
      ])
      serverless.service.functions = {
        first: {
          events: [{ http: { method: 'ANY', path: '/crm/mcp' } }],
        },
        crm: {},
      }

      expect(() => awsCompileApigEvents.validate()).toThrow(
        expect.objectContaining({
          code: 'API_GATEWAY_EXTERNAL_EVENT_ROUTE_COLLISION',
        }),
      )
    })

    it('rejects two external events sharing the same path and method', () => {
      awsCompileApigEvents.registerExternalHttpEvents([
        {
          functionName: 'crm',
          http: { path: 'crm/mcp', method: 'any', integration: 'AWS_PROXY' },
        },
        {
          functionName: 'other',
          http: { path: 'crm/mcp', method: 'any', integration: 'AWS_PROXY' },
        },
      ])
      serverless.service.functions = { crm: {}, other: {} }

      expect(() => awsCompileApigEvents.validate()).toThrow(
        expect.objectContaining({
          code: 'API_GATEWAY_EXTERNAL_EVENT_ROUTE_COLLISION',
        }),
      )
    })

    it('rejects an external event whose resource already carries a function-declared route with another method', () => {
      awsCompileApigEvents.registerExternalHttpEvents([
        {
          functionName: 'crm',
          http: { path: 'crm/mcp', method: 'any', integration: 'AWS_PROXY' },
        },
      ])
      serverless.service.functions = {
        first: {
          events: [{ http: { method: 'GET', path: 'crm/mcp' } }],
        },
        crm: {},
      }

      expect(() => awsCompileApigEvents.validate()).toThrow(
        expect.objectContaining({
          code: 'API_GATEWAY_EXTERNAL_EVENT_ROUTE_COLLISION',
        }),
      )
    })

    it('rejects a function-declared POST that would shadow the contributed any method', () => {
      awsCompileApigEvents.registerExternalHttpEvents([
        {
          functionName: 'crm',
          http: { path: 'crm/mcp', method: 'any', integration: 'AWS_PROXY' },
        },
      ])
      serverless.service.functions = {
        first: {
          events: [{ http: { method: 'POST', path: '/crm/mcp' } }],
        },
        crm: {},
      }

      expect(() => awsCompileApigEvents.validate()).toThrow(
        expect.objectContaining({
          code: 'API_GATEWAY_EXTERNAL_EVENT_ROUTE_COLLISION',
          message: expect.stringContaining('POST /crm/mcp'),
        }),
      )
    })

    it('rejects two external events whose paths normalize to the same resource', () => {
      awsCompileApigEvents.registerExternalHttpEvents([
        {
          functionName: 'foo_bar',
          http: {
            path: 'foo_bar/mcp',
            method: 'any',
            integration: 'AWS_PROXY',
          },
        },
        {
          functionName: 'foobar',
          http: { path: 'foobar/mcp', method: 'any', integration: 'AWS_PROXY' },
        },
      ])
      serverless.service.functions = { foo_bar: {}, foobar: {} }

      expect(() => awsCompileApigEvents.validate()).toThrow(
        expect.objectContaining({
          code: 'API_GATEWAY_EXTERNAL_EVENT_ROUTE_COLLISION',
          message: expect.stringContaining('foo_bar'),
        }),
      )
    })

    it('allows a function-declared route on a child resource of the contributed path', () => {
      awsCompileApigEvents.registerExternalHttpEvents([
        {
          functionName: 'crm',
          http: { path: 'crm/mcp', method: 'any', integration: 'AWS_PROXY' },
        },
      ])
      serverless.service.functions = {
        first: {
          events: [{ http: { method: 'GET', path: 'crm/mcp/extra' } }],
        },
        crm: {},
      }

      expect(() => awsCompileApigEvents.validate()).not.toThrow()
    })

    // API Gateway's stage-name rule applies to the deployment stage, which
    // contributed routes are served on just like declared ones - and a service
    // whose only routes are contributed (an mcp-only service) never walks a
    // function http event, where the rule used to be checked.
    describe('stage name', () => {
      const registerCrmRoute = () => {
        awsCompileApigEvents.registerExternalHttpEvents([
          {
            functionName: 'crm',
            http: { path: 'crm/mcp', method: 'any', integration: 'AWS_PROXY' },
          },
        ])
        serverless.service.functions = { crm: {} }
      }

      it('rejects an invalid stage name for a contributed route', () => {
        awsCompileApigEvents.provider.options.stage = 'feature/mcp'
        registerCrmRoute()
        expect(() => awsCompileApigEvents.validate()).toThrow(
          expect.objectContaining({ code: 'API_GATEWAY_INVALID_STAGE_NAME' }),
        )
      })

      it('accepts a valid stage name for a contributed route', () => {
        awsCompileApigEvents.provider.options.stage = 'pre-prod_1'
        registerCrmRoute()
        expect(() => awsCompileApigEvents.validate()).not.toThrow()
      })

      it('still rejects an invalid stage name for a declared http event', () => {
        awsCompileApigEvents.provider.options.stage = 'feature/mcp'
        serverless.service.functions = {
          first: { events: [{ http: { method: 'GET', path: 'foo/bar' } }] },
        }
        expect(() => awsCompileApigEvents.validate()).toThrow(
          expect.objectContaining({ code: 'API_GATEWAY_INVALID_STAGE_NAME' }),
        )
      })
    })
  })

  describe('#compileRestApi()', () => {
    beforeEach(() => {
      awsCompileApigEvents.serverless.service.functions = {
        first: {
          events: [{ http: { path: 'foo/bar', method: 'POST' } }],
        },
      }
    })

    it('should create a REST API resource', () => {
      awsCompileApigEvents.compileRestApi()
      const resources =
        awsCompileApigEvents.serverless.service.provider
          .compiledCloudFormationTemplate.Resources

      expect(resources.ApiGatewayRestApi.Type).toBe('AWS::ApiGateway::RestApi')
      expect(resources.ApiGatewayRestApi.Properties.Name).toBe(
        'dev-first-service',
      )
    })

    it('should create a REST API resource with resource policy', () => {
      awsCompileApigEvents.serverless.service.provider.apiGateway = {
        resourcePolicy: [
          {
            Effect: 'Allow',
            Principal: '*',
            Action: 'execute-api:Invoke',
            Resource: ['execute-api:/*/*/*'],
          },
        ],
      }
      awsCompileApigEvents.compileRestApi()
      const resources =
        awsCompileApigEvents.serverless.service.provider
          .compiledCloudFormationTemplate.Resources

      expect(resources.ApiGatewayRestApi.Properties.Policy).toBeDefined()
    })

    it('should not create a REST API resource when restApiId is provided', () => {
      awsCompileApigEvents.serverless.service.provider.apiGateway = {
        restApiId: 'xxx123',
      }
      awsCompileApigEvents.compileRestApi()
      const resources =
        awsCompileApigEvents.serverless.service.provider
          .compiledCloudFormationTemplate.Resources

      expect(resources.ApiGatewayRestApi).toBeUndefined()
    })
  })

  describe('#compileResources()', () => {
    it('should construct the correct resourcePaths array', () => {
      awsCompileApigEvents.validated.events = [
        { http: { path: '', method: 'GET' } },
        { http: { path: 'foo/bar', method: 'POST' } },
        { http: { path: 'bar/foo', method: 'GET' } },
      ]
      const paths = awsCompileApigEvents.getResourcePaths()
      expect(Object.keys(paths)).toContain('foo')
      expect(Object.keys(paths)).toContain('foo/bar')
      expect(Object.keys(paths)).toContain('bar')
      expect(Object.keys(paths)).toContain('bar/foo')
    })

    it('should create resource resources for each path', () => {
      awsCompileApigEvents.validated.events = [
        { http: { path: 'foo/bar', method: 'GET' } },
      ]
      awsCompileApigEvents.compileResources()
      const resources =
        awsCompileApigEvents.serverless.service.provider
          .compiledCloudFormationTemplate.Resources

      expect(resources.ApiGatewayResourceFoo).toBeDefined()
      expect(resources.ApiGatewayResourceFoo.Type).toBe(
        'AWS::ApiGateway::Resource',
      )
      expect(resources.ApiGatewayResourceFooBar).toBeDefined()
    })
  })

  describe('#compileMethods()', () => {
    beforeEach(() => {
      awsCompileApigEvents.apiGatewayResources = {
        'users/create': {
          name: 'UsersCreate',
          resourceLogicalId: 'ApiGatewayResourceUsersCreate',
        },
      }
    })

    it('should create method resources', () => {
      awsCompileApigEvents.validated.events = [
        {
          functionName: 'First',
          http: {
            path: 'users/create',
            method: 'post',
          },
        },
      ]

      awsCompileApigEvents.compileMethods()
      const resources =
        awsCompileApigEvents.serverless.service.provider
          .compiledCloudFormationTemplate.Resources

      expect(resources.ApiGatewayMethodUsersCreatePost).toBeDefined()
      expect(resources.ApiGatewayMethodUsersCreatePost.Type).toBe(
        'AWS::ApiGateway::Method',
      )
      expect(
        resources.ApiGatewayMethodUsersCreatePost.Properties.HttpMethod,
      ).toBe('POST')
    })

    it('should have request parameters when they are set', () => {
      awsCompileApigEvents.validated.events = [
        {
          functionName: 'First',
          http: {
            path: 'users/create',
            method: 'post',
            integration: 'AWS',
            request: {
              parameters: {
                'method.request.querystring.foo': true,
                'method.request.header.bar': false,
              },
            },
            response: {
              statusCodes: { 200: { pattern: '' } },
            },
          },
        },
      ]
      awsCompileApigEvents.compileMethods()
      const resources =
        awsCompileApigEvents.serverless.service.provider
          .compiledCloudFormationTemplate.Resources

      expect(
        resources.ApiGatewayMethodUsersCreatePost.Properties.RequestParameters[
          'method.request.querystring.foo'
        ],
      ).toBe(true)
      expect(
        resources.ApiGatewayMethodUsersCreatePost.Properties.RequestParameters[
          'method.request.header.bar'
        ],
      ).toBe(false)
    })
  })

  describe('#compileAuthorizers()', () => {
    it('should create an authorizer with minimal configuration', () => {
      awsCompileApigEvents.validated.events = [
        {
          http: {
            path: 'users/create',
            method: 'POST',
            authorizer: {
              name: 'authorizer',
              arn: { 'Fn::GetAtt': ['SomeLambdaFunction', 'Arn'] },
              resultTtlInSeconds: 300,
              identitySource: 'method.request.header.Authorization',
            },
          },
        },
      ]

      awsCompileApigEvents.compileAuthorizers()
      const resources =
        awsCompileApigEvents.serverless.service.provider
          .compiledCloudFormationTemplate.Resources

      expect(resources.AuthorizerApiGatewayAuthorizer).toBeDefined()
      expect(resources.AuthorizerApiGatewayAuthorizer.Type).toBe(
        'AWS::ApiGateway::Authorizer',
      )
      expect(
        resources.AuthorizerApiGatewayAuthorizer.Properties
          .AuthorizerResultTtlInSeconds,
      ).toBe(300)
      expect(resources.AuthorizerApiGatewayAuthorizer.Properties.Name).toBe(
        'authorizer',
      )
      expect(resources.AuthorizerApiGatewayAuthorizer.Properties.Type).toBe(
        'TOKEN',
      )
    })

    it('should create a REQUEST authorizer when identitySource includes querystring', () => {
      awsCompileApigEvents.validated.events = [
        {
          http: {
            path: 'users/create',
            method: 'POST',
            authorizer: {
              name: 'authorizer',
              arn: 'arn:aws:lambda:us-east-1:12345:function:authorizer',
              resultTtlInSeconds: 0,
              identitySource: 'method.request.querystring.token',
              type: 'request',
            },
          },
        },
      ]

      awsCompileApigEvents.compileAuthorizers()
      const resources =
        awsCompileApigEvents.serverless.service.provider
          .compiledCloudFormationTemplate.Resources

      expect(resources.AuthorizerApiGatewayAuthorizer.Properties.Type).toBe(
        'REQUEST',
      )
    })

    it('should not create an authorizer when none is specified', () => {
      awsCompileApigEvents.validated.events = [
        {
          http: {
            path: 'users/create',
            method: 'POST',
          },
        },
      ]

      awsCompileApigEvents.compileAuthorizers()
      const resources =
        awsCompileApigEvents.serverless.service.provider
          .compiledCloudFormationTemplate.Resources

      expect(Object.keys(resources)).toHaveLength(0)
    })
  })

  describe('#compilePermissions()', () => {
    it('should create limited permission resource scope to REST API', () => {
      awsCompileApigEvents.validated.events = [
        {
          functionName: 'First',
          http: { path: 'foo/bar', method: 'post' },
        },
      ]
      awsCompileApigEvents.permissionMapping = [
        {
          lambdaLogicalId: 'FirstLambdaFunction',
          resourceName: 'FooBar',
          event: {
            http: { path: 'foo/bar', method: 'post' },
            functionName: 'First',
          },
        },
      ]

      awsCompileApigEvents.compilePermissions()
      const resources =
        awsCompileApigEvents.serverless.service.provider
          .compiledCloudFormationTemplate.Resources

      expect(resources.FirstLambdaPermissionApiGateway).toBeDefined()
      expect(resources.FirstLambdaPermissionApiGateway.Type).toBe(
        'AWS::Lambda::Permission',
      )
      expect(
        resources.FirstLambdaPermissionApiGateway.Properties.FunctionName[
          'Fn::GetAtt'
        ][0],
      ).toBe('FirstLambdaFunction')
    })
  })

  describe('#compileDeployment()', () => {
    beforeEach(() => {
      awsCompileApigEvents.apiGatewayMethodLogicalIds = [
        'method-dependency1',
        'method-dependency2',
      ]
    })

    it('should create a deployment resource', () => {
      awsCompileApigEvents.compileDeployment()
      const resources =
        awsCompileApigEvents.serverless.service.provider
          .compiledCloudFormationTemplate.Resources

      const deploymentKey = Object.keys(resources)[0]
      expect(resources[deploymentKey].Type).toBe('AWS::ApiGateway::Deployment')
      expect(resources[deploymentKey].DependsOn).toEqual([
        'method-dependency1',
        'method-dependency2',
      ])
      expect(resources[deploymentKey].Properties.StageName).toBe('dev')
    })

    it('should create a deployment resource with description', () => {
      awsCompileApigEvents.serverless.service.provider.apiGateway = {
        description: 'Some Description',
      }
      awsCompileApigEvents.compileDeployment()
      const resources =
        awsCompileApigEvents.serverless.service.provider
          .compiledCloudFormationTemplate.Resources

      const deploymentKey = Object.keys(resources)[0]
      expect(resources[deploymentKey].Properties.Description).toBe(
        'Some Description',
      )
    })
  })

  describe('#compileUsagePlan()', () => {
    beforeEach(() => {
      awsCompileApigEvents.apiGatewayDeploymentLogicalId =
        'ApiGatewayDeploymentTest'
    })

    it('should compile default usage plan resource', () => {
      serverless.service.provider.apiGateway = { apiKeys: ['1234567890'] }
      awsCompileApigEvents.compileUsagePlan()

      const resources =
        awsCompileApigEvents.serverless.service.provider
          .compiledCloudFormationTemplate.Resources
      const usagePlanKey =
        awsCompileApigEvents.provider.naming.getUsagePlanLogicalId()

      expect(resources[usagePlanKey]).toBeDefined()
      expect(resources[usagePlanKey].Type).toBe('AWS::ApiGateway::UsagePlan')
      expect(resources[usagePlanKey].DependsOn).toBe('ApiGatewayDeploymentTest')
    })

    it('should support custom usage plan resource', () => {
      serverless.service.provider.apiGateway = {
        usagePlan: {
          quota: { limit: 500, offset: 10, period: 'MONTH' },
          throttle: { burstLimit: 200, rateLimit: 100 },
        },
      }
      awsCompileApigEvents.compileUsagePlan()

      const resources =
        awsCompileApigEvents.serverless.service.provider
          .compiledCloudFormationTemplate.Resources
      const usagePlanKey =
        awsCompileApigEvents.provider.naming.getUsagePlanLogicalId()

      expect(resources[usagePlanKey].Properties.Quota.Limit).toBe(500)
      expect(resources[usagePlanKey].Properties.Throttle.BurstLimit).toBe(200)
    })
  })

  // Note: Request validator tests require method resources to be compiled first
  // (they expect httpApiResourceTemplate to exist). These require more complex setup
  // or integration testing.

  describe('no events', () => {
    it('should not create any resources when no http events', () => {
      awsCompileApigEvents.serverless.service.functions = {
        first: { events: [] },
      }

      const validated = awsCompileApigEvents.validate()
      expect(validated.events).toHaveLength(0)
    })

    it('should not throw when other events are present', () => {
      awsCompileApigEvents.serverless.service.functions = {
        first: {
          events: [{ websocket: '$connect' }],
        },
      }

      expect(() => awsCompileApigEvents.validate()).not.toThrow()
    })
  })
})
