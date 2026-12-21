import { describe, it, expect } from '@jest/globals'
import path from 'path'
import { fileURLToPath } from 'url'
import loadCommonJs from '../../load-common-js.js'

const { OWNERSHIP_VARIABLE, planOperations, readStageSettings, readThrottles } =
  loadCommonJs(
    path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../../../../../../../../../lib/plugins/aws/custom-resources/resources/api-gateway-route-throttles/lib/plan.js',
    ),
    {},
  )

const ownership = (routes) =>
  Buffer.from(JSON.stringify(routes)).toString('base64url')

// Throttles as CloudFormation passes them: every value a string.
const throttles = (...entries) =>
  readThrottles(
    entries.map(([Method, ResourcePath, RateLimit, BurstLimit]) => ({
      Method,
      ResourcePath,
      RateLimit: String(RateLimit),
      BurstLimit: String(BurstLimit),
    })),
  )

const plan = ({
  methodSettings = {},
  owned,
  desired = [],
  stageSettings = {},
}) =>
  planOperations({
    stage: {
      methodSettings,
      variables: owned && { [OWNERSHIP_VARIABLE]: ownership(owned) },
    },
    stageName: 'dev',
    desired: throttles(...desired),
    stageSettings: readStageSettings(stageSettings),
  })

describe('api-gateway-route-throttles plan', () => {
  it('LIFE-08: copies stage-wide settings onto a new method setting', () => {
    expect(
      plan({
        methodSettings: {
          '*/*': { metricsEnabled: true, loggingLevel: 'INFO' },
        },
        desired: [['GET', '/', 2.5, 3]],
      }),
    ).toEqual([
      { op: 'replace', path: '/~1/GET/metrics/enabled', value: 'true' },
      { op: 'replace', path: '/~1/GET/logging/loglevel', value: 'INFO' },
      { op: 'replace', path: '/~1/GET/throttling/rateLimit', value: '2.5' },
      { op: 'replace', path: '/~1/GET/throttling/burstLimit', value: '3' },
      {
        op: 'replace',
        path: `/variables/${OWNERSHIP_VARIABLE}`,
        value: ownership(['GET /']),
      },
    ])
  })

  it('LIFE-08: takes configured stage settings over the stage-wide values', () => {
    expect(
      plan({
        methodSettings: { '*/*': { metricsEnabled: false } },
        stageSettings: {
          MetricsEnabled: 'true',
          LoggingLevel: 'ERROR',
          DataTraceEnabled: 'false',
        },
        desired: [['POST', '/orders', 1, 1]],
      }).filter(
        ({ path }) =>
          !path.includes('throttling') && !path.includes('variables'),
      ),
    ).toEqual([
      { op: 'replace', path: '/~1orders/POST/metrics/enabled', value: 'true' },
      {
        op: 'replace',
        path: '/~1orders/POST/logging/loglevel',
        value: 'ERROR',
      },
      {
        op: 'replace',
        path: '/~1orders/POST/logging/dataTrace',
        value: 'false',
      },
    ])
  })

  it('LIFE-02: changes only differing values on a managed setting, using its stored key', () => {
    expect(
      plan({
        methodSettings: {
          '/orders/{id}/POST': {
            throttlingRateLimit: 1,
            throttlingBurstLimit: 5,
          },
        },
        owned: ['POST /orders/{id}'],
        desired: [['POST', '/orders/{id}', 2, 5]],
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
      plan({
        methodSettings: {
          '*/*': { metricsEnabled: true },
          '~1orders/POST': { throttlingRateLimit: 1, throttlingBurstLimit: 2 },
          '~1manual/GET': { metricsEnabled: true },
        },
        owned: ['POST /orders'],
      }),
    ).toEqual([
      { op: 'remove', path: '/~1orders/POST' },
      { op: 'remove', path: `/variables/${OWNERSHIP_VARIABLE}` },
    ])
  })

  it('LIFE-22: copies stage-wide caching onto GET routes only', () => {
    const paths = plan({
      methodSettings: {
        '*/*': {
          metricsEnabled: true,
          cachingEnabled: true,
          cacheTtlInSeconds: 60,
        },
      },
      desired: [
        ['GET', '/orders', 1, 1],
        ['POST', '/orders', 1, 1],
        ['ANY', '/items', 1, 1],
      ],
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
      plan({
        methodSettings: {
          '*/*': { cachingEnabled: true },
          '~1orders/POST': {
            cachingEnabled: true,
            throttlingRateLimit: 1,
            throttlingBurstLimit: 1,
          },
        },
        owned: ['POST /orders'],
        desired: [['POST', '/orders', 1, 1]],
      }),
    ).toEqual([
      { op: 'replace', path: '/~1orders/POST/caching/enabled', value: 'false' },
    ])
  })

  it('CFG-17: rejects a route with a method setting the Framework does not manage', () => {
    expect(() =>
      plan({
        methodSettings: {
          '~1manual/GET': { throttlingRateLimit: 1, throttlingBurstLimit: 1 },
        },
        desired: [['GET', '/manual', 1, 1]],
      }),
    ).toThrow(/GET \/manual.*does not manage/)
  })

  it('CFG-20: rejects more routes than the stage variable can record', () => {
    expect(() =>
      plan({
        desired: Array.from({ length: 30 }, (_, index) => [
          'GET',
          `/orders-${index}`,
          1,
          1,
        ]),
      }),
    ).toThrow(/Too many throttled http routes/)
  })

  it('LIFE-21: rejects duplicate stored keys for a configured or managed route', () => {
    const methodSettings = { '~1orders/GET': {}, '/orders/GET': {} }
    expect(() =>
      plan({ methodSettings, desired: [['GET', '/orders', 1, 1]] }),
    ).toThrow(/duplicate method settings/)
    expect(() => plan({ methodSettings, owned: ['GET /orders'] })).toThrow(
      /duplicate method settings/,
    )
  })

  it('LIFE-21: ignores duplicate stored keys for an unrelated route', () => {
    expect(
      plan({ methodSettings: { '~1orders/GET': {}, '/orders/GET': {} } }),
    ).toEqual([])
  })

  it('LIFE-24: a rollback leaves alone a setting the failed update only named', () => {
    // The failed update tried to throttle /manual, which had a setting made by
    // hand, and applied nothing; the rollback restores the recorded state.
    expect(
      plan({
        methodSettings: {
          '~1orders/POST': { throttlingRateLimit: 1, throttlingBurstLimit: 2 },
          '~1manual/GET': { throttlingRateLimit: 1, throttlingBurstLimit: 1 },
        },
        owned: ['POST /orders'],
        desired: [['POST', '/orders', 1, 2]],
      }),
    ).toEqual([])
  })

  it('CFG-17: reports an unreadable ownership record', () => {
    expect(() =>
      planOperations({
        stage: { variables: { [OWNERSHIP_VARIABLE]: 'corrupt' } },
        stageName: 'dev',
        desired: new Map(),
        stageSettings: {},
      }),
    ).toThrow(new RegExp(`Cannot read stage variable "${OWNERSHIP_VARIABLE}"`))
  })
})
