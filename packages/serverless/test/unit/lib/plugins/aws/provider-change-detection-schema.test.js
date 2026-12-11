/**
 * `provider.changeDetection.ignoreEnvironment` takes a list of environment variable names,
 * validated against the real schema.
 */

import { jest } from '@jest/globals'
import fs from 'fs'
import os from 'os'
import path from 'path'

// The real `ConfigSchemaHandler` caches its compiled validator on disk, by default under
// `~/.serverless/artifacts`; point it at a throwaway directory derived from `os.tmpdir()`.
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

const { default: Serverless } = await import('../../../../../lib/serverless.js')
const { default: AwsProvider } =
  await import('../../../../../lib/plugins/aws/provider.js')
const { log } = await import('@serverless/util')

/**
 * Validates a service with the given `provider` and `hello` function keys in warn mode, the
 * default, and returns the schema warnings it printed.
 */
const warningsFor = async ({ providerKeys = {}, functionKeys = {} } = {}) => {
  const configurationInput = {
    service: 'acme',
    configValidationMode: 'warn',
    provider: {
      name: 'aws',
      region: 'us-east-1',
      runtime: 'nodejs24.x',
      ...providerKeys,
    },
    functions: { hello: { handler: 'handler.hello', ...functionKeys } },
  }
  const serverless = new Serverless({
    commands: ['package'],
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
  const warnings = []
  const spy = jest
    .spyOn(log, 'warning')
    .mockImplementation((text) => warnings.push(String(text)))
  try {
    await serverless.configSchemaHandler.validateConfig(configurationInput)
  } finally {
    spy.mockRestore()
  }
  return warnings
}

describe('provider.changeDetection in the serverless.yml schema', () => {
  jest.setTimeout(60_000)

  const ignoring = (environment) => ({
    providerKeys: { changeDetection: { ignoreEnvironment: environment } },
  })

  test('accepts a list of variable names', async () => {
    expect(
      await warningsFor(ignoring(['SENTRY_RELEASE', 'DD_VERSION', '_X1'])),
    ).toEqual([])
  })

  test('accepts an empty block', async () => {
    expect(
      await warningsFor({ providerKeys: { changeDetection: {} } }),
    ).toEqual([])
  })

  test.each([
    ['a name with a dash', ['SENTRY-RELEASE']],
    ['a name starting with a digit', ['1RELEASE']],
    // The validator coerces a boolean into a one-item list of "true"
    ['true', true],
    ['false', false],
  ])('rejects %s', async (_name, environment) => {
    const warnings = await warningsFor(ignoring(environment))
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain(
      "at 'provider.changeDetection.ignoreEnvironment.0': must be an environment variable name (letters, digits and underscores, not starting with a digit), not true or false",
    )
  })

  test('rejects the same name twice', async () => {
    const warnings = await warningsFor(ignoring(['A', 'A']))
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain(
      "at 'provider.changeDetection.ignoreEnvironment': must NOT have duplicate items",
    )
  })

  test('rejects an unknown key in the block', async () => {
    const warnings = await warningsFor({
      providerKeys: { changeDetection: { ignoreTags: ['Release'] } },
    })
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain(
      "at 'provider.changeDetection': unrecognized property 'ignoreTags'",
    )
  })
})
