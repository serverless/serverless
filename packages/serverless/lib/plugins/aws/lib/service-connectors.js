import { getWebAppsConfig } from './web-apps.js'
import { getLogicalId } from './resource-naming.js'

/** The connector shared by every web app that inherits `provider.vpc`. */
export const SHARED_WEB_APPS_CONNECTOR_LOGICAL_ID = 'WebAppsNetworkConnector'

/**
 * Whether a `vpc` (the function shape) puts the compute in a VPC: it names
 * subnets or security groups. An empty object counts as unset, because the
 * functions compiler sets an unset `provider.vpc` to `{}` before web apps
 * compile.
 *
 * @param {object} [vpc]
 * @returns {boolean}
 */
export const isVpcConfigured = (vpc) =>
  Boolean(vpc?.subnetIds || vpc?.securityGroupIds)

const sandboxesOf = (serverless) =>
  serverless?.service?.sandboxes ||
  serverless?.configurationInput?.sandboxes ||
  {}

/**
 * Every Lambda network connector the service's stack holds, as the web app
 * and sandbox compilers name them: one per web app with its own `vpc`, one
 * shared by the web apps that inherit `provider.vpc`, one per sandbox with a
 * `vpc`. Each entry says where in serverless.yml it is configured and whether
 * it has Elastic IPs (only ever from a web app's or sandbox's own `vpc`).
 *
 * @param {object} serverless
 * @returns {Array<{ logicalId: string, kind: 'webApp'|'sandbox', name: string,
 *   path: string, elasticIp: boolean, webApps: string[] }>}
 */
export function listServiceConnectors(serverless) {
  const connectors = []
  const providerVpc = serverless?.service?.provider?.vpc
  const sharing = []
  for (const [key, webApp] of Object.entries(
    getWebAppsConfig(serverless) || {},
  )) {
    if (isVpcConfigured(webApp?.vpc)) {
      connectors.push({
        logicalId: getLogicalId(key, 'WebFunctionNetworkConnector'),
        kind: 'webApp',
        name: key,
        path: `webApps.${key}.vpc`,
        elasticIp: webApp.vpc.elasticIp === true,
        webApps: [key],
      })
    } else {
      sharing.push(key)
    }
  }
  if (sharing.length > 0 && isVpcConfigured(providerVpc)) {
    connectors.push({
      logicalId: SHARED_WEB_APPS_CONNECTOR_LOGICAL_ID,
      kind: 'webApp',
      name: sharing.join(', '),
      path: 'provider.vpc',
      elasticIp: false,
      webApps: sharing,
    })
  }
  for (const [name, sandbox] of Object.entries(sandboxesOf(serverless))) {
    if (!sandbox?.vpc) continue
    connectors.push({
      logicalId: getLogicalId(name, 'Connector'),
      kind: 'sandbox',
      name,
      path: `sandboxes.${name}.vpc`,
      elasticIp: sandbox.vpc.elasticIp === true,
      webApps: [],
    })
  }
  return connectors
}
