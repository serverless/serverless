import { jest } from '@jest/globals'
import fs from 'fs'
import os from 'os'
import path from 'path'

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
const { default: HttpApiEvents } =
  await import('../../../../../lib/plugins/aws/package/compile/events/http-api.js')

const validate = async (authorizerCredentials) => {
  const configurationInput = {
    service: 'acme',
    configValidationMode: 'error',
    provider: {
      name: 'aws',
      region: 'us-east-1',
      runtime: 'nodejs24.x',
      httpApi: {
        authorizers: {
          custom: {
            type: 'request',
            functionArn:
              'arn:aws:lambda:us-east-1:123456789012:function:authorizer',
            authorizerCredentials,
          },
        },
      },
    },
    functions: {
      handler: {
        handler: 'handler.main',
        events: [{ httpApi: 'GET /' }],
      },
    },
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
  new HttpApiEvents(serverless)
  try {
    await serverless.configSchemaHandler.validateConfig(configurationInput)
    return null
  } catch (error) {
    return error
  }
}

describe('provider.httpApi.authorizers authorizerCredentials schema', () => {
  jest.setTimeout(60_000)

  it('accepts an ARN and a Fn::GetAtt intrinsic', async () => {
    expect(
      await validate('arn:aws:iam::123456789012:role/apigateway'),
    ).toBeNull()
    expect(
      await validate({ 'Fn::GetAtt': ['ApiGatewayRole', 'Arn'] }),
    ).toBeNull()
  })

  it('rejects an invalid authorizerCredentials type', async () => {
    expect(await validate(42)).toBeTruthy()
  })
})
