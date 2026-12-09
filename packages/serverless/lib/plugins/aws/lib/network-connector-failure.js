const CONNECTOR_TYPE = 'AWS::Lambda::NetworkConnector'

const NO_INTERNET_GATEWAY_HINT =
  'vpc.elasticIp needs an internet gateway attached to the VPC of the subnets, and a route to it from each subnet. Attach one, or remove elasticIp.'

/**
 * What Lambda says about a network connector that failed to create or update.
 * CloudFormation reports only that the connector "did not stabilize"; the
 * reason is on the connector itself. A connector with Elastic IPs in a VPC
 * without an internet gateway gets what to change, and its own error code.
 * Best effort: without the connector (already deleted, or no permission to
 * read it) the CloudFormation message stands alone.
 *
 * @param {object} provider - the AWS provider
 * @param {object} event - the failed stack event
 * @returns {Promise<{ context: string, code?: string } | undefined>}
 */
export async function getNetworkConnectorFailureContext(provider, event) {
  if (event.ResourceType !== CONNECTOR_TYPE || !event.PhysicalResourceId) {
    return undefined
  }
  let connector
  try {
    connector = await provider.request(
      'LambdaCore',
      'getNetworkConnector',
      { Identifier: event.PhysicalResourceId },
      { sdkVersion: 3 },
    )
  } catch {
    return undefined
  }
  const reason = connector?.StateReason || connector?.LastUpdateStatusReason
  if (!reason) return undefined
  if (
    connector.StateReasonCode === 'InternetGatewayNotAttached' ||
    connector.LastUpdateStatusReasonCode === 'InternetGatewayNotAttached'
  ) {
    return {
      context: `Lambda reports: ${reason}\n${NO_INTERNET_GATEWAY_HINT}`,
      code: 'ELASTIC_IP_NO_INTERNET_GATEWAY',
    }
  }
  return { context: `Lambda reports: ${reason}` }
}
