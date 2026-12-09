import { ServerlessError } from '@serverless/util'
import { listServiceConnectors } from './service-connectors.js'

const isLiteralList = (value) =>
  Array.isArray(value) &&
  value.length > 0 &&
  value.every((item) => typeof item === 'string')

/**
 * Fail before the stack update when a connector with Elastic IPs is in a VPC
 * without an internet gateway. Lambda would put the connector in `FAILED`
 * (still allocating, and billing, its addresses), and CloudFormation would
 * report only that it "did not stabilize", after a rollback. Best effort: only
 * subnets written as literal IDs, owned by the deploying account (subnets
 * shared from another account through AWS RAM are left to the deploy), and
 * only with permission to read them; anything else is left to the deploy,
 * whose failure message carries Lambda's reason.
 *
 * @param {object} params
 * @param {object} params.serverless
 * @param {object} params.provider - the AWS provider
 * @param {{ debug: Function }} params.log
 */
export async function assertInternetGatewaysForElasticIps({
  serverless,
  provider,
  log,
}) {
  const resources =
    serverless.service.provider.compiledCloudFormationTemplate?.Resources || {}
  for (const { logicalId, path } of listServiceConnectors(serverless)) {
    const egress =
      resources[logicalId]?.Properties?.Configuration?.VpcEgressConfiguration
    if (egress?.ElasticIpConfiguration?.Type !== 'ServiceManaged') continue
    if (!isLiteralList(egress.SubnetIds)) continue

    let vpcIds
    try {
      const [{ Subnets: subnets = [] }, accountId] = await Promise.all([
        provider.request('EC2', 'describeSubnets', {
          SubnetIds: egress.SubnetIds,
        }),
        provider.getAccountId(),
      ])
      if (subnets.some((subnet) => subnet.OwnerId !== accountId)) continue
      vpcIds = [...new Set(subnets.map((subnet) => subnet.VpcId))]
      for (const vpcId of vpcIds) {
        const { InternetGateways: gateways = [] } = await provider.request(
          'EC2',
          'describeInternetGateways',
          { Filters: [{ Name: 'attachment.vpc-id', Values: [vpcId] }] },
        )
        const attached = gateways.some((gateway) =>
          (gateway.Attachments || []).some(
            (attachment) =>
              attachment.VpcId === vpcId && attachment.State === 'available',
          ),
        )
        if (attached) continue
        throw new ServerlessError(
          `${path}.elasticIp needs an internet gateway attached to ${vpcId}, the VPC of its subnets, and a route to it from each subnet. Attach one, or remove elasticIp.`,
          'ELASTIC_IP_NO_INTERNET_GATEWAY',
          { stack: false },
        )
      }
    } catch (error) {
      if (error instanceof ServerlessError) throw error
      log.debug(
        `Skipping the internet gateway check for ${path}: ${error.message}`,
      )
    }
  }
}
