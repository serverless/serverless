import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals'
import AwsCloudExtensions from '../../../../../../lib/plugins/aws/cloud-extensions/index.js'
import { getResolvedCloudExtensions } from '../../../../../../lib/plugins/aws/cloud-extensions/resolve.js'
import AwsCompileFunctions from '../../../../../../lib/plugins/aws/package/compile/functions.js'
import mergeCustomProviderResourcesMixin from '../../../../../../lib/plugins/aws/package/lib/merge-custom-provider-resources.js'
import AwsProvider from '../../../../../../lib/plugins/aws/provider.js'
import Serverless from '../../../../../../lib/serverless.js'

const LAYER_X86 =
  'arn:aws:lambda:us-east-1:123456789012:layer:CloudExtensions-x86_64:3'
const LAYER_ARM =
  'arn:aws:lambda:us-east-1:123456789012:layer:CloudExtensions-arm64:3'

const lambdaResource = (properties = {}) => ({
  Type: 'AWS::Lambda::Function',
  Properties: {
    Handler: 'handler.handler',
    Code: { S3Bucket: 'deployment-bucket', S3Key: 'service.zip' },
    Role: { 'Fn::GetAtt': ['IamRoleLambdaExecution', 'Arn'] },
    ...properties,
  },
})

const sharedRole = () => ({
  Type: 'AWS::IAM::Role',
  Properties: {
    Policies: [
      {
        PolicyName: 'myapp-dev-lambda',
        PolicyDocument: { Version: '2012-10-17', Statement: [] },
      },
    ],
  },
})

/**
 * Answers the SSM and Cloud Extensions reads: one layer per architecture,
 * one release per extension, requiring `<extension name>Read`.
 */
const answer = async (service, method, params) => {
  if (service === 'SSM' && method === 'getParameter') {
    const architecture = params.Name.split('lambda-layer-')[1]
    return {
      Parameter: {
        Value: architecture === 'arm64' ? LAYER_ARM : LAYER_X86,
      },
    }
  }
  if (service === 'CloudExtensions' && method === 'listExtensionVersions') {
    return { items: [{ id: params.identifier, version: '1.0.0' }] }
  }
  if (service === 'STS' && method === 'getCallerIdentity') {
    return {
      Account: '123456789012',
      Arn: 'arn:aws:iam::123456789012:user/deployer',
      UserId: 'AIDAEXAMPLE',
    }
  }
  if (service === 'CloudExtensions' && method === 'listProfileEntries') {
    return { items: [] }
  }
  if (service === 'CloudExtensions' && method === 'getExtension') {
    const name = params.identifier.split(':')[1]
    return {
      configuration: {
        capabilities: [{ id: `${name}Read`, required: true }],
      },
    }
  }
  throw new Error(`Unexpected request ${service}.${method}`)
}

