import { ServerlessError } from '@serverless/util'

const has = (vpc) =>
  vpc != null && typeof vpc === 'object' && 'elasticIp' in vpc

/**
 * Elastic IPs exist only on Lambda network connectors, which web apps and
 * sandboxes use. `provider.vpc` and `functions.*.vpc` don't take the key: the
 * schema rejects it, but with `configValidationMode: warn` (the default) that
 * is only a warning, and the key would do nothing. Any value is rejected, as
 * the key has no meaning there.
 *
 * @param {object} params
 * @param {object} params.provider - `provider`
 * @param {Record<string, object>} params.functions - `functions`
 */
export function assertElasticIpPlacement({ provider, functions }) {
  if (has(provider?.vpc)) {
    throw new ServerlessError(
      'provider.vpc.elasticIp: set elasticIp on the vpc of each web app or sandbox that needs it. provider.vpc also configures functions, which have no internet access in the public subnets Elastic IPs need.',
      'ELASTIC_IP_NOT_ON_PROVIDER_VPC',
      { stack: false },
    )
  }
  for (const [name, functionObject] of Object.entries(functions || {})) {
    if (!has(functionObject?.vpc)) continue
    throw new ServerlessError(
      `functions.${name}.vpc.elasticIp: Elastic IPs work only for web apps and sandboxes. A function needs a NAT gateway for a fixed outbound IP address.`,
      'ELASTIC_IP_NOT_FOR_FUNCTIONS',
      { stack: false },
    )
  }
}
