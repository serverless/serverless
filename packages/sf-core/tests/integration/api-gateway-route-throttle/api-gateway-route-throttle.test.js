import path from 'path'
import os from 'os'
import { randomBytes } from 'crypto'
import url from 'url'
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'fs/promises'
import yaml from 'js-yaml'
import {
  APIGatewayClient,
  CreateDeploymentCommand,
  CreateRestApiCommand,
  DeleteRestApiCommand,
  GetResourcesCommand,
  GetRestApiCommand,
  GetStageCommand,
  GetUsagePlansCommand,
  PutIntegrationCommand,
  PutMethodCommand,
  UpdateStageCommand,
} from '@aws-sdk/client-api-gateway'
import {
  ApiGatewayV2Client,
  GetStageCommand as GetHttpStageCommand,
  UpdateStageCommand as UpdateHttpStageCommand,
} from '@aws-sdk/client-apigatewayv2'
import {
  CloudFormationClient,
  DescribeStacksCommand,
  GetTemplateCommand,
} from '@aws-sdk/client-cloudformation'
import { jest } from '@jest/globals'
import { setGlobalRendererSettings } from '@serverless/util'
import { getTestStageName, runSfCore } from '../../utils/runSfCore.js'
import { TEST_REGION } from '../../utils/testRegion.js'
import { fetchWithRetry } from '../../utils/testUtils.js'

const THROTTLES_RESOURCE = 'CustomApiGatewayRouteThrottles'

const sourceFixtureDir = path.join(
  url.fileURLToPath(new URL('.', import.meta.url)),
  'fixture',
)

