import { describe, expect, it } from '@jest/globals'
import { ServerlessError } from '@serverless/util'
import {
  allowSharedRoleSync,
  approvalsKey,
  attachLayer,
  compileCloudExtensions,
  runtimeLayerArchitecture,
  versionPolicy,
  wireFunctionConfig,
} from '../../../../../../lib/plugins/aws/cloud-extensions/compile.js'
import { resolveCloudExtensions } from '../../../../../../lib/plugins/aws/cloud-extensions/resolve.js'
import naming from '../../../../../../lib/plugins/aws/lib/naming.js'

// An unexpected plan or template stops with a ServerlessError, which prints
// without a stack trace
const expectInternalError = (run) => {
  let error
  try {
    run()
  } catch (caught) {
    error = caught
  }
  expect(error).toBeInstanceOf(ServerlessError)
  expect(error.code).toBe('CLOUD_EXTENSIONS_INTERNAL_ERROR')
}

const LAYER_X86 =
  'arn:aws:lambda:us-east-1:123456789012:layer:CloudExtensions-x86_64:3'
const LAYER_ARM =
  'arn:aws:lambda:us-east-1:123456789012:layer:CloudExtensions-arm64:3'
const LAYER_ARNS = { x86_64: LAYER_X86, arm64: LAYER_ARM }

const SYNC_STATE = {
  Effect: 'Allow',
  Action: ['cloudextensions:SyncState'],
  Resource: ['*'],
}

const parameterStoreStatements = [
  {
    Effect: 'Allow',
    Action: ['ssm:GetParameter', 'ssm:GetParameters'],
    Resource: 'arn:aws:ssm:us-east-1:123456789012:parameter/myapp/*',
  },
]

