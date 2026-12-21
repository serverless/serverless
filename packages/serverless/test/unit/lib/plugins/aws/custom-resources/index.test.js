import {
  jest,
  describe,
  beforeEach,
  afterEach,
  it,
  expect,
} from '@jest/globals'
import fs from 'fs'
import os from 'os'
import path from 'path'
import Serverless from '../../../../../../lib/serverless.js'
import AwsProvider from '../../../../../../lib/plugins/aws/provider.js'
import { addCustomResourceToService } from '../../../../../../lib/plugins/aws/custom-resources/index.js'

describe('addCustomResourceToService', () => {
  let serviceDir
  let provider
  let Resources

  beforeEach(() => {
    serviceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sls-custom-resource-'))
    const serverless = new Serverless({ commands: [], options: {} })
    serverless.credentialProviders = { aws: { getCredentials: jest.fn() } }
    serverless.serviceDir = serviceDir
    serverless.service.service = 'orders'
    serverless.service.package = { artifactDirectoryName: 'artifacts' }
    serverless.service.provider.compiledCloudFormationTemplate = {
      Resources: {},
      Outputs: {},
    }
    provider = new AwsProvider(serverless, {
      stage: 'dev',
      region: 'us-east-1',
    })
    serverless.setProvider('aws', provider)
    Resources =
      serverless.service.provider.compiledCloudFormationTemplate.Resources
  })

  afterEach(() => {
    fs.rmSync(serviceDir, { recursive: true, force: true })
  })

  it('ROUTE-01: adds the REST route throttles handler', async () => {
    await addCustomResourceToService(provider, 'apiGatewayRouteThrottles', [])

    const functionResource =
      Resources[
        provider.naming.getCustomResourceApiGatewayRouteThrottlesHandlerFunctionLogicalId()
      ]
    expect(functionResource.Properties).toMatchObject({
      Handler: 'api-gateway-route-throttles/handler.handler',
      FunctionName: 'orders-dev-custom-resource-apigw-route-throttles',
      Code: { S3Key: 'artifacts/custom-resources.zip' },
    })
    expect(Resources).toHaveProperty(
      provider.naming.getCustomResourcesRoleLogicalId(),
    )
    expect(
      fs.existsSync(
        path.join(serviceDir, '.serverless', 'custom-resources.zip'),
      ),
    ).toBe(true)
  })
})
