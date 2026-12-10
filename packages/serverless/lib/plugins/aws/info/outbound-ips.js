import { listServiceConnectors } from '../lib/service-connectors.js'

/** The connector ID in a connector ARN, versioned or not. */
const connectorIdOf = (arn) => /:network-connector:([^:]+)/.exec(arn ?? '')?.[1]

const byAddress = (a, b) => a.localeCompare(b, 'en', { numeric: true })

const sameMembers = (a = [], b = []) =>
  a.length === b.length && a.every((item) => b.includes(item))

/**
 * The Elastic IP addresses of each web app and sandbox connector that has
 * them, for users to allowlist. CloudFormation exposes no attribute for them:
 * Lambda tags each address with its connector's ID.
 *
 * Addresses carry no connector version. Lambda gives a version network
 * interfaces of its own, and versions with the same subnets and security
 * groups share them, so an address belongs to the latest version when its
 * interface is in one of the latest version's subnets with exactly its
 * security groups. The others (`earlierAddresses`) belong only to earlier
 * versions that are still kept. An address with no interface is being
 * released and is left out. When the interfaces can't be read, every
 * associated address is listed as the connector's.
 *
 * A connector that isn't deployed, or can't be read, is left out with a debug
 * line: the listing never fails a command.
 *
 * @param {object} params
 * @param {object} params.serverless
 * @param {object} params.provider - the AWS provider
 * @param {{ debug: Function }} params.log
 * @returns {Promise<Array<{ name: string, type: 'webApp'|'sandbox',
 *   addresses: string[], earlierAddresses?: string[] }>>}
 */
export async function getOutboundIps({ serverless, provider, log }) {
  const connectors = listServiceConnectors(serverless).filter(
    (connector) => connector.elasticIp,
  )
  const results = await Promise.all(
    connectors.map(async ({ logicalId, kind, name }) => {
      try {
        const { StackResourceDetail: detail } = await provider.request(
          'CloudFormation',
          'describeStackResource',
          {
            StackName: provider.naming.getStackName(),
            LogicalResourceId: logicalId,
          },
        )
        const connectorArn = detail?.PhysicalResourceId
        const connectorId = connectorIdOf(connectorArn)
        if (!connectorId) return undefined
        const { Addresses: found = [] } = await provider.request(
          'EC2',
          'describeAddresses',
          {
            Filters: [
              {
                Name: 'tag:aws:lambda:networkConnectorId',
                Values: [connectorId],
              },
            ],
          },
        )
        const associated = found.filter(
          (address) => address.PublicIp && address.NetworkInterfaceId,
        )
        const { latest, earlier } = await splitByLatestVersion(
          provider,
          connectorArn.replace(/:\d+$/, ''),
          associated,
        ).catch((error) => {
          log.debug(
            `Could not tell the outbound IP addresses of ${name} by connector version: ${error.message}`,
          )
          return { latest: associated, earlier: [] }
        })
        const ips = (list) => list.map((a) => a.PublicIp).sort(byAddress)
        return {
          name,
          type: kind,
          addresses: ips(latest),
          ...(earlier.length && { earlierAddresses: ips(earlier) }),
        }
      } catch (error) {
        log.debug(
          `Could not list the outbound IP addresses of ${name}: ${error.message}`,
        )
        return undefined
      }
    }),
  )
  return results.filter(Boolean)
}

// The addresses whose network interface the connector's latest version uses,
// and the rest
const splitByLatestVersion = async (provider, connectorArn, addresses) => {
  if (addresses.length === 0) return { latest: [], earlier: [] }
  const [connector, { NetworkInterfaces: interfaces = [] }] = await Promise.all(
    [
      provider.request(
        'LambdaCore',
        'getNetworkConnector',
        { Identifier: connectorArn },
        { sdkVersion: 3 },
      ),
      provider.request('EC2', 'describeNetworkInterfaces', {
        NetworkInterfaceIds: addresses.map((a) => a.NetworkInterfaceId),
      }),
    ],
  )
  const config = connector?.Configuration?.VpcEgressConfiguration
  if (!config) throw new Error('the connector has no VPC configuration')
  const isLatest = new Set(
    interfaces
      .filter(
        (eni) =>
          config.SubnetIds?.includes(eni.SubnetId) &&
          sameMembers(
            (eni.Groups ?? []).map((group) => group.GroupId),
            config.SecurityGroupIds,
          ),
      )
      .map((eni) => eni.NetworkInterfaceId),
  )
  return {
    latest: addresses.filter((a) => isLatest.has(a.NetworkInterfaceId)),
    earlier: addresses.filter((a) => !isLatest.has(a.NetworkInterfaceId)),
  }
}

/**
 * The `outbound ips` section lines: `<name>: <address>, <address>`, and the
 * addresses that only earlier, still kept connector versions use.
 *
 * @param {Array<{ name: string, addresses: string[],
 *   earlierAddresses?: string[] }>} outboundIps
 * @returns {string[]}
 */
export const formatOutboundIps = (outboundIps) =>
  outboundIps.map(({ name, addresses, earlierAddresses }) => {
    const note = earlierAddresses?.length
      ? ` (earlier connector versions still use ${earlierAddresses.join(', ')})`
      : ''
    return `${name}: ${addresses.length ? addresses.join(', ') : 'none yet'}${note}`
  })
