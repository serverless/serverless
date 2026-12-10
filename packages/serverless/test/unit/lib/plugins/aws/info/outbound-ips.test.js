import { describe, expect, it, jest } from '@jest/globals'
import {
  formatOutboundIps,
  getOutboundIps,
} from '../../../../../../lib/plugins/aws/info/outbound-ips.js'

const arn = (id) =>
  `arn:aws:lambda:us-east-1:123456789012:network-connector:${id}`
const vpc = { subnetIds: ['subnet-a'], securityGroupIds: ['sg-1'] }

const given = ({ webApps, sandboxes, handlers }) => {
  const provider = {
    naming: { getStackName: () => 'shop-dev' },
    request: jest.fn(async (service, method, params) => {
      const handler = handlers[`${service}.${method}`]
      if (!handler) throw new Error(`unexpected ${service}.${method}`)
      return handler(params)
    }),
  }
  const serverless = { service: { provider: { vpc }, webApps, sandboxes } }
  const log = { debug: jest.fn() }
  return { provider, serverless, log }
}

const stackResources =
  (ids) =>
  async ({ LogicalResourceId }) => ({
    StackResourceDetail: { PhysicalResourceId: arn(ids[LogicalResourceId]) },
  })

describe('getOutboundIps', () => {
  // Interfaces: eni-<n> in subnet-a, with sg-1 unless listed in sg2
  const network = ({ sg2 = [] } = {}) => ({
    'LambdaCore.getNetworkConnector': async () => ({
      Configuration: {
        VpcEgressConfiguration: {
          SubnetIds: ['subnet-a', 'subnet-b'],
          SecurityGroupIds: ['sg-1'],
        },
      },
    }),
    'EC2.describeNetworkInterfaces': async ({ NetworkInterfaceIds }) => ({
      NetworkInterfaces: NetworkInterfaceIds.map((id) => ({
        NetworkInterfaceId: id,
        SubnetId: 'subnet-a',
        Groups: [{ GroupId: sg2.includes(id) ? 'sg-2' : 'sg-1' }],
      })),
    }),
  })
  const address = (ip, eni) => ({ PublicIp: ip, NetworkInterfaceId: eni })

  it('lists the addresses of each connector with Elastic IPs, by web app or sandbox', async () => {
    const ctx = given({
      webApps: {
        api: { entry: 'a.js', vpc: { ...vpc, elasticIp: true } },
        site: { entry: 's.js' },
      },
      sandboxes: { agent: { vpc: { ...vpc, elasticIp: true } } },
      handlers: {
        ...network(),
        'CloudFormation.describeStackResource': stackResources({
          ApiWebFunctionNetworkConnector: 'nc-api',
          AgentConnector: 'nc-agent:3',
        }),
        'EC2.describeAddresses': async ({ Filters }) => ({
          Addresses: {
            'nc-api': [
              address('203.0.113.24', 'eni-1'),
              address('203.0.113.10', 'eni-2'),
            ],
            'nc-agent': [address('203.0.113.58', 'eni-3')],
          }[Filters[0].Values[0]],
        }),
      },
    })
    expect(await getOutboundIps(ctx)).toEqual([
      {
        name: 'api',
        type: 'webApp',
        addresses: ['203.0.113.10', '203.0.113.24'],
      },
      { name: 'agent', type: 'sandbox', addresses: ['203.0.113.58'] },
    ])
    expect(ctx.provider.request).toHaveBeenCalledWith(
      'EC2',
      'describeAddresses',
      {
        Filters: [
          { Name: 'tag:aws:lambda:networkConnectorId', Values: ['nc-api'] },
        ],
      },
    )
    // The latest version's configuration, from the unqualified ARN
    expect(ctx.provider.request).toHaveBeenCalledWith(
      'LambdaCore',
      'getNetworkConnector',
      { Identifier: arn('nc-agent') },
      { sdkVersion: 3 },
    )
  })

  it('separates the addresses only earlier connector versions use', async () => {
    const ctx = given({
      webApps: { api: { entry: 'a.js', vpc: { ...vpc, elasticIp: true } } },
      handlers: {
        ...network({ sg2: ['eni-old'] }),
        'CloudFormation.describeStackResource': stackResources({
          ApiWebFunctionNetworkConnector: 'nc-api',
        }),
        'EC2.describeAddresses': async () => ({
          Addresses: [
            address('203.0.113.10', 'eni-new'),
            address('198.51.100.7', 'eni-old'),
          ],
        }),
      },
    })
    expect(await getOutboundIps(ctx)).toEqual([
      {
        name: 'api',
        type: 'webApp',
        addresses: ['203.0.113.10'],
        earlierAddresses: ['198.51.100.7'],
      },
    ])
  })

  it('leaves out addresses with no network interface, which Lambda is releasing', async () => {
    const ctx = given({
      webApps: { api: { entry: 'a.js', vpc: { ...vpc, elasticIp: true } } },
      handlers: {
        ...network(),
        'CloudFormation.describeStackResource': stackResources({
          ApiWebFunctionNetworkConnector: 'nc-api',
        }),
        'EC2.describeAddresses': async () => ({
          Addresses: [
            address('203.0.113.10', 'eni-1'),
            { PublicIp: '198.51.100.7' },
          ],
        }),
      },
    })
    expect(await getOutboundIps(ctx)).toEqual([
      { name: 'api', type: 'webApp', addresses: ['203.0.113.10'] },
    ])
  })

  it('lists every associated address when the interfaces cannot be read', async () => {
    const ctx = given({
      webApps: { api: { entry: 'a.js', vpc: { ...vpc, elasticIp: true } } },
      handlers: {
        ...network(),
        'EC2.describeNetworkInterfaces': async () => {
          throw new Error(
            'not authorized to perform ec2:DescribeNetworkInterfaces',
          )
        },
        'CloudFormation.describeStackResource': stackResources({
          ApiWebFunctionNetworkConnector: 'nc-api',
        }),
        'EC2.describeAddresses': async () => ({
          Addresses: [
            address('203.0.113.10', 'eni-1'),
            address('198.51.100.7', 'eni-2'),
          ],
        }),
      },
    })
    expect(await getOutboundIps(ctx)).toEqual([
      {
        name: 'api',
        type: 'webApp',
        addresses: ['198.51.100.7', '203.0.113.10'],
      },
    ])
    expect(ctx.log.debug).toHaveBeenCalledWith(
      expect.stringContaining('by connector version'),
    )
  })

  it('makes no call without a connector with Elastic IPs', async () => {
    const ctx = given({
      webApps: { site: { entry: 's.js' } },
      handlers: {},
    })
    expect(await getOutboundIps(ctx)).toEqual([])
    expect(ctx.provider.request).not.toHaveBeenCalled()
  })

  it('skips a connector it cannot read, with a debug line', async () => {
    const ctx = given({
      webApps: { api: { entry: 'a.js', vpc: { ...vpc, elasticIp: true } } },
      handlers: {
        'CloudFormation.describeStackResource': stackResources({
          ApiWebFunctionNetworkConnector: 'nc-api',
        }),
        'EC2.describeAddresses': async () => {
          throw new Error('not authorized to perform ec2:DescribeAddresses')
        },
      },
    })
    expect(await getOutboundIps(ctx)).toEqual([])
    expect(ctx.log.debug).toHaveBeenCalledWith(
      expect.stringContaining('outbound IP addresses of api'),
    )
  })

  it('skips a connector that is not deployed yet', async () => {
    const ctx = given({
      webApps: { api: { entry: 'a.js', vpc: { ...vpc, elasticIp: true } } },
      handlers: {
        'CloudFormation.describeStackResource': async () => {
          throw new Error(
            'Resource ApiWebFunctionNetworkConnector does not exist for stack shop-dev',
          )
        },
      },
    })
    expect(await getOutboundIps(ctx)).toEqual([])
  })
})

describe('formatOutboundIps', () => {
  it('names the addresses only earlier connector versions use', () => {
    expect(
      formatOutboundIps([
        {
          name: 'api',
          type: 'webApp',
          addresses: ['203.0.113.10'],
          earlierAddresses: ['198.51.100.7', '198.51.100.9'],
        },
      ]),
    ).toEqual([
      'api: 203.0.113.10 (earlier connector versions still use 198.51.100.7, 198.51.100.9)',
    ])
  })

  it('prints one line per web app or sandbox', () => {
    expect(
      formatOutboundIps([
        {
          name: 'api',
          type: 'webApp',
          addresses: ['203.0.113.10', '203.0.113.24'],
        },
        { name: 'agent', type: 'sandbox', addresses: [] },
      ]),
    ).toEqual(['api: 203.0.113.10, 203.0.113.24', 'agent: none yet'])
  })
})
