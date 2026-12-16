/**
 * Express mode (`provider.deploymentMode: express`): what each stack operation sends.
 */

import { afterAll, afterEach, describe, it, expect } from '@jest/globals'

const { default: AwsProvider } =
  await import('../../../../../../lib/plugins/aws/provider.js')
const { default: getSharedStackActionParams } =
  await import('../../../../../../lib/plugins/aws/lib/get-shared-stack-action-params.js')
const { default: getCreateStackParams } =
  await import('../../../../../../lib/plugins/aws/lib/get-create-stack-params.js')
const { default: getUpdateStackParams } =
  await import('../../../../../../lib/plugins/aws/lib/get-update-stack-params.js')
const { default: getCreateChangeSetParams } =
  await import('../../../../../../lib/plugins/aws/lib/get-create-change-set-params.js')
const { default: getExecuteChangeSetParams } =
  await import('../../../../../../lib/plugins/aws/lib/get-execute-change-set-params.js')
const { default: removeStack } =
  await import('../../../../../../lib/plugins/aws/remove/lib/stack.js')

const buildProvider = (providerConfig) =>
  new AwsProvider(
    {
      version: '4.0.0',
      cli: {},
      config: {},
      configurationInput: {},
      processedInput: { commands: [], options: {} },
      service: {
        service: 'shop',
        provider: { name: 'aws', ...providerConfig },
        defaults: {},
      },
      setProvider() {},
      configSchemaHandler: {
        defineProvider() {},
        defineFunctionProperties() {},
        defineCustomProperties() {},
      },
      utils: {},
      classes: {},
      getProvider() {},
      credentialProviders: { aws: { getCredentials() {} } },
    },
    { stage: 'dev', region: 'us-east-1' },
  )

// SLS_AWS_SDK=3 moves every call to AWS SDK v3 and the configured endpoint;
// each test starts without it
const savedSdkSetting = process.env.SLS_AWS_SDK
delete process.env.SLS_AWS_SDK
afterEach(() => {
  delete process.env.SLS_AWS_SDK
})
afterAll(() => {
  if (savedSdkSetting !== undefined) process.env.SLS_AWS_SDK = savedSdkSetting
})

// Express stack calls without SLS_AWS_SDK=3
const EXPRESS_REQUEST_OPTIONS = {
  sdkVersion: 3,
  ignoreConfiguredEndpointUrls: true,
}

const buildPlugin = (providerConfig = {}) => {
  const provider = buildProvider(providerConfig)
  const requests = []
  provider.request = async (...args) => {
    requests.push(args)
    return {}
  }
  return {
    ...getSharedStackActionParams,
    ...getCreateStackParams,
    ...getUpdateStackParams,
    ...getCreateChangeSetParams,
    ...getExecuteChangeSetParams,
    ...removeStack,
    serverless: provider.serverless,
    provider,
    requests,
  }
}

const templateUrl = 'https://s3.amazonaws.com/bucket/template.json'

describe('AwsProvider#isExpressDeployment()', () => {
  it.each([
    ['express', true],
    ['EXPRESS', true],
    ['Express', true],
    ['standard', false],
    [undefined, false],
  ])('deploymentMode %s gives %s', (deploymentMode, expected) => {
    expect(buildProvider({ deploymentMode }).isExpressDeployment()).toBe(
      expected,
    )
  })
})

describe('stack parameters in standard mode', () => {
  it('send no DeploymentConfig and keep OnFailure', () => {
    const plugin = buildPlugin()
    const create = plugin.getCreateStackParams({ templateUrl })
    expect(create.DeploymentConfig).toBeUndefined()
    expect(create.OnFailure).toBe('DELETE')
    expect(plugin.getUpdateStackParams({ templateUrl }).DeploymentConfig).toBe(
      undefined,
    )
    expect(plugin.provider.getStackRequestOptions()).toBeUndefined()
  })

  it('keep the top-level DisableRollback when disableRollback is set', () => {
    const plugin = buildPlugin({
      deploymentMode: 'standard',
      disableRollback: true,
    })
    const create = plugin.getCreateStackParams({ templateUrl })
    expect(create.OnFailure).toBeUndefined()
    expect(create.DisableRollback).toBe(true)
    expect(plugin.getUpdateStackParams({ templateUrl }).DisableRollback).toBe(
      true,
    )
    expect(plugin.getExecuteChangeSetParams().DisableRollback).toBe(true)
  })
})