describe('API Gateway route throttling', () => {
  jest.setTimeout(1_200_000)
  const stage = getTestStageName()
  const restStageName = 'route-stage'
  const stackName = `sfc-route-throttle-${stage}`
  const restClient = new APIGatewayClient({ region: TEST_REGION })
  const httpClient = new ApiGatewayV2Client({ region: TEST_REGION })
  const cfnClient = new CloudFormationClient({ region: TEST_REGION })
  const previousEnv = process.env
  let fixtureDir
  let config
  let outputs
  let baseline

  const run = (command, options = {}, { expectError = false } = {}) =>
    runSfCore({
      coreParams: {
        options: {
          stage,
          c: path.join(fixtureDir, 'serverless.yml'),
          ...options,
        },
        command,
        customConfigFilePath: path.join(fixtureDir, 'serverless.yml'),
      },
      jest,
      expectError,
    })

  beforeAll(async () => {
    setGlobalRendererSettings({ isInteractive: false, logLevel: 'error' })
    process.env = {
      ...previousEnv,
      SERVERLESS_PLATFORM_STAGE: 'dev',
      SERVERLESS_LICENSE_KEY: process.env.SERVERLESS_LICENSE_KEY_DEV,
      SERVERLESS_ACCESS_KEY: undefined,
    }
    fixtureDir = await mkdtemp(path.join(os.tmpdir(), 'sls-route-throttle-'))
    await copyFile(
      path.join(sourceFixtureDir, 'handler.mjs'),
      path.join(fixtureDir, 'handler.mjs'),
    )
    config = yaml.load(
      await readFile(path.join(sourceFixtureDir, 'serverless.yml'), 'utf8'),
    )
  })

  const deploy = async (command = ['deploy'], options = {}) => {
    await writeFile(path.join(fixtureDir, 'serverless.yml'), yaml.dump(config))
    await run(command, options)
    const { Stacks } = await cfnClient.send(
      new DescribeStacksCommand({ StackName: stackName }),
    )
    outputs = Object.fromEntries(
      Stacks[0].Outputs.map(({ OutputKey, OutputValue }) => [
        OutputKey,
        OutputValue,
      ]),
    )
  }

  const stages = async () => {
    const rest = await restClient.send(
      new GetStageCommand({
        restApiId: outputs.RestApiId,
        stageName: restStageName,
      }),
    )
    const http = await httpClient.send(
      new GetHttpStageCommand({
        ApiId: outputs.HttpApiId,
        StageName: '$default',
      }),
    )
    return { rest, http }
  }

  const restSetting = (stageState, pathName, method = 'POST') =>
    Object.entries(stageState.methodSettings || {}).filter(([key]) => {
      const split = key.lastIndexOf('/')
      if (split < 0 || key.slice(split + 1) !== method) return false
      const resource = key.slice(0, split).replaceAll('~1', '/')
      return `/${resource.replace(/^\/+/, '')}` === pathName
    })

  const waitForStages = async (assertStage) => {
    let lastError
    let snapshot
    for (let attempt = 0; attempt < 20; attempt++) {
      snapshot = await stages()
      try {
        assertStage(snapshot)
        return snapshot
      } catch (error) {
        lastError = error
      }
      await new Promise((resolve) => setTimeout(resolve, 3000))
    }
    throw new Error(
      `Stage settings did not converge: ${lastError.message}\n${JSON.stringify(snapshot)}`,
      { cause: lastError },
    )
  }

  // The route throttles custom resource in the deployed template, if any.
  const deployedThrottlesResource = async () => {
    const { TemplateBody } = await cfnClient.send(
      new GetTemplateCommand({
        StackName: stackName,
        TemplateStage: 'Original',
      }),
    )
    return JSON.parse(TemplateBody).Resources[THROTTLES_RESOURCE]
  }

  // The timestamp `serverless rollback` takes for the last deployment.
  const lastDeploymentTimestamp = async () => {
    const state = JSON.parse(
      await readFile(
        path.join(fixtureDir, '.serverless', 'serverless-state.json'),
        'utf8',
      ),
    )
    return state.package.artifactDirectoryName.split('/').pop().split('-')[0]
  }

  const assertThrottles = (
    snapshot,
    rest,
    http,
    route = '/orders',
    method = 'POST',
  ) => {
    const restEntries = restSetting(snapshot.rest, route, method)
    if (rest) {
      expect(restEntries).toHaveLength(1)
      expect(restEntries[0][1]).toMatchObject({
        throttlingRateLimit: rest.rateLimit,
        throttlingBurstLimit: rest.burstLimit,
      })
    } else {
      expect(restEntries).toHaveLength(0)
    }
    if (http) {
      expect(snapshot.http.RouteSettings?.[`${method} ${route}`]).toMatchObject(
        {
          ThrottlingRateLimit: http.rateLimit,
          ThrottlingBurstLimit: http.burstLimit,
        },
      )
    } else {
      expect(
        snapshot.http.RouteSettings?.[`${method} ${route}`],
      ).toBeUndefined()
    }
  }

  afterAll(async () => {
    try {
      if (fixtureDir) await run(['remove'])
    } finally {
      process.env = previousEnv
      restClient.destroy()
      httpClient.destroy()
      cfnClient.destroy()
      if (fixtureDir) await rm(fixtureDir, { recursive: true, force: true })
    }
  })

  test('ROUTE-12 to ROUTE-14, LIFE-01 to LIFE-06, LIFE-08, LIFE-14 to LIFE-16, LIFE-19 and LIFE-25: both stage lifecycles', async () => {
    const restEvent = config.functions.rest.events[0].http
    const httpEvent = config.functions.http.events[0].httpApi
    const restThrottle = restEvent.throttle
    const httpThrottle = httpEvent.throttle
    const restOtherEvent = config.functions.restOther.events[0].http
    const httpOtherEvent = config.functions.httpOther.events[0].httpApi
    const restOtherThrottle = restOtherEvent.throttle
    const httpOtherThrottle = httpOtherEvent.throttle
    delete restEvent.throttle
    delete httpEvent.throttle
    delete restOtherEvent.throttle
    delete httpOtherEvent.throttle
    await deploy()
    baseline = await waitForStages((snapshot) => {
      assertThrottles(snapshot, null, null)
      assertThrottles(snapshot, null, null, '/other')
    })
    expect(baseline.rest.methodSettings['*/*'].metricsEnabled).toBe(true)
    expect(baseline.http.DefaultRouteSettings.DetailedMetricsEnabled).toBe(true)
    expect(baseline.rest.tags.fixture).toBe('route-throttle')
    expect(baseline.http.Tags.fixture).toBe('route-throttle')
    restEvent.throttle = restThrottle
    httpEvent.throttle = httpThrottle
    restOtherEvent.throttle = restOtherThrottle
    httpOtherEvent.throttle = httpOtherThrottle
    await deploy()
    await waitForStages((snapshot) =>
      assertThrottles(
        snapshot,
        { rateLimit: 10.5, burstLimit: 20 },
        { rateLimit: 15.5, burstLimit: 25 },
      ),
    )
    const restResponse = await fetchWithRetry(
      `${outputs.ServiceEndpoint}/orders`,
      { method: 'POST' },
      30,
      5000,
    )
    expect(await restResponse.text()).toBe('rest')
    const httpResponse = await fetchWithRetry(
      `${outputs.HttpApiUrl}/orders`,
      { method: 'POST' },
      30,
      5000,
    )
    expect(await httpResponse.text()).toBe('http')
    restEvent.throttle.rateLimit = 12.5
    httpEvent.throttle.rateLimit = 17.5
    await deploy()
    await waitForStages((snapshot) =>
      assertThrottles(
        snapshot,
        { rateLimit: 12.5, burstLimit: 20 },
        { rateLimit: 17.5, burstLimit: 25 },
      ),
    )

    restEvent.throttle.burstLimit = 22
    httpEvent.throttle.burstLimit = 27
    await deploy()
    await waitForStages((snapshot) =>
      assertThrottles(
        snapshot,
        { rateLimit: 12.5, burstLimit: 22 },
        { rateLimit: 17.5, burstLimit: 27 },
      ),
    )

    delete restEvent.throttle
    delete httpEvent.throttle
    await deploy()
    await waitForStages((snapshot) => {
      assertThrottles(snapshot, null, null)
      assertThrottles(
        snapshot,
        { rateLimit: 30, burstLimit: 40 },
        { rateLimit: 35, burstLimit: 45 },
        '/other',
      )
      expect(snapshot.rest.methodSettings?.['*/*']).toEqual(
        baseline.rest.methodSettings?.['*/*'],
      )
      expect(snapshot.http.DefaultRouteSettings).toEqual(
        baseline.http.DefaultRouteSettings,
      )
      expect(snapshot.rest.tags.fixture).toBe('route-throttle')
      expect(snapshot.http.Tags.fixture).toBe('route-throttle')
    })

    // Re-throttle the original route so the rename below has to clean up the
    // old path's settings rather than starting from an unthrottled route.
    restEvent.throttle = { rateLimit: 11, burstLimit: 21 }
    httpEvent.throttle = { rateLimit: 16, burstLimit: 26 }
    await deploy()
    await waitForStages((snapshot) =>
      assertThrottles(
        snapshot,
        { rateLimit: 11, burstLimit: 21 },
        { rateLimit: 16, burstLimit: 26 },
      ),
    )

    restEvent.path = 'new-orders'
    httpEvent.path = '/new-orders'
    await deploy()
    await waitForStages((snapshot) => {
      assertThrottles(snapshot, null, null)
      assertThrottles(
        snapshot,
        { rateLimit: 11, burstLimit: 21 },
        { rateLimit: 16, burstLimit: 26 },
        '/new-orders',
      )
    })

    restEvent.method = 'get'
    httpEvent.method = 'GET'
    await deploy()
    await waitForStages((snapshot) => {
      assertThrottles(snapshot, null, null, '/new-orders')
      assertThrottles(
        snapshot,
        { rateLimit: 11, burstLimit: 21 },
        { rateLimit: 16, burstLimit: 26 },
        '/new-orders',
        'GET',
      )
    })

    delete config.functions.rest
    delete config.functions.http
    await deploy()
    await waitForStages((snapshot) => {
      assertThrottles(snapshot, null, null, '/new-orders', 'GET')
      assertThrottles(
        snapshot,
        { rateLimit: 30, burstLimit: 40 },
        { rateLimit: 35, burstLimit: 45 },
        '/other',
      )
    })
    // LIFE-19 and LIFE-25: the last REST throttle goes. The custom resource
    // stays for this deployment with no throttles, so the removal rolls back
    // on failure; the next deployment drops it.
    delete restOtherEvent.throttle
    delete httpOtherEvent.throttle
    await deploy()
    await waitForStages((snapshot) => {
      assertThrottles(snapshot, null, null, '/other')
      expect(snapshot.rest.variables?.slsManagedRouteThrottles).toBeUndefined()
      expect(snapshot.rest.methodSettings?.['*/*']).toEqual(
        baseline.rest.methodSettings?.['*/*'],
      )
    })
    expect((await deployedThrottlesResource()).Properties.Throttles).toEqual([])
    // The identical next deployment drops the empty resource.
    await deploy()
    expect(await deployedThrottlesResource()).toBeUndefined()
    await waitForStages((snapshot) =>
      assertThrottles(snapshot, null, null, '/other'),
    )
  })

  test('LIFE-09: preserves unrelated externally managed route settings', async () => {
    config.functions.restManual = {
      handler: 'handler.rest',
      events: [{ http: { path: 'manual', method: 'get' } }],
    }
    config.functions.httpManual = {
      handler: 'handler.http',
      events: [{ httpApi: { path: '/manual', method: 'GET' } }],
    }
    config.functions.rest = {
      handler: 'handler.rest',
      events: [{ http: { path: 'managed', method: 'post' } }],
    }
    config.functions.http = {
      handler: 'handler.http',
      events: [{ httpApi: { path: '/managed', method: 'POST' } }],
    }
    await deploy()
    const snapshot = await stages()
    await restClient.send(
      new UpdateStageCommand({
        restApiId: outputs.RestApiId,
        stageName: restStageName,
        patchOperations: [
          {
            op: 'replace',
            path: '/~1manual/GET/metrics/enabled',
            value: 'true',
          },
        ],
      }),
    )
    await httpClient.send(
      new UpdateHttpStageCommand({
        ApiId: outputs.HttpApiId,
        StageName: '$default',
        RouteSettings: {
          ...snapshot.http.RouteSettings,
          'GET /manual': { DetailedMetricsEnabled: true },
        },
      }),
    )
    const assertManualSettings = (state) => {
      expect(restSetting(state.rest, '/manual', 'GET')).toHaveLength(1)
      expect(
        restSetting(state.rest, '/manual', 'GET')[0][1].metricsEnabled,
      ).toBe(true)
      expect(state.http.RouteSettings?.['GET /manual']).toMatchObject({
        DetailedMetricsEnabled: true,
      })
    }
    const manualBaseline = await waitForStages(assertManualSettings)

    const restEvent = config.functions.rest.events[0].http
    const httpEvent = config.functions.http.events[0].httpApi
    for (const throttle of [
      { rateLimit: 10, burstLimit: 20 },
      { rateLimit: 15, burstLimit: 25 },
      undefined,
    ]) {
      if (throttle) {
        restEvent.throttle = throttle
        httpEvent.throttle = throttle
      } else {
        delete restEvent.throttle
        delete httpEvent.throttle
      }
      await deploy()
      await waitForStages((state) => {
        assertThrottles(state, throttle, throttle, '/managed')
        assertManualSettings(state)
        expect(restSetting(state.rest, '/manual', 'GET')[0][1]).toEqual(
          restSetting(manualBaseline.rest, '/manual', 'GET')[0][1],
        )
        expect(state.http.RouteSettings['GET /manual']).toEqual(
          manualBaseline.http.RouteSettings['GET /manual'],
        )
      })
    }
  })

  test('CFG-03 and LIFE-07: variables resolve in a deployable packaged artifact', async () => {
    config.custom = {
      restRate: 12,
      restBurst: 22,
      httpRate: 17,
      httpBurst: 27,
    }
    config.functions.rest = {
      handler: 'handler.rest',
      events: [
        {
          http: {
            path: 'packaged',
            method: 'post',
            throttle: {
              rateLimit: '${self:custom.restRate}',
              burstLimit: '${self:custom.restBurst}',
            },
          },
        },
      ],
    }
    config.functions.http = {
      handler: 'handler.http',
      events: [
        {
          httpApi: {
            path: '/packaged',
            method: 'post',
            throttle: {
              rateLimit: '${self:custom.httpRate}',
              burstLimit: '${self:custom.httpBurst}',
            },
          },
        },
      ],
    }
    await writeFile(path.join(fixtureDir, 'serverless.yml'), yaml.dump(config))
    const packageDir = path.join(fixtureDir, 'packaged-artifact')
    await run(['package'], { package: packageDir })
    const template = JSON.parse(
      await readFile(
        path.join(packageDir, 'cloudformation-template-update-stack.json'),
        'utf8',
      ),
    )
    expect(Object.values(template.Resources)).toContainEqual(
      expect.objectContaining({
        Type: 'AWS::ApiGatewayV2::Stage',
        Properties: expect.objectContaining({
          RouteSettings: expect.objectContaining({
            'POST /packaged': {
              ThrottlingRateLimit: 17,
              ThrottlingBurstLimit: 27,
            },
          }),
        }),
      }),
    )
    for (const resource of Object.values(template.Resources)) {
      if (resource.Type === 'AWS::ApiGateway::Deployment')
        expect(resource.Properties).not.toHaveProperty('StageDescription')
    }
    // REST throttles travel in the packaged template's custom resource.
    expect(template.Resources[THROTTLES_RESOURCE].Properties.Throttles).toEqual(
      [
        {
          Method: 'POST',
          ResourcePath: '/packaged',
          RateLimit: 12,
          BurstLimit: 22,
        },
      ],
    )
    await deploy(['deploy'], { package: packageDir })
    await waitForStages((snapshot) =>
      assertThrottles(
        snapshot,
        { rateLimit: 12, burstLimit: 22 },
        { rateLimit: 17, burstLimit: 27 },
        '/packaged',
      ),
    )
  })
  test('ROUTE-11, ROUTE-14, LIFE-10 and BEH-07: requests reach throttled routes', async () => {
    const apiKey = randomBytes(16).toString('hex')
    config.provider.httpApi = { ...config.provider.httpApi, cors: true }
    config.provider.apiGateway = {
      ...config.provider.apiGateway,
      apiKeys: [{ name: `sfc-route-throttle-${stage}`, value: apiKey }],
      usagePlan: { throttle: { rateLimit: 50, burstLimit: 100 } },
    }
    config.functions = {
      restPrivate: {
        handler: 'handler.rest',
        events: [
          {
            http: {
              path: 'private',
              method: 'post',
              private: true,
              throttle: { rateLimit: 5, burstLimit: 10 },
            },
          },
        ],
      },
      rest: {
        handler: 'handler.rest',
        events: [
          {
            http: {
              path: 'burst',
              method: 'post',
              throttle: { rateLimit: 1, burstLimit: 1 },
            },
          },
        ],
      },
      http: {
        handler: 'handler.http',
        events: [
          {
            httpApi: {
              path: '/cors',
              method: 'GET',
              throttle: { rateLimit: 6, burstLimit: 12 },
            },
          },
          {
            httpApi: {
              path: '/burst',
              method: 'POST',
              throttle: { rateLimit: 1, burstLimit: 1 },
            },
          },
        ],
      },
    }
    await deploy()
    await waitForStages((snapshot) => {
      assertThrottles(
        snapshot,
        { rateLimit: 5, burstLimit: 10 },
        null,
        '/private',
      )
      assertThrottles(
        snapshot,
        null,
        { rateLimit: 6, burstLimit: 12 },
        '/cors',
        'GET',
      )
      assertThrottles(
        snapshot,
        { rateLimit: 1, burstLimit: 1 },
        { rateLimit: 1, burstLimit: 1 },
        '/burst',
      )
      expect(snapshot.http.RouteSettings?.['OPTIONS /cors']).toBeUndefined()
    })

    // LIFE-10: the usage plan keeps its own limits and the key reaches the
    // throttled private route.
    const { items: usagePlans } = await restClient.send(
      new GetUsagePlansCommand({ limit: 500 }),
    )
    const usagePlan = usagePlans.find((plan) =>
      plan.apiStages?.some(
        (apiStage) =>
          apiStage.apiId === outputs.RestApiId &&
          apiStage.stage === restStageName,
      ),
    )
    expect(usagePlan.throttle).toEqual({ rateLimit: 50, burstLimit: 100 })
    const privateResponse = await fetchWithRetry(
      `${outputs.ServiceEndpoint}/private`,
      { method: 'POST', headers: { 'x-api-key': apiKey } },
      30,
      5000,
    )
    expect(await privateResponse.text()).toBe('rest')

    // ROUTE-14: a throttled public route needs no API key.
    const corsResponse = await fetchWithRetry(
      `${outputs.HttpApiUrl}/cors`,
      { method: 'GET' },
      30,
      5000,
    )
    expect(await corsResponse.text()).toBe('http')

    // ROUTE-11: the HTTP API's CORS configuration answers the preflight.
    const preflight = await fetchWithRetry(
      `${outputs.HttpApiUrl}/cors`,
      {
        method: 'OPTIONS',
        headers: {
          Origin: 'https://example.com',
          'Access-Control-Request-Method': 'GET',
        },
      },
      30,
      5000,
    )
    expect(preflight.status).toBe(204)
    expect(preflight.headers.get('access-control-allow-origin')).toBeTruthy()

    // BEH-07: a diagnostic only; throttling is best effort, so 429s are
    // recorded but not required.
    for (const endpoint of [
      `${outputs.ServiceEndpoint}/burst`,
      `${outputs.HttpApiUrl}/burst`,
    ]) {
      await fetchWithRetry(endpoint, { method: 'POST' }, 30, 5000)
      const statuses = await Promise.all(
        Array.from({ length: 20 }, async () => {
          const response = await fetch(endpoint, { method: 'POST' })
          await response.arrayBuffer()
          return response.status
        }),
      )
      const counts = statuses.reduce(
        (all, status) => ({ ...all, [status]: (all[status] || 0) + 1 }),
        {},
      )
      console.info(`BEH-07 ${endpoint}: ${JSON.stringify(counts)}`)
      for (const status of statuses) expect([200, 429]).toContain(status)
    }
    await waitForStages((snapshot) =>
      assertThrottles(
        snapshot,
        { rateLimit: 1, burstLimit: 1 },
        { rateLimit: 1, burstLimit: 1 },
        '/burst',
      ),
    )

    delete config.provider.apiGateway.apiKeys
    delete config.provider.apiGateway.usagePlan
    delete config.provider.httpApi.cors
  })

  test('LIFE-11, LIFE-17, LIFE-18 and LIFE-20: a same-name decoy API, then a failed update and its retry', async () => {
    const restEvent = { path: 'orders', method: 'post' }
    const conflictEvent = { path: 'conflict', method: 'post' }
    config.functions = {
      rest: {
        handler: 'handler.rest',
        events: [{ http: restEvent }, { http: conflictEvent }],
      },
      http: {
        handler: 'handler.http',
        events: [{ httpApi: { path: '/orders', method: 'POST' } }],
      },
    }
    await deploy()
    const { name: apiName } = await restClient.send(
      new GetRestApiCommand({ restApiId: outputs.RestApiId }),
    )

    const decoy = await restClient.send(
      new CreateRestApiCommand({ name: apiName }),
    )
    try {
      const { items } = await restClient.send(
        new GetResourcesCommand({ restApiId: decoy.id }),
      )
      const rootId = items.find((resource) => resource.path === '/').id
      await restClient.send(
        new PutMethodCommand({
          restApiId: decoy.id,
          resourceId: rootId,
          httpMethod: 'POST',
          authorizationType: 'NONE',
        }),
      )
      await restClient.send(
        new PutIntegrationCommand({
          restApiId: decoy.id,
          resourceId: rootId,
          httpMethod: 'POST',
          type: 'MOCK',
          requestTemplates: { 'application/json': '{"statusCode": 200}' },
        }),
      )
      await restClient.send(
        new CreateDeploymentCommand({
          restApiId: decoy.id,
          stageName: restStageName,
        }),
      )
      const decoyStage = async () => {
        const { methodSettings, variables, tags } = await restClient.send(
          new GetStageCommand({
            restApiId: decoy.id,
            stageName: restStageName,
          }),
        )
        return { methodSettings, variables, tags }
      }
      const decoyBaseline = await decoyStage()

      // LIFE-20: stage metrics without a throttle, then LIFE-17 and LIFE-20
      // with one, change only the stack-owned API.
      await deploy()
      expect(await decoyStage()).toEqual(decoyBaseline)
      restEvent.throttle = { rateLimit: 10, burstLimit: 20 }
      await deploy()
      const deployed = await waitForStages((snapshot) =>
        assertThrottles(snapshot, { rateLimit: 10, burstLimit: 20 }, null),
      )
      expect(await decoyStage()).toEqual(decoyBaseline)

      // LIFE-11 and LIFE-18: a route with a method setting made by hand
      // cannot be throttled. The custom resource fails, and CloudFormation
      // rolls the whole update back, the other route's new limits included.
      await restClient.send(
        new UpdateStageCommand({
          restApiId: outputs.RestApiId,
          stageName: restStageName,
          patchOperations: [
            {
              op: 'replace',
              path: '/~1conflict/POST/metrics/enabled',
              value: 'true',
            },
          ],
        }),
      )
      restEvent.throttle = { rateLimit: 11, burstLimit: 21 }
      conflictEvent.throttle = { rateLimit: 5, burstLimit: 6 }
      await writeFile(
        path.join(fixtureDir, 'serverless.yml'),
        yaml.dump(config),
      )
      await expect(run(['deploy'], {}, { expectError: true })).rejects.toThrow(
        THROTTLES_RESOURCE,
      )
      const { Stacks } = await cfnClient.send(
        new DescribeStacksCommand({ StackName: stackName }),
      )
      expect(Stacks[0].StackStatus).toBe('UPDATE_ROLLBACK_COMPLETE')
      const failed = await stages()
      assertThrottles(failed, { rateLimit: 10, burstLimit: 20 }, null)
      expect(restSetting(failed.rest, '/conflict')).toEqual([
        ['~1conflict/POST', expect.objectContaining({ metricsEnabled: true })],
      ])
      expect(
        restSetting(failed.rest, '/conflict')[0][1].throttlingRateLimit,
      ).not.toBe(5)

      // Removing the conflicting setting and repeating the identical
      // deployment converges without changing unrelated settings.
      await restClient.send(
        new UpdateStageCommand({
          restApiId: outputs.RestApiId,
          stageName: restStageName,
          patchOperations: [{ op: 'remove', path: '/~1conflict/POST' }],
        }),
      )
      await deploy()
      await waitForStages((snapshot) => {
        assertThrottles(snapshot, { rateLimit: 11, burstLimit: 21 }, null)
        assertThrottles(
          snapshot,
          { rateLimit: 5, burstLimit: 6 },
          null,
          '/conflict',
        )
        expect(snapshot.rest.methodSettings['*/*']).toEqual(
          deployed.rest.methodSettings['*/*'],
        )
      })
      expect(await decoyStage()).toEqual(decoyBaseline)
    } finally {
      await restClient.send(new DeleteRestApiCommand({ restApiId: decoy.id }))
    }
  })

  test('LIFE-24: serverless rollback restores the previous REST throttles', async () => {
    const restEvent = { path: 'orders', method: 'post' }
    config.functions = {
      rest: { handler: 'handler.rest', events: [{ http: restEvent }] },
      http: {
        handler: 'handler.http',
        events: [{ httpApi: { path: '/orders', method: 'POST' } }],
      },
    }
    await deploy()
    const unthrottled = await lastDeploymentTimestamp()

    restEvent.throttle = { rateLimit: 2, burstLimit: 3 }
    await deploy()
    await waitForStages((snapshot) =>
      assertThrottles(snapshot, { rateLimit: 2, burstLimit: 3 }, null),
    )
    const first = await lastDeploymentTimestamp()

    restEvent.throttle = { rateLimit: 4, burstLimit: 5 }
    await deploy()
    await waitForStages((snapshot) =>
      assertThrottles(snapshot, { rateLimit: 4, burstLimit: 5 }, null),
    )

    await run(['rollback'], { timestamp: first })
    await waitForStages((snapshot) =>
      assertThrottles(snapshot, { rateLimit: 2, burstLimit: 3 }, null),
    )

    // Back to a template without the custom resource: CloudFormation deletes
    // it, which removes the throttles while it still has its permission.
    await run(['rollback'], { timestamp: unthrottled })
    expect(await deployedThrottlesResource()).toBeUndefined()
    await waitForStages((snapshot) => {
      assertThrottles(snapshot, null, null)
      expect(snapshot.rest.variables?.slsManagedRouteThrottles).toBeUndefined()
    })
  })
})
