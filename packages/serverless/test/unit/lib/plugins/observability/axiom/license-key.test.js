import { describe, it, expect, jest, beforeEach } from '@jest/globals'

const validateAndGetToken = jest.fn(async () => ({ axiomToken: 'token' }))
const getLambdaConfigs = jest.fn(async () => ({ lambdaConfigs: [] }))

jest.unstable_mockModule(
  '@serverlessinc/sf-core/src/lib/observability/axiom/index.js',
  () => ({
    validateAndGetToken,
    getLambdaConfigs,
    subscribeLogGroups: jest.fn(),
    unsubscribeLogGroups: jest.fn(),
    initialize: jest.fn(),
  }),
)

const Axiom = (
  await import('../../../../../../lib/plugins/observability/axiom/index.js')
).default

const createPlugin = ({ licenseKeyUsed }) =>
  new Axiom(
    {
      accessKey: 'key',
      orgId: 'org-id',
      version: '4.0.0',
      licenseKeyUsed,
      getProvider: () => ({
        getStage: () => 'dev',
        getRegion: () => 'us-east-1',
        getAccountId: async () => '123456789012',
      }),
      configurationInput: {
        service: 'my-service',
        stages: { dev: { observability: 'axiom' } },
      },
      service: {
        provider: { compiledCloudFormationTemplate: { Resources: {} } },
        getAllFunctions: () => [],
      },
    },
    {},
  )

describe('Axiom plugin credential type', () => {
  beforeEach(() => jest.clearAllMocks())

  it.each([true, false])(
    'passes licenseKeyUsed=%s to the token validation',
    async (licenseKeyUsed) => {
      const plugin = createPlugin({ licenseKeyUsed })

      await plugin.hooks['after:package:compileFunctions']()
      await plugin.hooks['before:deploy:function:deploy']()

      expect(validateAndGetToken).toHaveBeenCalledTimes(2)
      for (const [params] of validateAndGetToken.mock.calls) {
        expect(params).toMatchObject({
          dashboardAccessToken: 'key',
          orgId: 'org-id',
          licenseKeyUsed,
        })
      }
    },
  )
})
