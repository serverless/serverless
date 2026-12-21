import { jest } from '@jest/globals'
import updateStage from '../../../../../../../../../../lib/plugins/aws/package/compile/events/api-gateway/lib/hack/update-stage.js'

describe('REST API stage updates', () => {
  let context
  let request

  beforeEach(() => {
    request = jest.fn(async (service, operation) => {
      if (service === 'CloudFormation' && operation === 'describeStackResource')
        return {
          StackResourceDetail: {
            ResourceType: 'AWS::ApiGateway::RestApi',
            PhysicalResourceId: 'owned-api',
          },
        }
      if (service === 'APIGateway' && operation === 'getRestApis')
        return {
          items: [
            { id: 'decoy-api', name: 'same-name' },
            { id: 'owned-api', name: 'same-name' },
          ],
        }
      if (service === 'APIGateway' && operation === 'getDeployments')
        return { items: [{ id: 'deployment' }] }
      if (service === 'APIGateway' && operation === 'getStage')
        return { deploymentId: 'deployment' }
      return {}
    })
    context = {
      state: {
        service: {
          provider: { apiGateway: { metrics: true } },
          functions: { handler: { events: [{ http: 'GET /orders' }] } },
        },
      },
      serverless: {
        service: {
          provider: {
            compiledCloudFormationTemplate: {
              Resources: {
                ApiGatewayRestApi: {
                  Type: 'AWS::ApiGateway::RestApi',
                  Properties: { Name: 'same-name' },
                },
                ApiGatewayDeployment: {
                  Type: 'AWS::ApiGateway::Deployment',
                  Properties: { RestApiId: { Ref: 'ApiGatewayRestApi' } },
                },
              },
            },
          },
        },
        utils: { isEventUsed: jest.fn(() => true) },
      },
      provider: {
        request,
        getAccountInfo: jest.fn(async () => ({
          accountId: '123456789012',
          partition: 'aws',
        })),
        getApiGatewayStage: jest.fn(() => 'staging'),
        naming: {
          getStackName: jest.fn(() => 'service-staging'),
          getApiGatewayName: jest.fn(() => 'same-name'),
        },
      },
      options: { region: 'us-east-1' },
    }
  })

  it('LIFE-17 and LIFE-20: updates the stack-owned API when another API has the same name', async () => {
    await updateStage.updateStage.call(context)

    expect(request).toHaveBeenCalledWith(
      'CloudFormation',
      'describeStackResource',
      {
        StackName: 'service-staging',
        LogicalResourceId: 'ApiGatewayRestApi',
      },
    )
    expect(request).toHaveBeenCalledWith(
      'APIGateway',
      'updateStage',
      expect.objectContaining({ restApiId: 'owned-api', stageName: 'staging' }),
    )
    expect(request).not.toHaveBeenCalledWith(
      'APIGateway',
      'updateStage',
      expect.objectContaining({ restApiId: 'decoy-api' }),
    )
  })

  it('LIFE-17: fails without updating a stage when a name match is ambiguous', async () => {
    context.serverless.service.provider.compiledCloudFormationTemplate.Resources =
      {}

    await expect(updateStage.updateStage.call(context)).rejects.toMatchObject({
      code: 'API_GATEWAY_REST_API_ID_AMBIGUOUS',
    })
    expect(request).not.toHaveBeenCalledWith(
      'APIGateway',
      'updateStage',
      expect.anything(),
    )
  })

  it('LIFE-20: does not update an externally managed REST API', async () => {
    context.state.service.provider.apiGateway.restApiId = 'external-api'

    await updateStage.updateStage.call(context)

    expect(request).not.toHaveBeenCalledWith(
      'CloudFormation',
      'describeStackResource',
      expect.anything(),
    )
    expect(request).not.toHaveBeenCalledWith(
      'APIGateway',
      'updateStage',
      expect.anything(),
    )
  })

  it('LIFE-17: surfaces a CloudFormation lookup failure without updating a stage', async () => {
    request.mockRejectedValue(new Error('CloudFormation access denied'))

    await expect(updateStage.updateStage.call(context)).rejects.toThrow(
      'CloudFormation access denied',
    )
    expect(request).not.toHaveBeenCalledWith(
      'APIGateway',
      'updateStage',
      expect.anything(),
    )
  })

  it('LIFE-13: makes no AWS request for a service without stage settings', async () => {
    context.state.service.provider = {}

    await updateStage.updateStage.call(context)

    expect(request).not.toHaveBeenCalled()
  })

  it('LIFE-26: leaves route throttles to the stack update', async () => {
    context.state.service.functions.orders = {
      events: [
        {
          http: {
            method: 'post',
            path: 'orders',
            throttle: { rateLimit: 1, burstLimit: 2 },
          },
        },
      ],
    }

    await updateStage.updateStage.call(context)

    const patchPaths = request.mock.calls
      .filter(([, operation]) => operation === 'updateStage')
      .flatMap(([, , params]) => params.patchOperations)
      .map(({ path }) => path)
    expect(patchPaths).toEqual(['/*/*/metrics/enabled'])
  })

  it('LIFE-20: stage updates resolve the deployed REST API when resources declare another one', async () => {
    const { Resources } =
      context.serverless.service.provider.compiledCloudFormationTemplate
    Resources.UnrelatedRestApi = {
      Type: 'AWS::ApiGateway::RestApi',
      Properties: { Name: 'unrelated' },
    }

    await updateStage.updateStage.call(context)

    expect(request).toHaveBeenCalledWith(
      'CloudFormation',
      'describeStackResource',
      {
        StackName: 'service-staging',
        LogicalResourceId: 'ApiGatewayRestApi',
      },
    )
    expect(request).not.toHaveBeenCalledWith(
      'APIGateway',
      'getRestApis',
      expect.anything(),
    )
    expect(request).toHaveBeenCalledWith(
      'APIGateway',
      'updateStage',
      expect.objectContaining({ restApiId: 'owned-api' }),
    )
  })
})
