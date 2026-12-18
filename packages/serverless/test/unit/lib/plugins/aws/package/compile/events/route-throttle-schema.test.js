import { jest } from '@jest/globals'
import fs from 'fs'
import os from 'os'
import path from 'path'
import Serverless from '../../../../../../../../lib/serverless.js'
import AwsProvider from '../../../../../../../../lib/plugins/aws/provider.js'
import AwsCompileApigEvents from '../../../../../../../../lib/plugins/aws/package/compile/events/api-gateway/index.js'
import HttpApiEvents from '../../../../../../../../lib/plugins/aws/package/compile/events/http-api.js'

let cacheDir
let previousCacheDir

beforeAll(() => {
  cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sls-throttle-schema-'))
  previousCacheDir = process.env.SLS_SCHEMA_CACHE_BASE_DIR
  process.env.SLS_SCHEMA_CACHE_BASE_DIR = cacheDir
})

afterAll(() => {
  if (previousCacheDir === undefined) {
    delete process.env.SLS_SCHEMA_CACHE_BASE_DIR
  } else {
    process.env.SLS_SCHEMA_CACHE_BASE_DIR = previousCacheDir
  }
  fs.rmSync(cacheDir, { recursive: true, force: true })
})

const validate = async (eventType, throttle, mode = 'error') => {
  const config = {
    service: 'orders',
    configValidationMode: mode,
    provider: { name: 'aws', runtime: 'nodejs24.x' },
    functions: {
      orders: {
        handler: 'handler.orders',
        events: [
          {
            [eventType]: {
              path: '/orders',
              method: 'post',
              throttle,
            },
          },
        ],
      },
    },
  }
  const serverless = new Serverless({
    commands: ['package'],
    options: {},
    servicePath: process.cwd(),
    serviceConfigFileName: 'serverless.yml',
    service: config,
  })
  serverless.credentialProviders = { aws: { getCredentials: jest.fn() } }
  serverless.service.loadServiceFileParam()
  const options = { stage: 'dev', region: 'us-east-1' }
  serverless.setProvider('aws', new AwsProvider(serverless, options))
  const rest = new AwsCompileApigEvents(serverless, options)
  const http = new HttpApiEvents(serverless)

  await serverless.configSchemaHandler.validateConfig(config)
  if (mode !== 'error') {
    await (eventType === 'http' ? rest : http).hooks['package:compileEvents']()
  }
}

it.each(['http', 'httpApi'])(
  'CFG-01: accepts a numeric throttle in the %s schema',
  async (eventType) => {
    await expect(
      validate(eventType, { rateLimit: 10.5, burstLimit: 20 }),
    ).resolves.toBeUndefined()
  },
)

describe.each(['http', 'httpApi'])('%s CFG-08 and CFG-10', (eventType) => {
  const invalid = [
    null,
    '10',
    false,
    -1,
    -0.5,
    NaN,
    Infinity,
    -Infinity,
    { Ref: 'Limit' },
  ]
  it.each(
    ['rateLimit', 'burstLimit'].flatMap((field) =>
      invalid.map((value) => [field, value]),
    ),
  )(
    'rejects invalid %s value %p even when validation is off',
    async (field, value) => {
      await expect(
        validate(
          eventType,
          { rateLimit: 10, burstLimit: 20, [field]: value },
          'off',
        ),
      ).rejects.toThrow(new RegExp(field))
    },
  )
})

describe.each(['http', 'httpApi'])('%s CFG-11', (eventType) => {
  it.each([
    ['missing burst', { rateLimit: 10 }],
    ['unknown property', { rateLimit: 10, burstLimit: 20, perIp: true }],
    ['invalid number', { rateLimit: -1, burstLimit: 20 }],
  ])('rejects %s in every config validation mode', async (_label, throttle) => {
    for (const mode of ['error', 'warn', 'off']) {
      await expect(
        validate(eventType, structuredClone(throttle), mode),
      ).rejects.toThrow()
    }
  })
})

it.each(['http', 'httpApi'])(
  'CFG-05: rejects an array containing a throttle in the %s schema',
  async (eventType) => {
    await expect(
      validate(eventType, [{ rateLimit: 10, burstLimit: 20 }]),
    ).rejects.toThrow()
  },
)

it.each(['http', 'httpApi'])(
  'CFG-02: accepts zero limits in the %s schema',
  async (eventType) => {
    await expect(
      validate(eventType, { rateLimit: 0, burstLimit: 0 }),
    ).resolves.toBeUndefined()
  },
)

it.each(['http', 'httpApi'])(
  'CFG-08: rejects a numeric string in the %s schema',
  async (eventType) => {
    await expect(
      validate(eventType, { rateLimit: '10', burstLimit: 20 }),
    ).rejects.toThrow()
  },
)
