import path from 'path'
import os from 'os'
import url from 'url'
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'fs/promises'
import yaml from 'js-yaml'
import {
  APIGatewayClient,
  GetStageCommand,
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
} from '@aws-sdk/client-cloudformation'
import { jest } from '@jest/globals'
import { setGlobalRendererSettings } from '@serverless/util'
import { getTestStageName, runSfCore } from '../../utils/runSfCore.js'
import { TEST_REGION } from '../../utils/testRegion.js'
import { fetchWithRetry } from '../../utils/testUtils.js'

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

  const run = (command, options = {}) =>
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

  test('ROUTE-12, ROUTE-13 and LIFE-01 to LIFE-06, LIFE-08, LIFE-14 and LIFE-15: both stage lifecycles', async () => {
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

    restEvent.path = 'new-orders'
    httpEvent.path = '/new-orders'
    restEvent.throttle = { rateLimit: 11, burstLimit: 21 }
    httpEvent.throttle = { rateLimit: 16, burstLimit: 26 }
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
    // REST throttles are applied after deployment from the packaged state.
    const state = JSON.parse(
      await readFile(path.join(packageDir, 'serverless-state.json'), 'utf8'),
    )
    expect(state.service.functions.rest.events).toContainEqual({
      http: expect.objectContaining({
        throttle: { rateLimit: 12, burstLimit: 22 },
      }),
    })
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
})
