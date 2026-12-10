import { describe, expect, it } from '@jest/globals'
import { listServiceConnectors } from '../../../../../../lib/plugins/aws/lib/service-connectors.js'

const vpc = { subnetIds: ['subnet-1'], securityGroupIds: ['sg-1'] }
const given = (service) => ({ service: { provider: {}, ...service } })

describe('listServiceConnectors', () => {
  it('lists none for a service without web apps or sandboxes in a VPC', () => {
    expect(
      listServiceConnectors(
        given({ provider: { vpc }, webApps: {}, sandboxes: { a: {} } }),
      ),
    ).toEqual([])
  })

  it('lists web apps with their own vpc, the shared provider.vpc connector and sandboxes', () => {
    expect(
      listServiceConnectors(
        given({
          provider: { vpc: { ...vpc, elasticIp: true } },
          webApps: {
            api: { entry: 'a.js', vpc: { ...vpc, elasticIp: true } },
            site: { entry: 's.js' },
            'my-admin': { entry: 'm.js' },
          },
          sandboxes: {
            runner: { vpc: { ...vpc, elasticIp: true } },
            plain: {},
          },
        }),
      ),
    ).toEqual([
      {
        logicalId: 'ApiWebFunctionNetworkConnector',
        kind: 'webApp',
        name: 'api',
        path: 'webApps.api.vpc',
        elasticIp: true,
        webApps: ['api'],
      },
      {
        logicalId: 'WebAppsNetworkConnector',
        kind: 'webApp',
        name: 'site, my-admin',
        path: 'provider.vpc',
        elasticIp: false,
        webApps: ['site', 'my-admin'],
      },
      {
        logicalId: 'RunnerConnector',
        kind: 'sandbox',
        name: 'runner',
        path: 'sandboxes.runner.vpc',
        elasticIp: true,
        webApps: [],
      },
    ])
  })

  it('compiles no shared connector without provider.vpc subnets or security groups', () => {
    expect(
      listServiceConnectors(
        given({ provider: { vpc: {} }, webApps: { site: { entry: 's.js' } } }),
      ),
    ).toEqual([])
  })
})
