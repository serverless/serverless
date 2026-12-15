import { TraditionalRunner } from '../../../../src/lib/runners/framework.js'

// getAnalysisEventDetails only reads instance fields — call it on a minimal
// fake `this` to avoid constructing the full runner. Mirrors
// framework-provisioned-pollers-analytics.test.js.
const detailsFor = (config) =>
  TraditionalRunner.prototype.getAnalysisEventDetails.call({
    config,
    configFilePath: '/svc/serverless.yml',
    serviceUniqueId: undefined,
    integrations: {},
    analyticsMetrics: undefined,
    compiledCloudFormationTemplate: undefined,
    command: ['deploy'],
  })

test('attaches the changeDetection block when environment variables are ignored', () => {
  const details = detailsFor({
    service: 'svc',
    provider: {
      name: 'aws',
      changeDetection: { ignoreEnvironment: ['SENTRY_RELEASE'] },
    },
  })
  expect(details.changeDetection).toEqual({ ignoreEnvironment: 1 })
})

test('omits the field entirely when unused', () => {
  const details = detailsFor({ service: 'svc', provider: { name: 'aws' } })
  expect(details).not.toHaveProperty('changeDetection')
})

test('a throwing config getter does not break the event', () => {
  const provider = { name: 'aws' }
  Object.defineProperty(provider, 'changeDetection', {
    enumerable: true,
    get() {
      throw new Error('boom')
    },
  })
  const details = detailsFor({ service: 'svc', provider })
  expect(details).not.toHaveProperty('changeDetection')
})
