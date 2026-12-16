import { TraditionalRunner } from '../../../../src/lib/runners/framework.js'

// getAnalysisEventDetails only reads instance fields — call it on a minimal
// fake `this` to avoid constructing the full runner. Mirrors
// framework-change-detection-analytics.test.js.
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

test('attaches the deploymentMode block in express mode', () => {
  const details = detailsFor({
    service: 'svc',
    provider: { name: 'aws', deploymentMode: 'Express' },
  })
  expect(details.deploymentMode).toEqual({ mode: 'express', rollback: 'off' })
})

test('reports rollback on when disableRollback is false', () => {
  const details = detailsFor({
    service: 'svc',
    provider: {
      name: 'aws',
      deploymentMode: 'express',
      disableRollback: false,
    },
  })
  expect(details.deploymentMode).toEqual({ mode: 'express', rollback: 'on' })
})

test('omits the field in standard mode', () => {
  const details = detailsFor({
    service: 'svc',
    provider: { name: 'aws', deploymentMode: 'standard' },
  })
  expect(details).not.toHaveProperty('deploymentMode')
})

test('a throwing config getter does not break the event', () => {
  const provider = { name: 'aws' }
  Object.defineProperty(provider, 'deploymentMode', {
    enumerable: true,
    get() {
      throw new Error('boom')
    },
  })
  const details = detailsFor({ service: 'svc', provider })
  expect(details).not.toHaveProperty('deploymentMode')
})