describe('stack parameters in Express mode', () => {
  it.each([
    ['unset', undefined, true],
    ['true', true, true],
    ['false', false, false],
  ])(
    'with disableRollback %s send DisableRollback %s in DeploymentConfig',
    (_label, disableRollback, expected) => {
      const plugin = buildPlugin({ deploymentMode: 'express', disableRollback })
      const config = { Mode: 'EXPRESS', DisableRollback: expected }
      const create = plugin.getCreateStackParams({ templateUrl })
      const update = plugin.getUpdateStackParams({ templateUrl })
      const changeSet = plugin.getCreateChangeSetParams({
        changeSetType: 'UPDATE',
        templateUrl,
      })
      expect(create.DeploymentConfig).toEqual(config)
      expect(update.DeploymentConfig).toEqual(config)
      expect(changeSet.DeploymentConfig).toEqual(config)
    },
  )

  it('send neither OnFailure nor a top-level DisableRollback', () => {
    const plugin = buildPlugin({
      deploymentMode: 'express',
      disableRollback: true,
    })
    const create = plugin.getCreateStackParams({ templateUrl })
    expect(create).not.toHaveProperty('OnFailure')
    expect(create).not.toHaveProperty('DisableRollback')
    expect(plugin.getUpdateStackParams({ templateUrl })).not.toHaveProperty(
      'DisableRollback',
    )
    expect(plugin.getExecuteChangeSetParams()).not.toHaveProperty(
      'DisableRollback',
    )
  })

  it('keep the other update parameters', () => {
    const plugin = buildPlugin({
      deploymentMode: 'express',
      stackPolicy: [{ Effect: 'Allow', Principal: '*', Action: 'Update:*' }],
      rollbackConfiguration: { MonitoringTimeInMinutes: 1 },
    })
    const update = plugin.getUpdateStackParams({ templateUrl })
    expect(update.StackPolicyBody).toBeDefined()
    expect(update.RollbackConfiguration).toEqual({ MonitoringTimeInMinutes: 1 })
  })

  it('route the stack calls through AWS SDK v3, to the endpoints of the SDK v2 calls', () => {
    const plugin = buildPlugin({ deploymentMode: 'express' })
    expect(plugin.provider.getStackRequestOptions()).toEqual(
      EXPRESS_REQUEST_OPTIONS,
    )
  })

  it('send the stack calls to the configured endpoint with SLS_AWS_SDK=3', () => {
    process.env.SLS_AWS_SDK = '3'
    const plugin = buildPlugin({ deploymentMode: 'express' })
    expect(plugin.provider.getStackRequestOptions()).toEqual({ sdkVersion: 3 })
  })

  it('leave the stack calls on the default path in standard mode', () => {
    const plugin = buildPlugin()
    expect(plugin.provider.getStackRequestOptions()).toBeUndefined()
  })
})

describe('remove', () => {
  it('deletes in Express mode through AWS SDK v3', async () => {
    const plugin = buildPlugin({ deploymentMode: 'express' })
    await plugin.remove()
    expect(plugin.requests).toEqual([
      [
        'CloudFormation',
        'deleteStack',
        { StackName: 'shop-dev', DeploymentConfig: { Mode: 'EXPRESS' } },
        EXPRESS_REQUEST_OPTIONS,
      ],
    ])
  })

  it('deletes as before in standard mode', async () => {
    const plugin = buildPlugin()
    await plugin.remove()
    expect(plugin.requests).toEqual([
      ['CloudFormation', 'deleteStack', { StackName: 'shop-dev' }, undefined],
    ])
  })
})