const secretsManagerStatements = [
  {
    Effect: 'Allow',
    Action: 'secretsmanager:GetSecretValue',
    Resource: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:billing/*',
  },
]

// A serverless.yml that uses every merge rule: five functions, three profiles
const everyRuleExample = () => ({
  service: 'myapp',
  stage: 'dev',
  provider: {
    name: 'aws',
    cloudExtensions: {
      'aws:parameterstore': {
        version: '1.x.x',
        iam: { role: { statements: parameterStoreStatements } },
      },
    },
  },
  functions: {
    api: { handler: 'api.handler' },
    billing: {
      handler: 'billing.handler',
      cloudExtensions: {
        'aws:secretsmanager': {
          approve: ['secretsmanager'],
          settings: { security: { ssrfToken: 'token-value' } },
          iam: { role: { statements: secretsManagerStatements } },
        },
      },
    },
    legacy: {
      handler: 'legacy.handler',
      cloudExtensions: { 'aws:parameterstore': { version: '1.0.0' } },
    },
    report: {
      handler: 'report.handler',
      cloudExtensions: { profile: 'platform-shared' },
    },
    nightly: { handler: 'nightly.handler', cloudExtensions: false },
  },
})

const EVERY_RULE_APPROVALS = new Map([
  [approvalsKey('aws:parameterstore', '1.x.x'), ['parameterStoreRead']],
  [approvalsKey('aws:parameterstore', '1.0.0'), ['parameterStoreRead']],
])

// A service whose provider lists the given extensions
const withProvider = (cloudExtensions, functions = { api: {} }) => ({
  service: 'myapp',
  stage: 'dev',
  provider: { name: 'aws', cloudExtensions },
  functions,
})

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
        PolicyDocument: {
          Version: '2012-10-17',
          Statement: [
            {
              Effect: 'Allow',
              Action: ['logs:CreateLogStream', 'logs:CreateLogGroup'],
              Resource: ['*'],
            },
          ],
        },
      },
    ],
  },
})

/**
 * A compiled template with the shared role and one function resource per
 * function of `config`
 * @param {object} config
 * @param {object} [overrides] - extra Lambda properties or resource fields by
 *   function name: `{ properties, resource }`
 */
const templateFor = (config, overrides = {}) => ({
  Resources: {
    IamRoleLambdaExecution: sharedRole(),
    ...Object.fromEntries(
      Object.keys(config.functions).map((name) => [
        naming.getLambdaLogicalId(name),
        {
          ...lambdaResource(overrides[name]?.properties),
          ...overrides[name]?.resource,
        },
      ]),
    ),
  },
  Outputs: {},
})

const compile = (
  config,
  { template = templateFor(config), approvals = new Map() } = {},
) => {
  const { attachments, profiles } = resolveCloudExtensions(config)
  const result = compileCloudExtensions({
    template,
    service: config.service,
    stage: config.stage,
    plan: profiles,
    attachments,
    naming,
    approvals,
  })
  // As the plugin does on the final template
  allowSharedRoleSync({
    template,
    functionNames: attachments.keys(),
    naming,
  })
  return { template, result, profiles, attachments }
}

/**
 * Wires the configuration of each function `config` attaches, as the plugin
 * does before the functions compile.
 * @returns {object} `config`, changed
 */
const wire = (config, layerArns = LAYER_ARNS) => {
  const { attachments } = resolveCloudExtensions(config)
  for (const [functionName, attachment] of attachments) {
    wireFunctionConfig({
      functionName,
      functionObject: config.functions[functionName],
      providerConfig: config.provider,
      profileName:
        attachment.mode === 'created'
          ? attachment.profile.name
          : attachment.profileName,
      layerArns,
    })
  }
  return config
}

const catchError = (run) => {
  try {
    run()
  } catch (error) {
    return error
  }
  return undefined
}

const fn = (template, name) =>
  template.Resources[naming.getLambdaLogicalId(name)]

const typesOf = (template) =>
  Object.fromEntries(
    Object.entries(template.Resources)
      .map(([logicalId, resource]) => [logicalId, resource.Type])
      .sort(([a], [b]) => a.localeCompare(b)),
  )

describe('test/unit/lib/plugins/aws/cloud-extensions/compile.test.js', () => {
  describe('the five-function example', () => {
    const compiled = () =>
      compile(everyRuleExample(), { approvals: EVERY_RULE_APPROVALS })

    it('adds three profiles, their entries and one role per entry with iam', () => {
      const { template } = compiled()

      expect(typesOf(template)).toEqual({
        ApiLambdaFunction: 'AWS::Lambda::Function',
        BillingLambdaFunction: 'AWS::Lambda::Function',
        CloudExtensionsAwsParameterstoreEntry:
          'AWS::CloudExtensions::ProfileEntry',
        CloudExtensionsAwsParameterstoreRole: 'AWS::IAM::Role',
        CloudExtensionsBillingAwsParameterstoreEntry:
          'AWS::CloudExtensions::ProfileEntry',
        CloudExtensionsBillingAwsParameterstoreRole: 'AWS::IAM::Role',
        CloudExtensionsBillingAwsSecretsmanagerEntry:
          'AWS::CloudExtensions::ProfileEntry',
        CloudExtensionsBillingAwsSecretsmanagerRole: 'AWS::IAM::Role',
        CloudExtensionsBillingProfile: 'AWS::CloudExtensions::Profile',
        CloudExtensionsLegacyAwsParameterstoreEntry:
          'AWS::CloudExtensions::ProfileEntry',
        CloudExtensionsLegacyAwsParameterstoreRole: 'AWS::IAM::Role',
        CloudExtensionsLegacyProfile: 'AWS::CloudExtensions::Profile',
        CloudExtensionsProfile: 'AWS::CloudExtensions::Profile',
        IamRoleLambdaExecution: 'AWS::IAM::Role',
        LegacyLambdaFunction: 'AWS::Lambda::Function',
        NightlyLambdaFunction: 'AWS::Lambda::Function',
        ReportLambdaFunction: 'AWS::Lambda::Function',
      })
    })

    it('names and describes each profile, with no other properties', () => {
      const { template } = compiled()

      expect(template.Resources.CloudExtensionsProfile.Properties).toEqual({
        Name: 'myapp-dev',
        Description: 'Managed by Serverless Framework for myapp-dev: api',
      })
      expect(
        template.Resources.CloudExtensionsBillingProfile.Properties,
      ).toEqual({
        Name: 'myapp-dev-billing',
        Description: 'Managed by Serverless Framework for myapp-dev: billing',
      })
    })

    it('writes each entry from its merged settings', () => {
      const { template } = compiled()
      const { Resources } = template

      expect(
        Resources.CloudExtensionsAwsParameterstoreEntry.Properties,
      ).toEqual({
        ProfileId: { 'Fn::GetAtt': ['CloudExtensionsProfile', 'Id'] },
        ExtensionId: 'aws:parameterstore',
        VersionPolicy: {
          UpdateStrategy: 'AUTOMATIC',
          VersionSelector: '1.x.x',
        },
        Approve: ['parameterStoreRead'],
        ExecutionRole: {
          'Fn::GetAtt': ['CloudExtensionsAwsParameterstoreRole', 'Arn'],
        },
      })
      expect(
        Resources.CloudExtensionsBillingAwsSecretsmanagerEntry.Properties,
      ).toEqual({
        ProfileId: { 'Fn::GetAtt': ['CloudExtensionsBillingProfile', 'Id'] },
        ExtensionId: 'aws:secretsmanager',
        Approve: ['secretsmanager'],
        Settings: { security: { ssrfToken: 'token-value' } },
        ExecutionRole: {
          'Fn::GetAtt': ['CloudExtensionsBillingAwsSecretsmanagerRole', 'Arn'],
        },
      })
      expect(
        Resources.CloudExtensionsLegacyAwsParameterstoreEntry.Properties
          .VersionPolicy,
      ).toEqual({ UpdateStrategy: 'MANUAL', VersionSelector: '1.0.0' })
    })

    it('writes each role with its statements and a placeholder trust policy', () => {
      const { template, result } = compiled()
      const role = template.Resources.CloudExtensionsAwsParameterstoreRole

      expect(role.Properties).toEqual({
        Path: '/',
        AssumeRolePolicyDocument: expect.any(Object),
        Policies: [
          {
            PolicyName: 'myapp-dev-parameterstore',
            PolicyDocument: {
              Version: '2012-10-17',
              Statement: parameterStoreStatements,
            },
          },
        ],
      })
      const entry = result.roles.find(
        ({ logicalId }) => logicalId === 'CloudExtensionsAwsParameterstoreRole',
      )
      expect(role.Properties.AssumeRolePolicyDocument).toBe(entry.placeholder)
    })

    it('returns every role it wrote, with its profile and extension', () => {
      const { result, profiles } = compiled()

      expect(
        result.roles.map(({ logicalId, profile, extensionId }) => ({
          logicalId,
          profile: profile.name,
          extensionId,
        })),
      ).toEqual([
        {
          logicalId: 'CloudExtensionsAwsParameterstoreRole',
          profile: 'myapp-dev',
          extensionId: 'aws:parameterstore',
        },
        {
          logicalId: 'CloudExtensionsBillingAwsParameterstoreRole',
          profile: 'myapp-dev-billing',
          extensionId: 'aws:parameterstore',
        },
        {
          logicalId: 'CloudExtensionsBillingAwsSecretsmanagerRole',
          profile: 'myapp-dev-billing',
          extensionId: 'aws:secretsmanager',
        },
        {
          logicalId: 'CloudExtensionsLegacyAwsParameterstoreRole',
          profile: 'myapp-dev-legacy',
          extensionId: 'aws:parameterstore',
        },
      ])
      expect(result.roles[0].profile).toBe(profiles[0])
    })

    it('makes each function depend on its profile entries', () => {
      const { template } = compiled()

      expect(fn(template, 'api').DependsOn).toEqual([
        'CloudExtensionsAwsParameterstoreEntry',
      ])
      expect(fn(template, 'billing').DependsOn).toEqual([
        'CloudExtensionsBillingAwsParameterstoreEntry',
        'CloudExtensionsBillingAwsSecretsmanagerEntry',
      ])
    })

    it('writes the layer and the profile name into each function configuration', () => {
      const { functions } = wire(everyRuleExample())

      expect(
        Object.fromEntries(
          Object.entries(functions).map(([name, { layers, environment }]) => [
            name,
            { layers, environment },
          ]),
        ),
      ).toEqual({
        api: {
          layers: [LAYER_X86],
          environment: { AWS_CLOUDEXTENSIONS_PROFILE: 'myapp-dev' },
        },
        billing: {
          layers: [LAYER_X86],
          environment: { AWS_CLOUDEXTENSIONS_PROFILE: 'myapp-dev-billing' },
        },
        legacy: {
          layers: [LAYER_X86],
          environment: { AWS_CLOUDEXTENSIONS_PROFILE: 'myapp-dev-legacy' },
        },
        report: {
          layers: [LAYER_X86],
          environment: { AWS_CLOUDEXTENSIONS_PROFILE: 'platform-shared' },
        },
        nightly: { layers: undefined, environment: undefined },
      })
    })

    it('leaves a function with cloudExtensions: false untouched', () => {
      const { template } = compiled()

      expect(fn(template, 'nightly')).toEqual(lambdaResource())
    })

    it('adds no resource or dependency for an attached profile', () => {
      const { template } = compiled()

      expect(fn(template, 'report')).toEqual(lambdaResource())
    })
  })

  describe('version policy', () => {
    it.each([
      ['1.x.x', 'AUTOMATIC'],
      ['1.2.x', 'AUTOMATIC'],
      ['1.X', 'AUTOMATIC'],
      ['1.*', 'AUTOMATIC'],
      ['1', 'AUTOMATIC'],
      ['1.2', 'AUTOMATIC'],
      ['1.2.3', 'MANUAL'],
      ['10.0.12', 'MANUAL'],
    ])('maps %s to %s', (version, UpdateStrategy) => {
      expect(versionPolicy(version)).toEqual({
        UpdateStrategy,
        VersionSelector: version,
      })
    })

    it('sends no policy when version is omitted', () => {
      const { template } = compile(withProvider({ 'aws:parameterstore': {} }), {
        approvals: new Map([
          [approvalsKey('aws:parameterstore'), ['parameterStoreRead']],
        ]),
      })

      expect(
        template.Resources.CloudExtensionsAwsParameterstoreEntry.Properties,
      ).toEqual({
        ProfileId: { 'Fn::GetAtt': ['CloudExtensionsProfile', 'Id'] },
        ExtensionId: 'aws:parameterstore',
        Approve: ['parameterStoreRead'],
      })
    })
  })

  describe('approvals', () => {
    it('approves what the resolver read when approve is omitted', () => {
      const { template } = compile(
        withProvider({ 'aws:parameterstore': { version: '1.x' } }),
        {
          approvals: new Map([
            [approvalsKey('aws:parameterstore', '1.x'), ['a', 'b']],
          ]),
        },
      )

      expect(
        template.Resources.CloudExtensionsAwsParameterstoreEntry.Properties
          .Approve,
      ).toEqual(['a', 'b'])
    })

    it('approves exactly the listed capabilities, in their order', () => {
      const { template } = compile(
        withProvider({ 'aws:parameterstore': { approve: ['z', 'a'] } }),
      )

      expect(
        template.Resources.CloudExtensionsAwsParameterstoreEntry.Properties
          .Approve,
      ).toEqual(['z', 'a'])
    })

    it('keys approvals by extension ID and version', () => {
      expect(approvalsKey('aws:parameterstore', '1.x.x')).toBe(
        'aws:parameterstore@1.x.x',
      )
      expect(approvalsKey('aws:parameterstore')).toBe('aws:parameterstore@')
    })
  })

  describe('extension roles', () => {
    const compileRole = (role) =>
      compile(
        withProvider({
          'aws:parameterstore': {
            approve: ['parameterStoreRead'],
            iam: { role },
          },
        }),
      )

    it.each([
      [
        'an ARN',
        'arn:aws:iam::123456789012:role/shared-reader',
        'arn:aws:iam::123456789012:role/shared-reader',
      ],
      [
        'a logical role name',
        'ReaderRole',
        { 'Fn::GetAtt': ['ReaderRole', 'Arn'] },
      ],
      [
        'Fn::GetAtt',
        { 'Fn::GetAtt': ['ReaderRole', 'Arn'] },
        { 'Fn::GetAtt': ['ReaderRole', 'Arn'] },
      ],
      [
        'Fn::ImportValue',
        { 'Fn::ImportValue': 'shared-reader-arn' },
        { 'Fn::ImportValue': 'shared-reader-arn' },
      ],
      [
        'Fn::Sub',
        {
          'Fn::Sub': 'arn:${AWS::Partition}:iam::${AWS::AccountId}:role/reader',
        },
        {
          'Fn::Sub': 'arn:${AWS::Partition}:iam::${AWS::AccountId}:role/reader',
        },
      ],
    ])('uses an existing role given as %s, creating none', (_, role, arn) => {
      const { template, result } = compileRole(role)

      expect(
        template.Resources.CloudExtensionsAwsParameterstoreEntry.Properties
          .ExecutionRole,
      ).toEqual(arn)
      expect(template.Resources.CloudExtensionsAwsParameterstoreRole).toBe(
        undefined,
      )
      expect(result.roles).toEqual([])
    })

    it('writes every field of a role object', () => {
      const { template } = compileRole({
        name: 'myapp-reader',
        path: '/extensions/',
        statements: parameterStoreStatements,
        managedPolicies: ['arn:aws:iam::aws:policy/ReadOnlyAccess'],
        permissionsBoundary: 'arn:aws:iam::123456789012:policy/boundary',
        tags: { team: 'platform', cost: { Ref: 'CostCenter' } },
      })

      expect(
        template.Resources.CloudExtensionsAwsParameterstoreRole.Properties,
      ).toEqual({
        Path: '/extensions/',
        RoleName: 'myapp-reader',
        AssumeRolePolicyDocument: expect.any(Object),
        ManagedPolicyArns: ['arn:aws:iam::aws:policy/ReadOnlyAccess'],
        PermissionsBoundary: 'arn:aws:iam::123456789012:policy/boundary',
        // The resolved set sorts keys at every depth
        Tags: [
          { Key: 'cost', Value: { Ref: 'CostCenter' } },
          { Key: 'team', Value: 'platform' },
        ],
        Policies: [
          {
            PolicyName: 'myapp-dev-parameterstore',
            PolicyDocument: {
              Version: '2012-10-17',
              Statement: parameterStoreStatements,
            },
          },
        ],
      })
    })

    it('writes a role without statements with no inline policy', () => {
      const { template } = compileRole({
        managedPolicies: ['arn:aws:iam::aws:policy/ReadOnlyAccess'],
      })

      expect(
        template.Resources.CloudExtensionsAwsParameterstoreRole.Properties,
      ).toEqual({
        Path: '/',
        AssumeRolePolicyDocument: expect.any(Object),
        ManagedPolicyArns: ['arn:aws:iam::aws:policy/ReadOnlyAccess'],
      })
    })

    it('writes a separate placeholder for each role', () => {
      const { result } = compile(everyRuleExample(), {
        approvals: EVERY_RULE_APPROVALS,
      })

      expect(new Set(result.roles.map((role) => role.placeholder)).size).toBe(4)
    })

    it('sets no ExecutionRole and creates no role without iam', () => {
      const { template, result } = compile(
        withProvider({
          'aws:parameterstore': { approve: ['parameterStoreRead'] },
        }),
      )

      expect(
        template.Resources.CloudExtensionsAwsParameterstoreEntry.Properties,
      ).not.toHaveProperty('ExecutionRole')
      expect(result.roles).toEqual([])
    })
  })

  describe('function configuration', () => {
    const parameterStore = { 'aws:parameterstore': { approve: ['read'] } }

    it('adds the layer for each architecture in use', () => {
      const { functions } = wire(
        withProvider(parameterStore, {
          arm: { architecture: 'arm64' },
          intel: { architecture: 'x86_64' },
          unset: {},
        }),
      )

      expect(functions.arm.layers).toEqual([LAYER_ARM])
      expect(functions.intel.layers).toEqual([LAYER_X86])
      expect(functions.unset.layers).toEqual([LAYER_X86])
    })

    it("follows the provider's architecture", () => {
      const config = withProvider(parameterStore, {
        api: {},
        intel: { architecture: 'x86_64' },
      })
      config.provider.architecture = 'arm64'

      const { functions } = wire(config)

      expect(functions.api.layers).toEqual([LAYER_ARM])
      expect(functions.intel.layers).toEqual([LAYER_X86])
    })

    it("appends the layer to a new copy of the function's own layers", () => {
      const own = [{ Ref: 'CommonLambdaLayer' }]
      const config = withProvider(parameterStore, { api: { layers: own } })

      const { functions } = wire(config)

      expect(functions.api.layers).toEqual([...own, LAYER_X86])
      expect(functions.api.layers).not.toBe(own)
      expect(own).toHaveLength(1)
    })

    it("starts from the provider's layers, leaving them as they are", () => {
      const providerLayers = [
        'arn:aws:lambda:us-east-1:123456789012:layer:own:1',
      ]
      const config = withProvider(parameterStore, { api: {}, worker: {} })
      config.provider.layers = providerLayers

      const { functions } = wire(config)

      expect(functions.api.layers).toEqual([...providerLayers, LAYER_X86])
      expect(functions.worker.layers).toEqual([...providerLayers, LAYER_X86])
      expect(functions.api.layers).not.toBe(functions.worker.layers)
      expect(providerLayers).toHaveLength(1)
    })

    it('keeps a runtime layer the function already lists', () => {
      const pinned =
        'arn:aws:lambda:us-east-1:123456789012:layer:CloudExtensions-x86_64:1'
      const own = [pinned]
      const { functions } = wire(
        withProvider(parameterStore, { api: { layers: own } }),
      )

      expect(functions.api.layers).toBe(own)
      expect(
        runtimeLayerArchitecture({
          functionName: 'api',
          functionObject: { layers: own },
          providerConfig: {},
        }),
      ).toBe(null)
    })

    it('keeps an arm64 runtime layer an arm64 function already lists', () => {
      const own = [
        'arn:aws:lambda:us-east-1:123456789012:layer:CloudExtensions-arm64:1',
      ]
      const { functions } = wire(
        withProvider(parameterStore, {
          api: { architecture: 'arm64', layers: own },
        }),
      )

      expect(functions.api.layers).toBe(own)
    })

    it.each([
      [
        'its own',
        (config, layers) => (config.functions.api.layers = layers),
        'functions.api.layers',
      ],
      [
        "the provider's",
        (config, layers) => (config.provider.layers = layers),
        'provider.layers',
      ],
    ])(
      'stops at a runtime layer for another architecture in %s layers',
      (_, set, path) => {
        const config = withProvider(parameterStore, {
          api: { architecture: 'arm64' },
        })
        set(config, [
          'arn:aws:lambda:us-east-1:123456789012:layer:CloudExtensions-x86_64:1',
        ])

        const error = catchError(() =>
          runtimeLayerArchitecture({
            functionName: 'api',
            functionObject: config.functions.api,
            providerConfig: config.provider,
          }),
        )

        expect(error).toBeInstanceOf(ServerlessError)
        expect(error.code).toBe('CLOUD_EXTENSIONS_RUNTIME_LAYER_ARCHITECTURE')
        expect(error.message).toBe(
          `functions.api runs on arm64, but ${path} lists the Cloud Extensions runtime layer for x86_64. List the arm64 runtime layer in functions.api.layers, or remove the x86_64 one to have the Framework add the layer for arm64.`,
        )
        expect(catchError(() => wire(config))).toEqual(error)
      },
    )

    it("stops at an x86_64 function under the provider's arm64 runtime layer", () => {
      const config = withProvider(parameterStore, {
        api: {},
        intel: { architecture: 'x86_64' },
      })
      config.provider.architecture = 'arm64'
      config.provider.layers = [LAYER_ARM]

      const error = catchError(() => wire(config))

      expect(error.code).toBe('CLOUD_EXTENSIONS_RUNTIME_LAYER_ARCHITECTURE')
      expect(error.message).toMatch(/^functions\.intel runs on x86_64, /)
    })

    it('stops at runtime layers for both architectures', () => {
      const config = withProvider(parameterStore, {
        api: { architecture: 'arm64', layers: [LAYER_ARM, LAYER_X86] },
      })

      const error = catchError(() => wire(config))

      expect(error.code).toBe('CLOUD_EXTENSIONS_RUNTIME_LAYER_ARCHITECTURE')
      expect(error.message).toMatch(
        /^functions\.api runs on arm64, but functions\.api\.layers lists the Cloud Extensions runtime layer for x86_64\./,
      )
    })

    it.each([
      ['its own', (config, layers) => (config.functions.api.layers = layers)],
      ["the provider's", (config, layers) => (config.provider.layers = layers)],
    ])('stops at a function that already has five layers, %s', (_, set) => {
      const layers = [1, 2, 3, 4, 5].map(
        (n) => `arn:aws:lambda:us-east-1:123456789012:layer:own-${n}:1`,
      )
      const config = withProvider(parameterStore)
      set(config, layers)

      const error = catchError(() =>
        runtimeLayerArchitecture({
          functionName: 'api',
          functionObject: config.functions.api,
          providerConfig: config.provider,
        }),
      )

      expect(error).toBeInstanceOf(ServerlessError)
      expect(error.code).toBe('CLOUD_EXTENSIONS_TOO_MANY_LAYERS')
      expect(error.message).toBe(
        'functions.api has 5 layers, the Lambda limit, and Cloud Extensions adds its runtime as a layer. Remove a layer or set functions.api.cloudExtensions: false.',
      )
      expect(catchError(() => wire(config))).toEqual(error)
    })

    it('gives an image function everything but the layer, sharing the set of a .zip function', () => {
      const config = withProvider(parameterStore, {
        image: {
          image: '123456789012.dkr.ecr.us-east-1.amazonaws.com/app@sha256:abc',
        },
        zip: {},
      })
      const { profiles } = resolveCloudExtensions(config)
      wire(config)
      const { template } = compile(config)

      expect(profiles).toHaveLength(1)
      expect(
        runtimeLayerArchitecture({
          functionName: 'image',
          functionObject: config.functions.image,
          providerConfig: config.provider,
        }),
      ).toBe(null)
      expect(config.functions.image).not.toHaveProperty('layers')
      expect(config.functions.zip.layers).toEqual([LAYER_X86])
      for (const name of ['image', 'zip']) {
        expect(config.functions[name].environment).toEqual({
          AWS_CLOUDEXTENSIONS_PROFILE: 'myapp-dev',
        })
        expect(fn(template, name).DependsOn).toEqual([
          'CloudExtensionsAwsParameterstoreEntry',
        ])
      }
    })

    it('writes the variable into a new copy of the environment', () => {
      const environment = { TABLE: 'orders' }
      const providerEnvironment = { STAGE: 'dev' }
      const config = withProvider(parameterStore, { api: { environment } })
      config.provider.environment = providerEnvironment

      const { functions } = wire(config)

      expect(functions.api.environment).toEqual({
        TABLE: 'orders',
        AWS_CLOUDEXTENSIONS_PROFILE: 'myapp-dev',
      })
      expect(environment).toEqual({ TABLE: 'orders' })
      expect(providerEnvironment).toEqual({ STAGE: 'dev' })
    })

    it('writes an attached intrinsic profile as written', () => {
      const profile = { 'Fn::ImportValue': 'shared-profile-name' }
      const config = withProvider({ profile })
      wire(config)
      const { template } = compile(config)

      expect(config.functions.api.environment).toEqual({
        AWS_CLOUDEXTENSIONS_PROFILE: profile,
      })
      expect(fn(template, 'api')).not.toHaveProperty('DependsOn')
    })
  })

  describe('function dependencies', () => {
    const parameterStore = { 'aws:parameterstore': { approve: ['read'] } }

    it.each([
      ['a string', 'ApiLogGroup', ['ApiLogGroup']],
      ['a list', ['ApiLogGroup', 'Queue'], ['ApiLogGroup', 'Queue']],
    ])('keeps DependsOn given as %s', (_, dependsOn, kept) => {
      const config = withProvider(parameterStore)
      const { template } = compile(config, {
        template: templateFor(config, {
          api: { resource: { DependsOn: dependsOn } },
        }),
      })

      expect(fn(template, 'api').DependsOn).toEqual([
        ...kept,
        'CloudExtensionsAwsParameterstoreEntry',
      ])
    })

    it('skips an attached function the template has no resource for', () => {
      const config = withProvider(parameterStore, { api: {}, other: {} })
      const template = templateFor(config)
      delete template.Resources.OtherLambdaFunction

      expect(() => compile(config, { template })).not.toThrow()
      expect(template.Resources).not.toHaveProperty('OtherLambdaFunction')
    })
  })

  describe('function role', () => {
    const parameterStore = { 'aws:parameterstore': { approve: ['read'] } }

    it('lets the shared role sync the profile, once', () => {
      const config = withProvider(parameterStore)
      const template = templateFor(config)
      compile(config, { template })
      compile(config, { template })

      const statements =
        template.Resources.IamRoleLambdaExecution.Properties.Policies[0]
          .PolicyDocument.Statement
      expect(statements).toEqual([
        sharedRole().Properties.Policies[0].PolicyDocument.Statement[0],
        SYNC_STATE,
      ])
    })

    it('grants nothing when the template has no shared role', () => {
      const config = withProvider(parameterStore)
      const template = templateFor(config)
      delete template.Resources.IamRoleLambdaExecution

      compile(config, { template })

      expect(template.Resources).not.toHaveProperty('IamRoleLambdaExecution')
      expect(JSON.stringify(template)).not.toContain('sts:AssumeRole')
    })

    it('lets the shared role sync an attached profile', () => {
      const config = withProvider({ profile: 'platform-shared' })
      const { template } = compile(config)

      expect(
        template.Resources.IamRoleLambdaExecution.Properties.Policies[0]
          .PolicyDocument.Statement,
      ).toContainEqual(SYNC_STATE)
    })

    it('lets the shared role sync for a function that names its ARN with Fn::Sub', () => {
      const config = withProvider(parameterStore)
      const template = templateFor(config, {
        api: {
          properties: { Role: { 'Fn::Sub': '${IamRoleLambdaExecution.Arn}' } },
        },
      })

      compile(config, { template })

      expect(
        template.Resources.IamRoleLambdaExecution.Properties.Policies[0]
          .PolicyDocument.Statement,
      ).toContainEqual(SYNC_STATE)
    })

    const sharedStatements = (template) =>
      template.Resources.IamRoleLambdaExecution.Properties.Policies[0]
        .PolicyDocument.Statement

    it('grants the shared role nothing when every attached function has its own role', () => {
      const config = withProvider(parameterStore, { api: {}, worker: {} })
      const ownRole = {
        properties: { Role: 'arn:aws:iam::123456789012:role/own-role' },
      }
      const template = templateFor(config, {
        api: ownRole,
        worker: {
          properties: { Role: { 'Fn::GetAtt': ['WorkerRole', 'Arn'] } },
        },
      })

      compile(config, { template })

      expect(sharedStatements(template)).toEqual(
        sharedRole().Properties.Policies[0].PolicyDocument.Statement,
      )
    })

    it('lets the shared role sync when one attached function uses it', () => {
      const config = withProvider(parameterStore, { api: {}, worker: {} })
      const template = templateFor(config, {
        api: {
          properties: { Role: 'arn:aws:iam::123456789012:role/own-role' },
        },
      })

      compile(config, { template })

      expect(sharedStatements(template)).toContainEqual(SYNC_STATE)
    })

    it('grants the shared role nothing for a function without extensions that uses it', () => {
      const config = withProvider(parameterStore, {
        api: {},
        plain: { cloudExtensions: false },
      })
      const template = templateFor(config, {
        api: {
          properties: { Role: 'arn:aws:iam::123456789012:role/own-role' },
        },
      })

      compile(config, { template })

      expect(sharedStatements(template)).not.toContainEqual(SYNC_STATE)
    })
  })

  describe('extension IDs with the same logical ID', () => {
    it('stop, naming both IDs and the profile', () => {
      const config = withProvider({
        'acme:my-ext': { approve: ['read'] },
        'acme:my_ext': { approve: ['read'] },
      })

      expect(() => compile(config)).toThrow(
        expect.objectContaining({
          code: 'CLOUD_EXTENSIONS_DUPLICATE_LOGICAL_ID',
          message:
            'Extensions acme:my-ext and acme:my_ext of profile myapp-dev both get the CloudFormation logical ID CloudExtensionsAcmeMyExtEntry, so one would replace the other. Use only one of them in the same profile.',
        }),
      )
    })

    it('stop across profiles, naming both IDs and both profiles', () => {
      const config = withProvider(
        { 'team:acme-reader': { approve: ['read'] } },
        {
          api: {},
          team: {
            cloudExtensions: {
              'team:acme-reader': false,
              'acme:reader': {
                approve: ['read'],
                iam: { role: { statements: parameterStoreStatements } },
              },
            },
          },
        },
      )

      expect(() => compile(config)).toThrow(
        expect.objectContaining({
          code: 'CLOUD_EXTENSIONS_DUPLICATE_LOGICAL_ID',
          message:
            'Extension team:acme-reader of profile myapp-dev and extension acme:reader of profile myapp-dev-team both get the CloudFormation logical ID CloudExtensionsTeamAcmeReaderEntry, so one would replace the other. Rename function team, or use only one of the two extensions.',
        }),
      )
    })

    it('stop across two function profiles', () => {
      const config = withProvider(
        {},
        {
          a: { cloudExtensions: { 'bC:d': { approve: ['read'] } } },
          aB: { cloudExtensions: { 'c:d': { approve: ['read'] } } },
        },
      )

      expect(() => compile(config)).toThrow(
        expect.objectContaining({
          code: 'CLOUD_EXTENSIONS_DUPLICATE_LOGICAL_ID',
        }),
      )
    })

    it('are allowed in different profiles', () => {
      const config = withProvider(
        { 'acme:my-ext': { approve: ['read'] } },
        {
          api: {},
          other: {
            cloudExtensions: {
              'acme:my-ext': false,
              'acme:my_ext': { approve: ['read'] },
            },
          },
        },
      )

      expect(() => compile(config)).not.toThrow()
    })
  })

  describe('a plan it did not expect', () => {
    it('stops with a ServerlessError when approvals were not read', () => {
      const config = withProvider({ 'aws:parameterstore': {} })

      expectInternalError(() => compile(config))
    })

    it('stops with a ServerlessError when the layer was not read', () => {
      expectInternalError(() =>
        wire(withProvider({ 'aws:parameterstore': {} }), {}),
      )
    })
  })

  describe('attachLayer', () => {
    it('returns a new list with the layer appended', () => {
      const layers = ['arn:aws:lambda:us-east-1:123456789012:layer:own:1']
      const result = attachLayer(layers, LAYER_X86, 'api')

      expect(result).toEqual([...layers, LAYER_X86])
      expect(layers).toHaveLength(1)
    })

    it('treats a missing list as empty', () => {
      expect(attachLayer(undefined, LAYER_ARM, 'api')).toEqual([LAYER_ARM])
    })

    it('returns the list unchanged when it has a runtime layer of either architecture', () => {
      const layers = [
        'arn:aws:lambda:eu-west-1:123456789012:layer:CloudExtensions-arm64:7',
      ]

      expect(attachLayer(layers, LAYER_X86, 'api')).toEqual(layers)
    })

    it('ignores layers whose name only resembles the runtime layer', () => {
      const layers = [
        'arn:aws:lambda:us-east-1:123456789012:layer:CloudExtensions-tools:1',
      ]

      expect(attachLayer(layers, LAYER_X86, 'api')).toEqual([
        ...layers,
        LAYER_X86,
      ])
    })
  })
})
