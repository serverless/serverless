import { jest } from '@jest/globals'
import fs from 'fs'
import os from 'os'
import path from 'path'

// This suite drives the REAL `ConfigSchemaHandler`, which compiles the root
// schema into a standalone ajv validator and caches it on disk. Point that
// cache at a throwaway directory (the handler reads the variable per call, so
// setting it in `beforeAll` is early enough). The path is derived from
// `os.tmpdir()` explicitly: jest here does not propagate a `TMPDIR` override.
let schemaCacheDir
let previousSchemaCacheBaseDir

beforeAll(() => {
  schemaCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sls-schema-cache-'))
  previousSchemaCacheBaseDir = process.env.SLS_SCHEMA_CACHE_BASE_DIR
  process.env.SLS_SCHEMA_CACHE_BASE_DIR = schemaCacheDir
})

afterAll(() => {
  if (previousSchemaCacheBaseDir === undefined) {
    delete process.env.SLS_SCHEMA_CACHE_BASE_DIR
  } else {
    process.env.SLS_SCHEMA_CACHE_BASE_DIR = previousSchemaCacheBaseDir
  }
  fs.rmSync(schemaCacheDir, { recursive: true, force: true })
})

jest.unstable_mockModule('@serverless/util', () => ({
  log: {
    debug: jest.fn(),
    info: jest.fn(),
    warning: jest.fn(),
    error: jest.fn(),
    get: jest.fn(() => ({ debug: jest.fn(), warning: jest.fn() })),
  },
  progress: { get: jest.fn(() => ({ remove: jest.fn() })) },
  style: { aside: jest.fn((s) => s), link: jest.fn((s) => s) },
  writeText: jest.fn(),
  ServerlessError: class ServerlessError extends Error {
    constructor(message, code) {
      super(message)
      this.code = code
    }
  },
  ServerlessErrorCodes: {},
  getOrCreateGlobalDeploymentBucket: jest.fn(),
  addProxyToAwsClient: jest.fn((client) => client),
  stringToSafeColor: jest.fn((str) => str),
  getPluginWriters: jest.fn(() => ({})),
  getPluginConstructors: jest.fn(() => ({})),
  write: jest.fn(),
}))

const { default: Serverless } =
  await import('../../../../../../lib/serverless.js')
const { default: AwsProvider } =
  await import('../../../../../../lib/plugins/aws/provider.js')
const { default: getCloudExtensionsSchema } =
  await import('../../../../../../lib/plugins/aws/cloud-extensions/schema.js')

/**
 * Validate a service configuration against the REAL config schema, through
 * the real `ConfigSchemaHandler`. Returns `null` when the configuration is
 * schema-compliant, otherwise the aggregated validation message.
 *
 * `configValidationMode: 'error'` makes the handler throw instead of warning.
 * The configuration is loaded before `AwsProvider` is constructed, because
 * `defineProvider` (which registers the AWS definitions the schema refers to)
 * returns early unless `service.provider.name === 'aws'`.
 */
const validate = async ({ provider = {}, functions } = {}) => {
  const configurationInput = {
    service: 'myapp',
    configValidationMode: 'error',
    provider: {
      name: 'aws',
      region: 'us-east-1',
      runtime: 'python3.12',
      ...provider,
    },
  }
  if (functions) configurationInput.functions = functions

  const serverless = new Serverless({
    commands: [],
    options: {},
    servicePath: process.cwd(),
    serviceConfigFileName: 'serverless.yml',
    service: configurationInput,
  })
  serverless.credentialProviders = { aws: { getCredentials: jest.fn() } }
  serverless.service.loadServiceFileParam()
  serverless.setProvider(
    'aws',
    new AwsProvider(serverless, { stage: 'dev', region: 'us-east-1' }),
  )

  try {
    await serverless.configSchemaHandler.validateConfig(configurationInput)
  } catch (error) {
    return error.message
  }
  return null
}

const atProvider = (cloudExtensions) =>
  validate({ provider: { cloudExtensions } })
const atFunction = (cloudExtensions) =>
  validate({ functions: { api: { handler: 'api.handler', cloudExtensions } } })

