import { describe, it, expect, jest, beforeEach } from '@jest/globals'

const service = {
  configureIntegrationContext: jest.fn(async () => {}),
  ensureIntegrationIsConfigured: jest.fn(async () => true),
  instrumentService: jest.fn(async () => {}),
}
const createService = jest.fn(async () => service)

jest.unstable_mockModule(
  '@serverlessinc/sf-core/src/lib/observability/dashboard/index.js',
  () => ({ default: createService }),
)

const { log } = await import('@serverless/util')
const AwsDeploy = (
  await import('../../../../../../lib/plugins/aws/deploy/index.js')
).default

const createPlugin = ({ licenseKeyUsed, observability }) => {
  const serverless = {
    licenseKeyUsed,
    getProvider: () => ({ getStage: () => 'dev' }),
    service: { package: {}, provider: {} },
    configurationInput: {
      service: 'my-service',
      stages:
        observability === undefined ? undefined : { dev: { observability } },
    },
    pluginManager: { spawn: jest.fn(async () => {}) },
  }
  const plugin = new AwsDeploy(serverless, {})
  plugin.extendedValidate = jest.fn(async () => 'validated')
  return plugin
}

const runDeployHooks = async (plugin) => {
  const result = await plugin.hooks['before:deploy:deploy']()
  await plugin.hooks['after:deploy:deploy']()
  return result
}

describe('AwsDeploy Dashboard observability by credential type', () => {
  let warning

  beforeEach(() => {
    jest.clearAllMocks()
    warning = jest.spyOn(log, 'warning').mockImplementation(() => {})
  })

  describe('with a License Key', () => {
    it.each(['dashboard', { provider: 'dashboard' }])(
      'skips observability %j with one warning and continues',
      async (observability) => {
        const plugin = createPlugin({ licenseKeyUsed: true, observability })

        await expect(runDeployHooks(plugin)).resolves.toBe('validated')

        expect(createService).not.toHaveBeenCalled()
        expect(service.configureIntegrationContext).not.toHaveBeenCalled()
        expect(service.ensureIntegrationIsConfigured).not.toHaveBeenCalled()
        expect(service.instrumentService).not.toHaveBeenCalled()
        expect(warning).toHaveBeenCalledTimes(1)
        expect(warning.mock.calls[0][0]).toBe(
          'Serverless Framework Observability requires you to log in or use an Access Key. It was skipped because a License Key is in use, and the deployment continues. Learn more: https://www.serverless.com/framework/docs/guides/dashboard/monitoring',
        )
      },
    )

    it.each(['disabled', undefined])(
      'skips observability %j without a warning',
      async (observability) => {
        const plugin = createPlugin({ licenseKeyUsed: true, observability })

        await expect(runDeployHooks(plugin)).resolves.toBe('validated')

        expect(createService).not.toHaveBeenCalled()
        expect(service.instrumentService).not.toHaveBeenCalled()
        expect(warning).not.toHaveBeenCalled()
      },
    )
  })

  describe('with a login or an Access Key', () => {
    it('sets up and instruments when observability is enabled', async () => {
      const plugin = createPlugin({
        licenseKeyUsed: false,
        observability: 'dashboard',
      })

      await expect(runDeployHooks(plugin)).resolves.toBe('validated')

      expect(createService).toHaveBeenCalledTimes(1)
      expect(createService).toHaveBeenCalledWith(plugin.serverless)
      expect(service.configureIntegrationContext).toHaveBeenCalledWith({
        observabilityEnabled: true,
      })
      expect(service.ensureIntegrationIsConfigured).toHaveBeenCalledTimes(1)
      expect(service.instrumentService).toHaveBeenCalledTimes(1)
      expect(warning).not.toHaveBeenCalled()
    })

    it('removes the instrumentation when observability is disabled', async () => {
      const plugin = createPlugin({
        licenseKeyUsed: false,
        observability: 'disabled',
      })

      await expect(runDeployHooks(plugin)).resolves.toBe('validated')

      expect(service.configureIntegrationContext).toHaveBeenCalledWith({
        observabilityEnabled: false,
      })
      expect(service.ensureIntegrationIsConfigured).not.toHaveBeenCalled()
      expect(service.instrumentService).toHaveBeenCalledTimes(1)
      expect(warning).not.toHaveBeenCalled()
    })

    it('does not catch a failure of the observability setup', async () => {
      const plugin = createPlugin({
        licenseKeyUsed: false,
        observability: 'dashboard',
      })
      service.configureIntegrationContext.mockRejectedValueOnce(
        new Error('request failed'),
      )

      await expect(plugin.hooks['before:deploy:deploy']()).rejects.toThrow(
        'request failed',
      )
    })

    it('makes no observability call when it is not configured', async () => {
      const plugin = createPlugin({
        licenseKeyUsed: false,
        observability: undefined,
      })

      await expect(runDeployHooks(plugin)).resolves.toBe('validated')

      expect(createService).not.toHaveBeenCalled()
      expect(service.instrumentService).not.toHaveBeenCalled()
    })
  })
})
