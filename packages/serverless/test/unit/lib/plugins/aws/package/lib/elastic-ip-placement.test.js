import { describe, expect, it } from '@jest/globals'
import { assertElasticIpPlacement } from '../../../../../../../lib/plugins/aws/package/lib/elastic-ip-placement.js'

const vpc = { subnetIds: ['subnet-1'], securityGroupIds: ['sg-1'] }

describe('assertElasticIpPlacement', () => {
  it('accepts a service with no elasticIp on provider.vpc or functions', () => {
    expect(() =>
      assertElasticIpPlacement({
        provider: { vpc },
        functions: { worker: { vpc }, other: { vpc: false }, plain: {} },
      }),
    ).not.toThrow()
  })

  it.each([false, true])(
    'rejects functions.<name>.vpc.elasticIp: %s',
    (elasticIp) => {
      expect(() =>
        assertElasticIpPlacement({
          provider: {},
          functions: { worker: { vpc: { ...vpc, elasticIp } } },
        }),
      ).toThrow(
        expect.objectContaining({
          code: 'ELASTIC_IP_NOT_FOR_FUNCTIONS',
          message:
            'functions.worker.vpc.elasticIp: Elastic IPs work only for web apps and sandboxes. A function needs a NAT gateway for a fixed outbound IP address.',
        }),
      )
    },
  )

  it('rejects provider.vpc.elasticIp', () => {
    expect(() =>
      assertElasticIpPlacement({
        provider: { vpc: { ...vpc, elasticIp: true } },
        functions: {},
      }),
    ).toThrow(
      expect.objectContaining({
        code: 'ELASTIC_IP_NOT_ON_PROVIDER_VPC',
        message:
          'provider.vpc.elasticIp: set elasticIp on the vpc of each web app or sandbox that needs it. provider.vpc also configures functions, which have no internet access in the public subnets Elastic IPs need.',
      }),
    )
  })

  it('reports provider.vpc before functions', () => {
    expect(() =>
      assertElasticIpPlacement({
        provider: { vpc: { ...vpc, elasticIp: true } },
        functions: { worker: { vpc: { ...vpc, elasticIp: true } } },
      }),
    ).toThrow(
      expect.objectContaining({ code: 'ELASTIC_IP_NOT_ON_PROVIDER_VPC' }),
    )
  })
})
