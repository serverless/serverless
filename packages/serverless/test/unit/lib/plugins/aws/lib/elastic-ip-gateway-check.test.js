import { describe, expect, it, jest } from '@jest/globals'
import { assertInternetGatewaysForElasticIps } from '../../../../../../lib/plugins/aws/lib/elastic-ip-gateway-check.js'

const connector = (subnetIds, elasticIp = true) => ({
  Type: 'AWS::Lambda::NetworkConnector',
  Properties: {
    Configuration: {
      VpcEgressConfiguration: {
        SubnetIds: subnetIds,
        SecurityGroupIds: ['sg-1'],
        ...(elasticIp && {
          ElasticIpConfiguration: { Type: 'ServiceManaged' },
        }),
      },
    },
  },
})

const given = ({ resources, webApps, sandboxes, ec2 = {} }) => {
  const calls = []
  const provider = {
    getAccountId: jest.fn(async () => '111111111111'),
    request: jest.fn(async (service, method, params) => {
      calls.push([service, method, params])
      const handler = ec2[method]
      if (!handler) throw new Error(`unexpected ${service}.${method}`)
      return handler(params)
    }),
  }
  const serverless = {
    service: {
      provider: {
        compiledCloudFormationTemplate: { Resources: resources },
      },
      webApps,
      sandboxes,
    },
  }
  const log = { debug: jest.fn() }
  return {
    run: () =>
      assertInternetGatewaysForElasticIps({ serverless, provider, log }),
    provider,
    log,
    calls,
  }
}

const vpc = {
  subnetIds: ['subnet-a'],
  securityGroupIds: ['sg-1'],
  elasticIp: true,
}
const subnets = (list) => async () => ({ Subnets: list })
const gateways = (list) => async () => ({ InternetGateways: list })

describe('assertInternetGatewaysForElasticIps', () => {
  it('makes no call without a connector with Elastic IPs', async () => {
    const { run, provider } = given({
      resources: {
        ApiWebFunctionNetworkConnector: connector(['subnet-a'], false),
      },
      webApps: { api: { entry: 'a.js', vpc: { ...vpc, elasticIp: false } } },
    })
    await run()
    expect(provider.request).not.toHaveBeenCalled()
  })

  it('passes when the VPC has an internet gateway attached', async () => {
    const { run, calls } = given({
      resources: {
        ApiWebFunctionNetworkConnector: connector(['subnet-a', 'subnet-b']),
      },
      webApps: { api: { entry: 'a.js', vpc } },
      ec2: {
        describeSubnets: subnets([
          { SubnetId: 'subnet-a', VpcId: 'vpc-1', OwnerId: '111111111111' },
          { SubnetId: 'subnet-b', VpcId: 'vpc-1', OwnerId: '111111111111' },
        ]),
        describeInternetGateways: gateways([
          { Attachments: [{ VpcId: 'vpc-1', State: 'available' }] },
        ]),
      },
    })
    await expect(run()).resolves.toBeUndefined()
    expect(calls).toEqual([
      ['EC2', 'describeSubnets', { SubnetIds: ['subnet-a', 'subnet-b'] }],
      [
        'EC2',
        'describeInternetGateways',
        { Filters: [{ Name: 'attachment.vpc-id', Values: ['vpc-1'] }] },
      ],
    ])
  })

  it('throws before deploying when no internet gateway is attached', async () => {
    const { run } = given({
      resources: { RunnerConnector: connector(['subnet-a']) },
      sandboxes: { runner: { vpc } },
      ec2: {
        describeSubnets: subnets([
          { SubnetId: 'subnet-a', VpcId: 'vpc-1', OwnerId: '111111111111' },
        ]),
        describeInternetGateways: gateways([]),
      },
    })
    await expect(run()).rejects.toMatchObject({
      code: 'ELASTIC_IP_NO_INTERNET_GATEWAY',
      message:
        'sandboxes.runner.vpc.elasticIp needs an internet gateway attached to vpc-1, the VPC of its subnets, and a route to it from each subnet. Attach one, or remove elasticIp.',
    })
  })

  it.each([
    ['a reference', [{ Ref: 'Subnet' }]],
    ['an expression', { 'Fn::Split': [',', 'a,b'] }],
  ])('skips subnets given as %s', async (_title, subnetIds) => {
    const { run, provider } = given({
      resources: { RunnerConnector: connector(subnetIds) },
      sandboxes: { runner: { vpc } },
    })
    await run()
    expect(provider.request).not.toHaveBeenCalled()
  })

  it('skips subnets shared from another account', async () => {
    const { run, calls } = given({
      resources: { RunnerConnector: connector(['subnet-a']) },
      sandboxes: { runner: { vpc } },
      ec2: {
        describeSubnets: subnets([
          { SubnetId: 'subnet-a', VpcId: 'vpc-1', OwnerId: '222222222222' },
        ]),
      },
    })
    await run()
    expect(calls.map(([, method]) => method)).toEqual(['describeSubnets'])
  })

  it('logs a debug line and goes on without permission to read the VPC', async () => {
    const { run, log } = given({
      resources: { RunnerConnector: connector(['subnet-a']) },
      sandboxes: { runner: { vpc } },
      ec2: {
        describeSubnets: async () => {
          throw Object.assign(new Error('not authorized'), {
            code: 'UnauthorizedOperation',
          })
        },
      },
    })
    await expect(run()).resolves.toBeUndefined()
    expect(log.debug).toHaveBeenCalledWith(
      expect.stringContaining(
        'Skipping the internet gateway check for sandboxes.runner.vpc',
      ),
    )
  })
})
