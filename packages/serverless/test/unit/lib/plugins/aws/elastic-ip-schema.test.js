/**
 * `elasticIp` under `provider.vpc` or `functions.<fn>.vpc` passes the schema, so the only message a
 * user sees is the teaching error from the function compiler (elastic-ip-placement.js), in warn
 * and error mode alike.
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

describe('elasticIp outside web apps and sandboxes in the serverless.yml schema', () => {
  jest.setTimeout(60_000)
  const vpc = {
    subnetIds: ['subnet-0123456789abcdef0'],
    securityGroupIds: ['sg-0123456789abcdef0'],
    elasticIp: true,
  }

  it('prints no schema warning for provider.vpc.elasticIp', async () => {
    expect(await warningsFor({ providerKeys: { vpc } })).toEqual([])
  })

  it('prints no schema warning for functions.<fn>.vpc.elasticIp', async () => {
    expect(await warningsFor({ functionKeys: { vpc } })).toEqual([])
  })

  it('still reports a vpc key that does not exist', async () => {
    const warnings = await warningsFor({
      providerKeys: { vpc: { ...vpc, elasticIps: true } },
    })
    expect(warnings.join('\n')).toMatch(/unrecognized property 'elasticIps'/)
  })
})