// A serverless.yml that uses every merge rule, with variables already resolved
const everyRuleExample = {
  provider: {
    cloudExtensions: {
      'aws:parameterstore': {
        version: '1.x.x',
        iam: {
          role: {
            statements: [
              {
                Effect: 'Allow',
                Action: ['ssm:GetParameter', 'ssm:GetParameters'],
                Resource:
                  'arn:aws:ssm:us-east-1:123456789012:parameter/myapp/*',
              },
            ],
          },
        },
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
          settings: { security: { ssrfToken: 'example-token' } },
          iam: {
            role: {
              statements: [
                {
                  Effect: 'Allow',
                  Action: 'secretsmanager:GetSecretValue',
                  Resource:
                    'arn:aws:secretsmanager:us-east-1:123456789012:secret:billing/*',
                },
              ],
            },
          },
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
}

describe('cloudExtensions schema (real config-schema-handler)', () => {
  describe('accepts', () => {
    it('a minimal provider-level extension', async () => {
      expect(await atProvider({ 'aws:parameterstore': {} })).toBeNull()
    })

    it('the five-function example with every merge rule', async () => {
      expect(await validate(everyRuleExample)).toBeNull()
    })

    it('`profile` alone at provider level, by name', async () => {
      expect(await atProvider({ profile: 'platform-shared' })).toBeNull()
    })

    it('`profile` alone at function level, by Id', async () => {
      expect(await atFunction({ profile: 'abcdef0123456789' })).toBeNull()
    })

    it('`profile` as a CloudFormation intrinsic', async () => {
      expect(
        await atProvider({ profile: { 'Fn::ImportValue': 'shared-profile' } }),
      ).toBeNull()
    })

    it('`false` for a whole function', async () => {
      expect(await atFunction(false)).toBeNull()
    })

    it('`false` for one extension at function level', async () => {
      expect(await atFunction({ 'aws:secretsmanager': false })).toBeNull()
    })

    it('an extension ID without a value, for the default settings', async () => {
      expect(await atProvider({ 'aws:parameterstore': null })).toBeNull()
      expect(await atFunction({ 'aws:secretsmanager': null })).toBeNull()
    })

    it.each(['1.x.x', '1.2.x', '1.2.3', '0.0.0', '1.x', '1.*', '1', '1.2'])(
      'version %s',
      async (version) => {
        expect(
          await atProvider({ 'aws:parameterstore': { version } }),
        ).toBeNull()
      },
    )

    it('a version written as a number, kept as a number for the Framework to name', async () => {
      const extension = { version: 1.1 }
      expect(await atProvider({ 'aws:parameterstore': extension })).toBeNull()
      expect(extension.version).toBe(1.1)
    })

    it.each([
      ['an ARN', 'arn:aws:iam::123456789012:role/extension-role'],
      ['Fn::GetAtt', { 'Fn::GetAtt': ['ExtensionRole', 'Arn'] }],
      ['Fn::ImportValue', { 'Fn::ImportValue': 'extension-role-arn' }],
      [
        'Fn::Sub',
        { 'Fn::Sub': 'arn:aws:iam::${AWS::AccountId}:role/extension-role' },
      ],
    ])('an existing role as %s', async (_label, role) => {
      expect(
        await atProvider({ 'aws:parameterstore': { iam: { role } } }),
      ).toBeNull()
    })

    it('a role object with every key', async () => {
      expect(
        await atProvider({
          'aws:parameterstore': {
            iam: {
              role: {
                name: 'myapp-dev-parameterstore',
                path: '/extensions/',
                statements: [
                  {
                    Effect: 'Allow',
                    Action: 'ssm:GetParameter',
                    Resource: '*',
                  },
                ],
                managedPolicies: [
                  'arn:aws:iam::aws:policy/AmazonSSMReadOnlyAccess',
                ],
                permissionsBoundary:
                  'arn:aws:iam::123456789012:policy/boundary',
                tags: { team: 'platform' },
              },
            },
          },
        }),
      ).toBeNull()
    })
  })

  describe('rejects', () => {
    it('`profile` beside an extension ID at provider level', async () => {
      expect(
        await atProvider({
          profile: 'platform-shared',
          'aws:parameterstore': {},
        }),
      ).toContain(
        `at 'provider.cloudExtensions': unrecognized property 'aws:parameterstore'`,
      )
    })

    it('`profile` beside an extension ID at function level', async () => {
      expect(
        await atFunction({
          profile: 'platform-shared',
          'aws:secretsmanager': false,
        }),
      ).toContain(
        `at 'functions.api.cloudExtensions': unrecognized property 'aws:secretsmanager'`,
      )
    })

    it('an unknown key', async () => {
      expect(await atProvider({ Profile: 'platform-shared' })).toContain(
        `at 'provider.cloudExtensions': unrecognized property 'Profile'`,
      )
    })

    it('an extension ID without a namespace', async () => {
      expect(await atProvider({ parameterstore: {} })).toContain(
        `at 'provider.cloudExtensions': unrecognized property 'parameterstore'`,
      )
    })

    it.each([
      ['a lone wildcard', '*'],
      ['a lone x', 'x'],
      ['a major wildcard', 'x.x.x'],
      ['a word', 'latest'],
      ['a leading zero', '01.0.0'],
    ])('a version with %s', async (_label, version) => {
      expect(await atProvider({ 'aws:parameterstore': { version } })).toContain(
        `at 'provider.cloudExtensions.aws:parameterstore.version': must match pattern`,
      )
    })

    it('`false` for one extension at provider level', async () => {
      expect(await atProvider({ 'aws:parameterstore': false })).toContain(
        `at 'provider.cloudExtensions.aws:parameterstore': must be object`,
      )
    })

    it('`false` for the whole provider block', async () => {
      expect(await atProvider(false)).toContain(
        `at 'provider.cloudExtensions': must be object`,
      )
    })

    it('`true` for a whole function', async () => {
      expect(await atFunction(true)).toContain(
        `at 'functions.api.cloudExtensions': must be object`,
      )
    })

    it('`true` for one extension at function level', async () => {
      expect(await atFunction({ 'aws:secretsmanager': true })).toContain(
        `at 'functions.api.cloudExtensions.aws:secretsmanager': must be object`,
      )
    })

    // Validation coerces types in place: 'false' must not become an opt-out
    it("the string 'false' for a whole function", async () => {
      expect(await atFunction('false')).toContain(
        `at 'functions.api.cloudExtensions': must be object`,
      )
    })

    it('a string for a whole function', async () => {
      expect(await atFunction('aws:secretsmanager')).toContain(
        `at 'functions.api.cloudExtensions': must be object`,
      )
    })

    it('an unknown key in a function-level extension', async () => {
      expect(
        await atFunction({ 'aws:secretsmanager': { aprove: ['secrets'] } }),
      ).toContain(
        `at 'functions.api.cloudExtensions.aws:secretsmanager': unrecognized property 'aprove'`,
      )
    })

    it('an unknown key in an extension', async () => {
      expect(
        await atProvider({ 'aws:parameterstore': { versions: '1.x.x' } }),
      ).toContain(
        `at 'provider.cloudExtensions.aws:parameterstore': unrecognized property 'versions'`,
      )
    })

    it('an unknown key in iam.role', async () => {
      expect(
        await atProvider({
          'aws:parameterstore': { iam: { role: { statement: [] } } },
        }),
      ).toContain(`at 'provider.cloudExtensions.aws:parameterstore.iam.role'`)
    })

    it('an unknown key in iam', async () => {
      expect(
        await atProvider({
          'aws:parameterstore': { iam: { inheritStatements: true } },
        }),
      ).toContain(
        `at 'provider.cloudExtensions.aws:parameterstore.iam': unrecognized property 'inheritStatements'`,
      )
    })

    it('an empty approve list', async () => {
      expect(
        await atProvider({ 'aws:parameterstore': { approve: [] } }),
      ).toContain(
        `at 'provider.cloudExtensions.aws:parameterstore.approve': must NOT have fewer than 1 items`,
      )
    })

    it('a profile name that is not a profile name or Id', async () => {
      expect(await atProvider({ profile: 'Platform Shared' })).toContain(
        `at 'provider.cloudExtensions.profile': unsupported string format`,
      )
    })
  })
})

describe('getCloudExtensionsSchema', () => {
  const entryIamSchema = { properties: { role: { type: 'object' } } }

  it('returns a fresh object on every call', () => {
    const first = getCloudExtensionsSchema({
      level: 'provider',
      entryIamSchema,
    })
    const second = getCloudExtensionsSchema({
      level: 'provider',
      entryIamSchema,
    })
    expect(first).toEqual(second)
    expect(first).not.toBe(second)
  })
})