describe('test/unit/lib/plugins/aws/cloud-extensions/index.test.js', () => {
  let serverless
  let provider
  let tempDir

  /**
   * A plugin for a service with the given provider extensions and functions;
   * each function gets a compiled resource.
   */
  const createPlugin = ({ cloudExtensions, functions, options = {} }) => {
    serverless.service.provider.cloudExtensions = cloudExtensions
    serverless.service.functions = functions
    const template = serverless.service.provider.compiledCloudFormationTemplate
    template.Resources.IamRoleLambdaExecution = sharedRole()
    for (const name of Object.keys(functions)) {
      template.Resources[provider.naming.getLambdaLogicalId(name)] =
        lambdaResource()
    }
    return new AwsCloudExtensions(serverless, options)
  }

  // Both hooks, as the package lifecycle runs them
  const compile = async (plugin) => {
    await plugin.hooks['before:package:compileFunctions']()
    await plugin.hooks['after:package:compileFunctions']()
  }

  const functionConfig = (name) => serverless.service.functions[name]

  const template = () =>
    serverless.service.provider.compiledCloudFormationTemplate

  const requests = () =>
    provider.request.mock.calls.map(([service, method, params]) => [
      service,
      method,
      params,
    ])

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sls-cloud-extensions-'))
    serverless = new Serverless({
      commands: ['print'],
      options: {},
      serviceDir: null,
    })
    serverless.credentialProviders = { aws: { resolve: jest.fn() } }
    serverless.serviceDir = tempDir
    serverless.service = {
      service: 'myapp',
      getServiceName: () => 'myapp',
      provider: {
        name: 'aws',
        compiledCloudFormationTemplate: { Resources: {}, Outputs: {} },
      },
      functions: {},
      getFunction: (name) => serverless.service.functions[name],
      getAllFunctions: () => Object.keys(serverless.service.functions),
    }
    provider = new AwsProvider(serverless, {
      stage: 'dev',
      region: 'us-east-1',
    })
    serverless.setProvider('aws', provider)
    provider.request = jest.fn(answer)
  })

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  it('wires the functions before they compile or deploy, adds resources after they compile, and shows versions in info', () => {
    const plugin = createPlugin({ functions: {} })

    expect(Object.keys(plugin.hooks)).toEqual([
      'before:package:compileFunctions',
      'after:package:compileFunctions',
      'after:aws:package:finalize:mergeCustomProviderResources',
      'before:deploy:function:deploy',
      'after:aws:info:gatherData',
      'after:aws:info:displayLayers',
    ])
  })

  it('makes no request and changes nothing when no function uses Cloud Extensions', async () => {
    const plugin = createPlugin({
      functions: { api: {}, nightly: { cloudExtensions: false } },
    })
    const before = structuredClone(template())
    const functionsBefore = structuredClone(serverless.service.functions)

    await compile(plugin)

    expect(provider.request).not.toHaveBeenCalled()
    expect(template()).toEqual(before)
    expect(serverless.service.functions).toEqual(functionsBefore)
    expect(plugin.compiled.attachments.size).toBe(0)
  })

  it('reads the layer and approvals it needs, and compiles the profile', async () => {
    const plugin = createPlugin({
      cloudExtensions: { 'aws:parameterstore': { version: '1.x.x' } },
      functions: { api: {}, worker: {} },
    })

    await compile(plugin)

    expect(requests()).toEqual([
      [
        'SSM',
        'getParameter',
        { Name: '/aws/service/aws-cloudextensions/lambda-layer-x86_64' },
      ],
      [
        'CloudExtensions',
        'listExtensionVersions',
        { identifier: 'aws:parameterstore', versionSelector: '1.x.x' },
      ],
      [
        'CloudExtensions',
        'getExtension',
        { identifier: 'aws:parameterstore', extensionVersion: '1.0.0' },
      ],
    ])
    const { Resources } = template()
    expect(Resources.CloudExtensionsProfile.Properties.Name).toBe('myapp-dev')
    expect(
      Resources.CloudExtensionsAwsParameterstoreEntry.Properties.Approve,
    ).toEqual(['parameterstoreRead'])
    for (const name of ['api', 'worker']) {
      expect(functionConfig(name)).toEqual({
        layers: [LAYER_X86],
        environment: { AWS_CLOUDEXTENSIONS_PROFILE: 'myapp-dev' },
      })
    }
    expect(Resources.ApiLambdaFunction.DependsOn).toEqual([
      'CloudExtensionsAwsParameterstoreEntry',
    ])
  })

  describe('cloudextensions:SyncState on the shared role', () => {
    const SYNC_STATE = {
      Effect: 'Allow',
      Action: ['cloudextensions:SyncState'],
      Resource: ['*'],
    }
    const ownStatements = {
      iam: {
        role: {
          statements: [
            { Effect: 'Allow', Action: 's3:GetObject', Resource: '*' },
          ],
        },
      },
    }
    const sharedStatements = () =>
      template().Resources.IamRoleLambdaExecution.Properties.Policies[0]
        .PolicyDocument.Statement

    const parameterStore = { 'aws:parameterstore': { approve: ['read'] } }
    const ownRole = { 'Fn::GetAtt': ['ApiIamRoleLambdaExecution', 'Arn'] }
    const lambdaId = (name) => provider.naming.getLambdaLogicalId(name)

    // Compiles, applies resources.extensions and runs the final step, as the
    // package lifecycle does
    const packageService = async (plugin, extensions = {}) => {
      await compile(plugin)
      serverless.service.resources = { extensions }
      mergeCustomProviderResourcesMixin.mergeCustomProviderResources.call({
        serverless,
      })
      await plugin.hooks[
        'after:aws:package:finalize:mergeCustomProviderResources'
      ]()
    }

    it('is not added when the only attached function gets its own role from iam.role.statements', async () => {
      const plugin = createPlugin({
        cloudExtensions: parameterStore,
        functions: { api: { ...ownStatements } },
      })
      await compile(plugin)
      // roles-per-function points the function to its own role before the
      // package finalizes
      template().Resources[lambdaId('api')].Properties.Role = ownRole

      await packageService(plugin)

      expect(sharedStatements()).not.toContainEqual(SYNC_STATE)
    })

    it('is added when another attached function runs with the shared role', async () => {
      const plugin = createPlugin({
        cloudExtensions: parameterStore,
        functions: { api: { ...ownStatements }, worker: {} },
      })
      await compile(plugin)
      template().Resources[lambdaId('api')].Properties.Role = ownRole

      await packageService(plugin)

      expect(sharedStatements()).toContainEqual(SYNC_STATE)
    })

    it('is added when resources.extensions moves an attached function to the shared role', async () => {
      const plugin = createPlugin({
        cloudExtensions: parameterStore,
        functions: { api: {}, plain: { cloudExtensions: false } },
      })
      template().Resources[lambdaId('api')].Properties.Role =
        'arn:aws:iam::123456789012:role/own-role'

      await packageService(plugin, {
        [lambdaId('api')]: {
          Properties: {
            Role: { 'Fn::GetAtt': ['IamRoleLambdaExecution', 'Arn'] },
          },
        },
      })

      expect(sharedStatements()).toContainEqual(SYNC_STATE)
    })

    it('is not added when resources.extensions moves the attached function off the shared role', async () => {
      const plugin = createPlugin({
        cloudExtensions: parameterStore,
        functions: { api: {}, plain: { cloudExtensions: false } },
      })

      await packageService(plugin, {
        [lambdaId('api')]: {
          Properties: { Role: 'arn:aws:iam::123456789012:role/own-role' },
        },
      })

      expect(sharedStatements()).not.toContainEqual(SYNC_STATE)
    })
  })

  it('reads approvals only for entries without approve', async () => {
    const plugin = createPlugin({
      cloudExtensions: { 'aws:parameterstore': { approve: ['custom'] } },
      functions: {
        api: {},
        billing: { cloudExtensions: { 'aws:secretsmanager': {} } },
      },
    })

    await compile(plugin)

    expect(
      requests()
        .filter(([service]) => service === 'CloudExtensions')
        .map(([, method, params]) => [method, params.identifier]),
    ).toEqual([
      ['listExtensionVersions', 'aws:secretsmanager'],
      ['getExtension', 'aws:secretsmanager'],
    ])
    const { Resources } = template()
    expect(
      Resources.CloudExtensionsBillingAwsSecretsmanagerEntry.Properties.Approve,
    ).toEqual(['secretsmanagerRead'])
    expect(
      Resources.CloudExtensionsBillingAwsParameterstoreEntry.Properties.Approve,
    ).toEqual(['custom'])
  })

  it('checks the version of an entry that lists approve, with one request per selector', async () => {
    const plugin = createPlugin({
      cloudExtensions: {
        'aws:parameterstore': { version: '1.x.x', approve: ['custom'] },
      },
      functions: {
        api: {},
        billing: {
          cloudExtensions: {
            'aws:parameterstore': { approve: ['custom'] },
            'aws:secretsmanager': { version: '1.x.x' },
          },
        },
        worker: {
          cloudExtensions: {
            'aws:parameterstore': { settings: { ttlSeconds: 30 } },
          },
        },
      },
    })

    await compile(plugin)

    expect(
      requests()
        .filter(([service]) => service === 'CloudExtensions')
        .map(([, method, params]) => [
          method,
          params.identifier,
          params.versionSelector,
        ]),
    ).toEqual([
      ['listExtensionVersions', 'aws:parameterstore', '1.x.x'],
      ['listExtensionVersions', 'aws:secretsmanager', '1.x.x'],
      ['getExtension', 'aws:secretsmanager', undefined],
    ])
    expect(
      template().Resources.CloudExtensionsAwsParameterstoreEntry.Properties
        .Approve,
    ).toEqual(['custom'])
  })

  it('reads the layer only for the architectures of attached .zip functions', async () => {
    const plugin = createPlugin({
      cloudExtensions: { 'aws:parameterstore': { approve: ['read'] } },
      functions: {
        arm: { architecture: 'arm64' },
        image: { image: 'repo@sha256:abc' },
        intel: { cloudExtensions: false },
      },
    })

    await compile(plugin)

    expect(requests()).toEqual([
      [
        'SSM',
        'getParameter',
        { Name: '/aws/service/aws-cloudextensions/lambda-layer-arm64' },
      ],
    ])
    expect(functionConfig('arm').layers).toEqual([LAYER_ARM])
  })

  it('reads no layer when every attached function is an image', async () => {
    const plugin = createPlugin({
      cloudExtensions: { 'aws:parameterstore': { approve: ['read'] } },
      functions: { image: { image: 'repo@sha256:abc' } },
    })

    await compile(plugin)

    expect(provider.request).not.toHaveBeenCalled()
    expect(functionConfig('image').environment).toEqual({
      AWS_CLOUDEXTENSIONS_PROFILE: 'myapp-dev',
    })
  })

  it('stops at five layers before reading the layer', async () => {
    const plugin = createPlugin({
      cloudExtensions: { 'aws:parameterstore': { approve: ['read'] } },
      functions: {
        api: {
          layers: [1, 2, 3, 4, 5].map(
            (n) => `arn:aws:lambda:us-east-1:123456789012:layer:own-${n}:1`,
          ),
        },
      },
    })

    await expect(compile(plugin)).rejects.toThrow(
      expect.objectContaining({ code: 'CLOUD_EXTENSIONS_TOO_MANY_LAYERS' }),
    )
    expect(provider.request).not.toHaveBeenCalled()
  })

  it('starts a new plan on each package run', async () => {
    const plugin = createPlugin({
      cloudExtensions: { 'aws:parameterstore': { approve: ['read'] } },
      functions: { api: {} },
    })
    await compile(plugin)
    serverless.service.functions.api.cloudExtensions = false

    await plugin.hooks['before:package:compileFunctions']()

    expect(plugin.compiled.attachments.size).toBe(0)
  })

  it('shares its plan with the per-function roles', async () => {
    const plugin = createPlugin({
      cloudExtensions: { 'aws:parameterstore': { approve: ['read'] } },
      functions: { api: {} },
    })

    await compile(plugin)

    const resolved = getResolvedCloudExtensions(serverless)
    expect(resolved.attachments).toBe(plugin.compiled.attachments)
    expect(resolved.profiles).toBe(plugin.compiled.plan)
  })

  it('keeps the plan, the attachments and the roles for later steps', async () => {
    const plugin = createPlugin({
      cloudExtensions: {
        'aws:parameterstore': {
          approve: ['read'],
          iam: { role: { statements: [] } },
        },
      },
      functions: { api: {} },
    })

    await compile(plugin)

    expect(plugin.compiled.plan.map(({ name }) => name)).toEqual(['myapp-dev'])
    expect(plugin.compiled.attachments.get('api')).toEqual({
      mode: 'created',
      profile: plugin.compiled.plan[0],
    })
    expect(plugin.compiled.roles).toEqual([
      {
        logicalId: 'CloudExtensionsAwsParameterstoreRole',
        profile: plugin.compiled.plan[0],
        extensionId: 'aws:parameterstore',
        placeholder:
          template().Resources.CloudExtensionsAwsParameterstoreRole.Properties
            .AssumeRolePolicyDocument,
      },
    ])
  })

  describe('deploy function', () => {
    const parameterStore = { 'aws:parameterstore': { approve: ['read'] } }

    // The hook `serverless deploy function -f <name>` runs before it updates
    // the function's code and configuration
    const deployFunction = (plugin) =>
      plugin.hooks['before:deploy:function:deploy']()

    // The read that checks the function's profile exists
    const profileCheck = (profileIdentifier) => [
      'CloudExtensions',
      'listProfileEntries',
      { profileIdentifier, maxResults: 1 },
    ]

    // provider.request's error for AWS's answer to a profile it doesn't have
    const profileNotFound = (identifier) =>
      Object.assign(new Error('Resource cannot be found'), {
        code: 'AWS_CLOUD_EXTENSIONS_LIST_PROFILE_ENTRIES_RESOURCE_NOT_FOUND_EXCEPTION',
        providerError: {
          code: 'ResourceNotFoundException',
          statusCode: 404,
          identifier,
        },
      })

    // A profile the stack holds, as ListStackResources lists it
    const stackProfile = (logicalId) => ({
      LogicalResourceId: logicalId,
      PhysicalResourceId: `arn:aws:cloudextensions:us-east-1:123456789012:profiles/${logicalId.toLowerCase()}`,
      ResourceType: 'AWS::CloudExtensions::Profile',
    })

    // Answers as `answer` does, with no profile but those in `deployed`, and
    // a stack holding `stackResources` (pages), or throwing `stackError`
    const withProfiles =
      (
        deployed,
        error = profileNotFound,
        { stackResources = [[]], stackError } = {},
      ) =>
      async (service, method, params, options) => {
        if (method === 'listProfileEntries') {
          expect(options).toEqual({ sdkVersion: 3 })
          if (!deployed.includes(params.profileIdentifier)) {
            throw error(params.profileIdentifier)
          }
          return { items: [] }
        }
        if (service === 'CloudFormation' && method === 'listStackResources') {
          if (stackError) throw stackError
          expect(params.StackName).toBe('myapp-dev')
          const index = params.NextToken ? Number(params.NextToken) : 0
          return {
            StackResourceSummaries: stackResources[index],
            ...(index < stackResources.length - 1
              ? { NextToken: String(index + 1) }
              : {}),
          }
        }
        return answer(service, method, params)
      }

    it('stops before the function changes when its profile is not deployed', async () => {
      const plugin = createPlugin({
        cloudExtensions: parameterStore,
        functions: {
          recommendations: {
            cloudExtensions: { 'aws:secretsmanager': { approve: ['read'] } },
          },
        },
        options: { function: 'recommendations' },
      })
      provider.request = jest.fn(
        withProfiles(['myapp-dev'], profileNotFound, {
          stackResources: [[stackProfile('CloudExtensionsProfile')]],
        }),
      )

      await expect(deployFunction(plugin)).rejects.toThrow(
        expect.objectContaining({
          code: 'CLOUD_EXTENSIONS_PROFILE_NOT_DEPLOYED',
          message:
            'functions.recommendations.cloudExtensions now uses profile myapp-dev-recommendations, which isn\'t deployed yet. Run "serverless deploy": "deploy function" doesn\'t create profiles.',
        }),
      )
      expect(requests()).toContainEqual(
        profileCheck('myapp-dev-recommendations'),
      )
    })

    it('names the two-deploy recovery when the stack holds the profile but it no longer exists', async () => {
      const plugin = createPlugin({
        cloudExtensions: parameterStore,
        functions: {
          api: {},
          billing: {
            cloudExtensions: { 'aws:secretsmanager': { approve: ['read'] } },
          },
        },
        options: { function: 'billing' },
      })
      provider.request = jest.fn(
        withProfiles(['myapp-dev'], profileNotFound, {
          stackResources: [
            [stackProfile('CloudExtensionsProfile')],
            [
              {
                LogicalResourceId: 'ApiLambdaFunction',
                ResourceType: 'AWS::Lambda::Function',
              },
              stackProfile('CloudExtensionsBillingProfile'),
            ],
          ],
        }),
      )

      await expect(deployFunction(plugin)).rejects.toThrow(
        expect.objectContaining({
          code: 'CLOUD_EXTENSIONS_PROFILE_DELETED',
          message:
            'functions.billing.cloudExtensions uses profile myapp-dev-billing, which the stack created but which no longer exists, perhaps deleted outside the stack. "serverless deploy" alone doesn\'t recreate it: remove the extensions that use it and run "serverless deploy", then restore them and run "serverless deploy" again.',
        }),
      )
    })

    it('names "serverless deploy" when the stack is not readable', async () => {
      const plugin = createPlugin({
        cloudExtensions: parameterStore,
        functions: { api: {} },
        options: { function: 'api' },
      })
      provider.request = jest.fn(
        withProfiles([], profileNotFound, {
          stackError: Object.assign(new Error('Access denied'), {
            providerError: { code: 'AccessDenied', statusCode: 403 },
          }),
        }),
      )

      await expect(deployFunction(plugin)).rejects.toThrow(
        expect.objectContaining({
          code: 'CLOUD_EXTENSIONS_PROFILE_NOT_DEPLOYED',
        }),
      )
    })

    it('deploys when the profile check is refused', async () => {
      const plugin = createPlugin({
        cloudExtensions: parameterStore,
        functions: { api: {} },
        options: { function: 'api' },
      })
      provider.request = jest.fn(
        withProfiles([], () =>
          Object.assign(new Error('Access denied'), {
            providerError: { code: 'AccessDeniedException', statusCode: 403 },
          }),
        ),
      )

      await deployFunction(plugin)

      expect(functionConfig('api').environment).toEqual({
        AWS_CLOUDEXTENSIONS_PROFILE: 'myapp-dev',
      })
    })

    it('checks an existing profile the function attaches', async () => {
      const plugin = createPlugin({
        functions: {
          api: { cloudExtensions: { profile: 'platform-shared' } },
          worker: {},
        },
        options: { function: 'api' },
      })
      provider.request = jest.fn(withProfiles([]))

      await expect(deployFunction(plugin)).rejects.toThrow(
        expect.objectContaining({
          code: 'CLOUD_EXTENSIONS_ATTACHED_PROFILE_NOT_FOUND',
          message:
            "functions.api.cloudExtensions.profile names platform-shared, which doesn't exist in us-east-1. Create the profile first, or attach one that exists.",
        }),
      )
    })

    it("names the provider's profile when the function attaches it", async () => {
      const plugin = createPlugin({
        cloudExtensions: { profile: 'platform-shared' },
        functions: { api: {} },
        options: { function: 'api' },
      })
      provider.request = jest.fn(withProfiles([]))

      await expect(deployFunction(plugin)).rejects.toThrow(
        "provider.cloudExtensions.profile names platform-shared, which doesn't exist in us-east-1.",
      )
    })

    it('makes no check for a profile set with a CloudFormation intrinsic', async () => {
      const plugin = createPlugin({
        functions: {
          api: {
            image: 'repo@sha256:abc',
            cloudExtensions: {
              profile: { 'Fn::ImportValue': 'shared-profile' },
            },
          },
        },
        options: { function: 'api' },
      })

      await deployFunction(plugin)

      expect(provider.request).not.toHaveBeenCalled()
    })

    it('adds the layer and the variable to the deployed .zip function only', async () => {
      const plugin = createPlugin({
        cloudExtensions: parameterStore,
        functions: {
          api: {
            architecture: 'arm64',
            layers: ['arn:aws:lambda:us-east-1:123456789012:layer:own:1'],
            environment: { TABLE: 'items' },
          },
          worker: {},
        },
        options: { function: 'api' },
      })
      const before = structuredClone(template())

      await deployFunction(plugin)

      expect(requests()).toEqual([
        [
          'SSM',
          'getParameter',
          { Name: '/aws/service/aws-cloudextensions/lambda-layer-arm64' },
        ],
        profileCheck('myapp-dev'),
      ])
      expect(functionConfig('api')).toEqual({
        architecture: 'arm64',
        layers: [
          'arn:aws:lambda:us-east-1:123456789012:layer:own:1',
          LAYER_ARM,
        ],
        environment: {
          TABLE: 'items',
          AWS_CLOUDEXTENSIONS_PROFILE: 'myapp-dev',
        },
      })
      expect(functionConfig('worker')).toEqual({})
      expect(template()).toEqual(before)
    })

    it('sets only the variable on an image function and reads no layer', async () => {
      const plugin = createPlugin({
        cloudExtensions: parameterStore,
        functions: { api: { image: 'repo@sha256:abc' } },
        options: { function: 'api' },
      })

      await deployFunction(plugin)

      expect(requests()).toEqual([profileCheck('myapp-dev')])
      expect(functionConfig('api')).toEqual({
        image: 'repo@sha256:abc',
        environment: { AWS_CLOUDEXTENSIONS_PROFILE: 'myapp-dev' },
      })
    })

    it.each([
      [
        'sets cloudExtensions: false',
        {
          cloudExtensions: parameterStore,
          api: { cloudExtensions: false },
        },
      ],
      [
        'lists no extensions while another function does',
        {
          api: {},
          worker: { cloudExtensions: { 'aws:secretsmanager': {} } },
        },
      ],
      [
        'runs on Lambda@Edge',
        {
          cloudExtensions: parameterStore,
          api: { events: [{ cloudFront: { origin: 'https://example.com' } }] },
        },
      ],
    ])(
      'changes nothing and reads no layer when the function %s',
      async (_, { cloudExtensions, ...functions }) => {
        const plugin = createPlugin({
          cloudExtensions,
          functions: { worker: {}, ...functions },
          options: { function: 'api' },
        })
        const functionsBefore = structuredClone(serverless.service.functions)
        const before = structuredClone(template())

        await deployFunction(plugin)

        expect(provider.request).not.toHaveBeenCalled()
        expect(serverless.service.functions).toEqual(functionsBefore)
        expect(template()).toEqual(before)
      },
    )

    it('wires the extensions the configuration lists now, and leaves the profiles', async () => {
      const plugin = createPlugin({
        cloudExtensions: parameterStore,
        functions: { api: {} },
        options: { function: 'api' },
      })
      // The plan of an earlier run, before the function got its own set
      getResolvedCloudExtensions(serverless)
      Object.assign(serverless.service.functions.api, {
        architecture: 'arm64',
        cloudExtensions: { 'aws:secretsmanager': { approve: ['read'] } },
      })
      const before = structuredClone(template())

      await deployFunction(plugin)

      expect(requests()).toEqual([
        [
          'SSM',
          'getParameter',
          { Name: '/aws/service/aws-cloudextensions/lambda-layer-arm64' },
        ],
        profileCheck('myapp-dev-api'),
      ])
      expect(functionConfig('api').layers).toEqual([LAYER_ARM])
      expect(functionConfig('api').environment).toEqual({
        AWS_CLOUDEXTENSIONS_PROFILE: 'myapp-dev-api',
      })
      expect(template()).toEqual(before)
    })

    // The deployed function, as `deploy function` reads it before this hook
    const deployed = (configuration) => {
      serverless.service.provider.remoteFunctionData = {
        Configuration: { PackageType: 'Zip', ...configuration },
      }
    }
    const attachedBefore = {
      Environment: { Variables: { AWS_CLOUDEXTENSIONS_PROFILE: 'myapp-dev' } },
    }
    const customRole = 'arn:aws:iam::123456789012:role/own-role'

    it('keeps the configured architecture of a function named like an object member', async () => {
      const plugin = createPlugin({
        cloudExtensions: parameterStore,
        functions: { toString: { architecture: 'arm64' } },
        options: { function: 'toString' },
      })
      deployed({ ...attachedBefore })

      await deployFunction(plugin)

      expect(functionConfig('toString').layers).toEqual([LAYER_ARM])
    })

    it('adds the layer of the deployed architecture, which "deploy function" keeps', async () => {
      const plugin = createPlugin({
        cloudExtensions: parameterStore,
        functions: {
          api: {
            architecture: 'arm64',
            environment: { TABLE: 'items' },
          },
        },
        options: { function: 'api' },
      })
      deployed({ Architectures: ['x86_64'], ...attachedBefore })

      await deployFunction(plugin)

      expect(requests()).toEqual([
        [
          'SSM',
          'getParameter',
          { Name: '/aws/service/aws-cloudextensions/lambda-layer-x86_64' },
        ],
        profileCheck('myapp-dev'),
      ])
      expect(functionConfig('api')).toEqual({
        architecture: 'arm64',
        layers: [LAYER_X86],
        environment: {
          TABLE: 'items',
          AWS_CLOUDEXTENSIONS_PROFILE: 'myapp-dev',
        },
      })
    })

    it('adds the layer of the configured architecture when the deployed one is not reported', async () => {
      const plugin = createPlugin({
        cloudExtensions: parameterStore,
        functions: { api: { architecture: 'arm64' } },
        options: { function: 'api' },
      })
      deployed(attachedBefore)

      await deployFunction(plugin)

      expect(functionConfig('api').layers).toEqual([LAYER_ARM])
    })

    describe('a function that does not use Cloud Extensions yet', () => {
      it.each([
        ['the shared role', {}, {}],
        [
          'a role of its own from iam.role.statements',
          { iam: { role: { statements: [] } } },
          {},
        ],
        [
          'an image function on the shared role',
          { image: 'repo@sha256:abc' },
          {},
        ],
      ])(
        'stops before the function changes when it runs with %s',
        async (_, functionObject, providerConfig) => {
          Object.assign(serverless.service.provider, providerConfig)
          const plugin = createPlugin({
            cloudExtensions: { profile: 'platform-shared' },
            functions: { api: functionObject },
            options: { function: 'api' },
          })
          deployed({ Environment: { Variables: { TABLE: 'items' } } })

          await expect(deployFunction(plugin)).rejects.toThrow(
            expect.objectContaining({
              code: 'CLOUD_EXTENSIONS_FIRST_ATTACHMENT',
              message:
                'functions.api.cloudExtensions attaches the function to profile platform-shared for the first time. Run "serverless deploy", with which the function\'s role gets cloudextensions:SyncState.',
            }),
          )
        },
      )

      it('stops when the provider names a role the Framework creates', async () => {
        serverless.service.provider.iam = {
          role: { statements: [], name: 'own-name' },
        }
        const plugin = createPlugin({
          cloudExtensions: { profile: 'platform-shared' },
          functions: { api: {} },
          options: { function: 'api' },
        })
        deployed({})

        await expect(deployFunction(plugin)).rejects.toThrow(
          expect.objectContaining({
            code: 'CLOUD_EXTENSIONS_FIRST_ATTACHMENT',
          }),
        )
      })

      it.each([
        ['the provider', { iam: { role: customRole } }, {}],
        ['the function', {}, { role: customRole }],
        [
          'the function, as an intrinsic',
          {},
          { role: { 'Fn::ImportValue': 'own-role' } },
        ],
      ])(
        'deploys when %s names an existing role',
        async (_, providerConfig, functionObject) => {
          Object.assign(serverless.service.provider, providerConfig)
          const plugin = createPlugin({
            cloudExtensions: { profile: 'platform-shared' },
            functions: { api: functionObject },
            options: { function: 'api' },
          })
          provider.request = jest.fn(withProfiles(['platform-shared']))
          deployed({})

          await deployFunction(plugin)

          expect(functionConfig('api').layers).toEqual([LAYER_X86])
          expect(functionConfig('api').environment).toEqual({
            AWS_CLOUDEXTENSIONS_PROFILE: 'platform-shared',
          })
        },
      )

      it.each([
        [
          'the profile is',
          { profile: { 'Fn::ImportValue': 'shared-profile' } },
          {},
          'its profile',
        ],
        [
          'another variable is',
          { profile: 'platform-shared' },
          { QUEUE: { Ref: 'Queue' } },
          'profile platform-shared',
        ],
      ])(
        'stops on an existing role when %s a CloudFormation intrinsic, which "deploy function" leaves out with the whole environment',
        async (_, cloudExtensions, environment, profile) => {
          serverless.service.provider.iam = { role: customRole }
          serverless.service.provider.environment = environment
          const plugin = createPlugin({
            cloudExtensions,
            functions: { api: {} },
            options: { function: 'api' },
          })
          provider.request = jest.fn(withProfiles(['platform-shared']))
          deployed({})

          await expect(deployFunction(plugin)).rejects.toThrow(
            expect.objectContaining({
              code: 'CLOUD_EXTENSIONS_FIRST_ATTACHMENT',
              message: `functions.api.cloudExtensions attaches the function to ${profile} for the first time. Run "serverless deploy", with which the function gets AWS_CLOUDEXTENSIONS_PROFILE: its environment holds a CloudFormation intrinsic, which "deploy function" doesn't apply.`,
            }),
          )
        },
      )

      it('stops an image function on an existing role with an intrinsic in its environment', async () => {
        serverless.service.provider.iam = { role: customRole }
        const plugin = createPlugin({
          cloudExtensions: { profile: 'platform-shared' },
          functions: {
            api: {
              image: 'repo@sha256:abc',
              environment: { QUEUE: { Ref: 'Queue' } },
            },
          },
          options: { function: 'api' },
        })
        provider.request = jest.fn(withProfiles(['platform-shared']))
        deployed({ PackageType: 'Image' })

        await expect(deployFunction(plugin)).rejects.toThrow(
          expect.objectContaining({
            code: 'CLOUD_EXTENSIONS_FIRST_ATTACHMENT',
          }),
        )
      })
    })

    it('deploys a function that already uses Cloud Extensions on the shared role', async () => {
      const plugin = createPlugin({
        cloudExtensions: { profile: 'platform-shared' },
        functions: { api: { environment: { QUEUE: { Ref: 'Queue' } } } },
        options: { function: 'api' },
      })
      provider.request = jest.fn(withProfiles(['platform-shared']))
      deployed({
        Environment: {
          Variables: { AWS_CLOUDEXTENSIONS_PROFILE: 'platform-old' },
        },
      })

      await deployFunction(plugin)

      expect(functionConfig('api').environment).toEqual({
        QUEUE: { Ref: 'Queue' },
        AWS_CLOUDEXTENSIONS_PROFILE: 'platform-shared',
      })
    })

    it('stops at five layers before reading the layer', async () => {
      const plugin = createPlugin({
        cloudExtensions: parameterStore,
        functions: {
          api: {
            layers: [1, 2, 3, 4, 5].map(
              (n) => `arn:aws:lambda:us-east-1:123456789012:layer:own-${n}:1`,
            ),
          },
        },
        options: { function: 'api' },
      })

      await expect(deployFunction(plugin)).rejects.toThrow(
        expect.objectContaining({ code: 'CLOUD_EXTENSIONS_TOO_MANY_LAYERS' }),
      )
      expect(provider.request).not.toHaveBeenCalled()
    })
  })

  describe('trust', () => {
    const LAMBDA =
      'arn:${AWS::Partition}:lambda:${AWS::Region}:${AWS::AccountId}:function:'
    const IAM = 'arn:${AWS::Partition}:iam::${AWS::AccountId}:role'
    const withRole = {
      'aws:parameterstore': {
        approve: ['read'],
        iam: { role: { statements: [] } },
      },
    }

    // A service whose functions are compiled with their names, packaged
    // through resources.extensions and the trust step
    const packageService = async ({ cloudExtensions, extensions }) => {
      const plugin = createPlugin({
        cloudExtensions,
        functions: { api: {}, worker: {} },
      })
      template().Resources.IamRoleLambdaExecution.Properties.RoleName =
        'myapp-dev-us-east-1-lambdaRole'
      for (const name of ['api', 'worker']) {
        template().Resources[
          provider.naming.getLambdaLogicalId(name)
        ].Properties.FunctionName = `myapp-dev-${name}`
      }
      await compile(plugin)
      serverless.service.resources = { extensions }
      mergeCustomProviderResourcesMixin.mergeCustomProviderResources.call({
        serverless,
      })
      await plugin.hooks[
        'after:aws:package:finalize:mergeCustomProviderResources'
      ]()
      return plugin
    }

    const trust = () =>
      template().Resources.CloudExtensionsAwsParameterstoreRole.Properties
        .AssumeRolePolicyDocument

    it('trusts the functions by their final names, with the account it reads', async () => {
      await packageService({
        cloudExtensions: withRole,
        extensions: {
          ApiLambdaFunction: { Properties: { FunctionName: 'renamed-api' } },
        },
      })

      expect(requests()).toContainEqual(['STS', 'getCallerIdentity', {}])
      expect(trust()).toEqual({
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Principal: { AWS: '*' },
            Action: 'sts:AssumeRole',
            Condition: {
              StringEquals: {
                'aws:PrincipalAccount': { Ref: 'AWS::AccountId' },
              },
              ArnLike: {
                'lambda:SourceFunctionArn': [
                  { 'Fn::Sub': `${LAMBDA}renamed-api` },
                  { 'Fn::Sub': `${LAMBDA}myapp-dev-worker` },
                ],
              },
            },
          },
        ],
      })
    })

    it("trusts a function's overridden role", async () => {
      const longName = (name) => `myapp-dev-${name}-`.padEnd(64, 'x')
      const plugin = createPlugin({
        cloudExtensions: withRole,
        functions: Object.fromEntries(
          Array.from({ length: 40 }, (_, i) => [`f${i}`, {}]),
        ),
      })
      template().Resources.IamRoleLambdaExecution.Properties.RoleName =
        'myapp-dev-us-east-1-lambdaRole'
      for (let i = 0; i < 40; i++) {
        template().Resources[
          provider.naming.getLambdaLogicalId(`f${i}`)
        ].Properties.FunctionName = longName(`f${i}`)
      }
      await compile(plugin)
      serverless.service.resources = {
        extensions: {
          F0LambdaFunction: {
            Properties: { Role: 'arn:aws:iam::123456789012:role/team-reader' },
          },
        },
      }
      mergeCustomProviderResourcesMixin.mergeCustomProviderResources.call({
        serverless,
      })
      await plugin.hooks[
        'after:aws:package:finalize:mergeCustomProviderResources'
      ]()

      expect(trust().Statement[0].Condition.ArnLike).toEqual({
        'lambda:SourceFunctionArn': { 'Fn::Sub': `${LAMBDA}*` },
        'aws:PrincipalArn': [
          'arn:aws:iam::123456789012:role/team-reader',
          { 'Fn::Sub': `${IAM}/myapp-dev-us-east-1-lambdaRole` },
        ],
      })
    })

    it('keeps a trust policy set in resources.extensions', async () => {
      const own = {
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Principal: { AWS: 'arn:aws:iam::123456789012:root' },
            Action: 'sts:AssumeRole',
          },
        ],
      }

      await packageService({
        cloudExtensions: withRole,
        extensions: {
          CloudExtensionsAwsParameterstoreRole: {
            Properties: { AssumeRolePolicyDocument: own },
          },
        },
      })

      expect(trust()).toEqual(own)
      expect(requests()).not.toContainEqual(['STS', 'getCallerIdentity', {}])
    })

    it('leaves an existing role and reads no account', async () => {
      const role = 'arn:aws:iam::123456789012:role/platform-reader'

      await packageService({
        cloudExtensions: {
          'aws:parameterstore': { approve: ['read'], iam: { role } },
        },
      })

      const { Resources } = template()
      expect(
        Resources.CloudExtensionsAwsParameterstoreEntry.Properties
          .ExecutionRole,
      ).toBe(role)
      expect(
        Object.values(Resources).filter(
          ({ Type }) => Type === 'AWS::IAM::Role',
        ),
      ).toHaveLength(1)
      expect(requests()).not.toContainEqual(['STS', 'getCallerIdentity', {}])
    })

    it('does nothing for a service without Cloud Extensions', async () => {
      const plugin = createPlugin({ functions: { api: {} } })
      await compile(plugin)
      const before = structuredClone(template())

      await plugin.hooks[
        'after:aws:package:finalize:mergeCustomProviderResources'
      ]()

      expect(template()).toEqual(before)
      expect(provider.request).not.toHaveBeenCalled()
    })
  })

  describe('a release that no longer matches', () => {
    beforeEach(() => {
      provider.request = jest.fn(async (service, method, params) =>
        method === 'listExtensionVersions'
          ? { items: [] }
          : answer(service, method, params),
      )
    })

    it("names the provider's extension when the provider sets the version", async () => {
      const plugin = createPlugin({
        cloudExtensions: { 'aws:parameterstore': { version: '9.x' } },
        functions: {
          api: {},
          billing: {
            cloudExtensions: { 'aws:parameterstore': { settings: {} } },
          },
        },
      })

      await expect(compile(plugin)).rejects.toThrow(
        "Set provider.cloudExtensions['aws:parameterstore'].version to a released version",
      )
    })

    it("names the owner function's extension when the function sets the version", async () => {
      const plugin = createPlugin({
        cloudExtensions: { 'aws:parameterstore': { settings: {} } },
        functions: {
          billing: {
            cloudExtensions: { 'aws:parameterstore': { version: '9.x' } },
          },
        },
      })

      await expect(compile(plugin)).rejects.toThrow(
        "Set functions.billing.cloudExtensions['aws:parameterstore'].version to a released version",
      )
    })

    it('stops at package time for an entry that lists approve', async () => {
      const plugin = createPlugin({
        cloudExtensions: {
          'aws:parameterstore': { version: '9.x', approve: ['read'] },
        },
        functions: { api: {} },
      })

      await expect(compile(plugin)).rejects.toThrow(
        expect.objectContaining({
          code: 'CLOUD_EXTENSIONS_NO_MATCHING_RELEASE',
          message:
            "Cloud Extensions lists no release of aws:parameterstore that matches version 9.x. Set provider.cloudExtensions['aws:parameterstore'].version to a released version or a range that includes one.",
        }),
      )
      expect(template().Resources.CloudExtensionsProfile).toBeUndefined()
    })

    it('leaves a version set with an intrinsic to CloudFormation for an entry that lists approve', async () => {
      const plugin = createPlugin({
        cloudExtensions: {
          'aws:parameterstore': {
            version: { Ref: 'ExtensionVersion' },
            approve: ['read'],
          },
        },
        functions: { api: {} },
      })

      await compile(plugin)

      expect(
        requests().filter(([service]) => service === 'CloudExtensions'),
      ).toEqual([])
    })

    it("names the owner function's extension when only the function lists it", async () => {
      const plugin = createPlugin({
        functions: {
          billing: { cloudExtensions: { 'aws:secretsmanager': {} } },
        },
      })

      await expect(compile(plugin)).rejects.toThrow(
        "List the capabilities in functions.billing.cloudExtensions['aws:secretsmanager'].approve.",
      )
    })
  })

  describe('a version check that AWS refuses', () => {
    const refused = (code, statusCode) =>
      Object.assign(new Error(code), {
        providerError: { code, statusCode },
      })

    it.each([
      ['AccessDeniedException', 403],
      ['ThrottlingException', 400],
      ['InternalServerException', 500],
    ])(
      'is skipped for an entry that lists approve (%s)',
      async (code, statusCode) => {
        provider.request = jest.fn(async (service, method, params) => {
          if (method === 'listExtensionVersions') {
            throw refused(code, statusCode)
          }
          return answer(service, method, params)
        })
        const plugin = createPlugin({
          cloudExtensions: {
            'aws:parameterstore': { version: '1.x.x', approve: ['read'] },
          },
          functions: { api: {} },
        })

        await compile(plugin)

        expect(
          template().Resources.CloudExtensionsAwsParameterstoreEntry.Properties,
        ).toMatchObject({
          Approve: ['read'],
          VersionPolicy: {
            UpdateStrategy: 'AUTOMATIC',
            VersionSelector: '1.x.x',
          },
        })
      },
    )

    it('stops for an entry without approve, which needs the read', async () => {
      const error = refused('AccessDeniedException', 403)
      provider.request = jest.fn(async (service, method, params) => {
        if (method === 'listExtensionVersions') throw error
        return answer(service, method, params)
      })
      const plugin = createPlugin({
        cloudExtensions: { 'aws:parameterstore': { version: '1.x.x' } },
        functions: { api: {} },
      })

      await expect(compile(plugin)).rejects.toBe(error)
    })
  })

  describe('a version set with a CloudFormation intrinsic', () => {
    it.each([
      [
        'provider',
        { 'aws:parameterstore': { version: { Ref: 'ExtensionVersion' } } },
        { api: {} },
        "provider.cloudExtensions['aws:parameterstore']",
      ],
      [
        'function',
        { 'aws:parameterstore': {} },
        {
          api: {},
          billing: {
            cloudExtensions: {
              'aws:parameterstore': { version: { Ref: 'ExtensionVersion' } },
            },
          },
        },
        "functions.billing.cloudExtensions['aws:parameterstore']",
      ],
    ])(
      'stops at %s level without approve, before any Cloud Extensions request',
      async (_, cloudExtensions, functions, path) => {
        const plugin = createPlugin({ cloudExtensions, functions })

        await expect(compile(plugin)).rejects.toThrow(
          expect.objectContaining({
            code: 'CLOUD_EXTENSIONS_INTRINSIC_VERSION',
            message: `${path}.version is set with a CloudFormation intrinsic, so the Framework can't read at package time which capabilities that version requires. List them in ${path}.approve, or set the version as a string.`,
          }),
        )
        expect(
          requests().filter(([service]) => service === 'CloudExtensions'),
        ).toEqual([])
      },
    )
  })

  describe('info', () => {
    it('shows no section, and finishes, when reading the versions throws', async () => {
      const plugin = createPlugin({
        cloudExtensions: { 'aws:parameterstore': {} },
        functions: { api: {} },
      })
      jest
        .spyOn(provider.naming, 'getCloudExtensionsProfileLogicalId')
        .mockImplementation(() => {
          throw new Error('unexpected')
        })
      serverless.serviceOutputs = new Map()

      await expect(
        plugin.hooks['after:aws:info:gatherData'](),
      ).resolves.toBeUndefined()
      plugin.hooks['after:aws:info:displayLayers']()

      expect(serverless.serviceOutputs.has('cloud extensions')).toBe(false)
    })
  })

  // Runs the plugin's hooks around the real function compiler, as `package`
  // does, and returns the logical ID of the api function's Lambda version
  describe("the function's Lambda version", () => {
    const versionLogicalId = async ({
      cloudExtensions,
      layerArn = LAYER_X86,
    }) => {
      fs.writeFileSync(path.join(tempDir, 'service.zip'), 'code')
      serverless.service.package = {
        path: tempDir,
        artifact: 'service.zip',
        artifactDirectoryName: 'serverless/myapp/dev/1',
      }
      serverless.service.provider.compiledCloudFormationTemplate = {
        Resources: { IamRoleLambdaExecution: sharedRole() },
        Outputs: {},
      }
      serverless.service.provider.cloudExtensions = cloudExtensions
      serverless.service.functions = {
        api: { handler: 'api.handler', name: 'myapp-dev-api' },
      }
      provider.request = jest.fn(async (service, method, params) =>
        service === 'SSM'
          ? { Parameter: { Value: layerArn } }
          : answer(service, method, params),
      )
      const plugin = new AwsCloudExtensions(serverless, {})
      const compiler = new AwsCompileFunctions(serverless, {})

      await plugin.hooks['before:package:compileFunctions']()
      await compiler.compileFunctions()
      await plugin.hooks['after:package:compileFunctions']()

      const { Resources } = template()
      expect(Resources.ApiLambdaFunction.Properties.Layers).toEqual(
        cloudExtensions ? [layerArn] : undefined,
      )
      return Object.keys(Resources).find(
        (logicalId) => Resources[logicalId].Type === 'AWS::Lambda::Version',
      )
    }

    const parameterStore = { 'aws:parameterstore': { approve: ['read'] } }

    it('changes when the function starts using Cloud Extensions', async () => {
      const without = await versionLogicalId({})
      const withExtensions = await versionLogicalId({
        cloudExtensions: parameterStore,
      })

      expect(without).toMatch(/^ApiLambdaVersion/)
      expect(withExtensions).toMatch(/^ApiLambdaVersion/)
      expect(withExtensions).not.toBe(without)
    })

    it('changes with a new runtime layer version', async () => {
      const before = await versionLogicalId({ cloudExtensions: parameterStore })
      const after = await versionLogicalId({
        cloudExtensions: parameterStore,
        layerArn: LAYER_X86.replace(/:3$/, ':4'),
      })

      expect(after).not.toBe(before)
    })

    it('changes with the profile the function attaches', async () => {
      const before = await versionLogicalId({
        cloudExtensions: { profile: 'platform-shared' },
      })
      const after = await versionLogicalId({
        cloudExtensions: { profile: 'platform-other' },
      })

      expect(after).not.toBe(before)
    })

    it('stays the same when nothing changes', async () => {
      expect(await versionLogicalId({ cloudExtensions: parameterStore })).toBe(
        await versionLogicalId({ cloudExtensions: parameterStore }),
      )
    })
  })
})
