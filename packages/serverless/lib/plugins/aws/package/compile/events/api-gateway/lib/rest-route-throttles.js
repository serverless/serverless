import jsyaml from 'js-yaml'
import { log } from '@serverless/util'
import ServerlessError from '../../../../../../../serverless-error.js'
import { addCustomResourceToService } from '../../../../../custom-resources/index.js'

const DEFAULT_LOG_LEVEL = 'INFO'
// The custom resource records the routes it manages in this stage variable,
// whose value API Gateway caps at 512 characters.
const OWNERSHIP_VARIABLE = 'slsManagedRouteThrottles'
const MAX_STAGE_VARIABLE_LENGTH = 512

const routeId = (method, resourcePath) =>
  `${method.toUpperCase()} ${resourcePath}`

/**
 * Collects the configured REST route throttles from service functions, using
 * the REST compiler's path and method normalization.
 *
 * @returns {Map<string, {method: string, resourcePath: string, rateLimit: number, burstLimit: number}>}
 */
export const getDesiredRestThrottles = (functions = {}) => {
  const throttles = new Map()
  for (const functionObject of Object.values(functions || {})) {
    for (const event of functionObject?.events || []) {
      if (!event?.http || typeof event.http !== 'object') continue
      const { throttle } = event.http
      if (!throttle) continue
      const method = event.http.method.toUpperCase()
      const path = event.http.path.replace(/^\//, '').replace(/\/$/, '')
      const resourcePath = `/${path}`
      throttles.set(routeId(method, resourcePath), {
        method,
        resourcePath,
        rateLimit: throttle.rateLimit,
        burstLimit: throttle.burstLimit,
      })
    }
  }
  return throttles
}

/**
 * The stage-wide method settings the service configures, as the post-deploy
 * stage update applies them to `*\/*`. A throttled route's own method setting
 * carries them too; the custom resource reads any others from the stage.
 */
export const getConfiguredStageSettings = (provider) => {
  const settings = {}
  if (provider.apiGateway?.metrics != null) {
    settings.MetricsEnabled = Boolean(provider.apiGateway.metrics)
  }
  const logs = provider.logs?.restApi
  if (logs != null) {
    if (!logs) {
      settings.LoggingLevel = 'OFF'
      settings.DataTraceEnabled = false
    } else {
      const executionLogging = logs.executionLogging ?? true
      settings.LoggingLevel = executionLogging
        ? logs.level || DEFAULT_LOG_LEVEL
        : 'OFF'
      settings.DataTraceEnabled = Boolean(logs.fullExecutionData ?? true)
    }
  }
  return settings
}

const findDeploymentLogicalId = (resources, restApiLogicalId) =>
  Object.entries(resources).find(
    ([, resource]) =>
      resource?.Type === 'AWS::ApiGateway::Deployment' &&
      resource.Properties?.RestApiId?.Ref === restApiLogicalId,
  )?.[0]

/**
 * Adds the custom resource that applies `throttles` to the stack-owned REST
 * API stage within the stack update, so CloudFormation serializes, rolls back
 * and removes them with the rest of the stack.
 */
export async function addRouteThrottlesResource(throttles) {
  const { naming } = this.provider
  const { Resources } =
    this.serverless.service.provider.compiledCloudFormationTemplate
  const restApiLogicalId = naming.getRestApiLogicalId()
  const stageName = this.provider.getApiGatewayStage()
  const stageSettings = getConfiguredStageSettings(
    this.serverless.service.provider,
  )
  const deploymentLogicalId = findDeploymentLogicalId(
    Resources,
    restApiLogicalId,
  )
  const dependsOn = [
    deploymentLogicalId,
    // Route logging needs the account's CloudWatch role, which this sets up.
    naming.getCustomResourceApiGatewayAccountCloudWatchRoleResourceLogicalId(),
  ].filter((logicalId) => logicalId && Resources[logicalId])

  const resource = {
    Type: 'Custom::ApiGatewayRouteThrottles',
    Version: '1.0',
    Properties: {
      ServiceToken: {
        'Fn::GetAtt': [
          naming.getCustomResourceApiGatewayRouteThrottlesHandlerFunctionLogicalId(),
          'Arn',
        ],
      },
      RestApiId: { Ref: restApiLogicalId },
      StageName: stageName,
      Throttles: [...throttles.values()].map((throttle) => ({
        Method: throttle.method,
        ResourcePath: throttle.resourcePath,
        RateLimit: throttle.rateLimit,
        BurstLimit: throttle.burstLimit,
      })),
      ...(Object.keys(stageSettings).length && {
        StageSettings: stageSettings,
      }),
    },
  }
  Resources[
    naming.getCustomResourceApiGatewayRouteThrottlesResourceLogicalId()
  ] = resource

  await addCustomResourceToService(
    this.provider,
    'apiGatewayRouteThrottles',
    [],
  )

  // The stage permission is a policy of its own that the custom resource
  // depends on, not a statement of the shared custom resources role: when an
  // update or `serverless rollback` drops the resource, the shared role's
  // statements change first, while the resource is deleted only in cleanup.
  // A dependency makes CloudFormation delete the resource before the policy.
  const roleLogicalId = naming.getCustomResourcesRoleLogicalId()
  if (Resources[roleLogicalId]) {
    const policyLogicalId =
      naming.getCustomResourceApiGatewayRouteThrottlesPolicyLogicalId()
    Resources[policyLogicalId] = {
      Type: 'AWS::IAM::Policy',
      Properties: {
        PolicyName: {
          'Fn::Join': [
            '-',
            [
              this.provider.getStage(),
              this.serverless.service.service,
              'apigw-route-throttles',
            ],
          ],
        },
        Roles: [{ Ref: roleLogicalId }],
        PolicyDocument: {
          Version: '2012-10-17',
          Statement: [
            {
              Effect: 'Allow',
              Action: ['apigateway:GET', 'apigateway:PATCH'],
              // Any stage: after a stage rename or API replacement,
              // CloudFormation deletes the old resource, which must still
              // reach the old stage.
              Resource: {
                'Fn::Sub':
                  'arn:${AWS::Partition}:apigateway:${AWS::Region}::/restapis/*/stages/*',
              },
            },
          ],
        },
      },
    }
    dependsOn.push(policyLogicalId)
  }
  // The stage exists, and points at this deployment, once it completes.
  if (dependsOn.length) resource.DependsOn = dependsOn
}

/**
 * Compiles the route throttles custom resource when the service throttles any
 * REST route.
 */
export async function compileRouteThrottles() {
  const throttles = getDesiredRestThrottles(this.serverless.service.functions)
  if (!throttles.size) return
  const recorded = Buffer.from(
    JSON.stringify([...throttles.keys()].sort()),
  ).toString('base64url')
  if (recorded.length > MAX_STAGE_VARIABLE_LENGTH) {
    throw new ServerlessError(
      `Too many throttled http routes to record in stage variable "${OWNERSHIP_VARIABLE}". Reduce the number of throttled routes.`,
      'API_GATEWAY_THROTTLE_OWNERSHIP_TOO_LARGE',
    )
  }
  await addRouteThrottlesResource.call(this, throttles)
}

const parseTemplate = (body) => {
  if (typeof body !== 'string') return body
  try {
    return JSON.parse(body)
  } catch {
    return jsyaml.load(body)
  }
}

/**
 * When the last REST throttle is removed, keeps the custom resource for one
 * more deployment with no throttles. Its removal is then an update that rolls
 * back on failure, rather than a delete in the stack's cleanup phase, where a
 * failure does not roll back. The following deployment drops the empty
 * resource, whose delete has nothing left to remove.
 */
export async function retainRouteThrottlesForCleanup() {
  const { naming } = this.provider
  const provider = this.serverless.service.provider
  const { Resources } = provider.compiledCloudFormationTemplate
  const logicalId =
    naming.getCustomResourceApiGatewayRouteThrottlesResourceLogicalId()
  if (Resources[logicalId] || provider.apiGateway?.restApiId) return
  if (
    Resources[naming.getRestApiLogicalId()]?.Type !== 'AWS::ApiGateway::RestApi'
  )
    return

  let deployed
  try {
    const { TemplateBody } = await this.provider.request(
      'CloudFormation',
      'getTemplate',
      { StackName: naming.getStackName(), TemplateStage: 'Original' },
    )
    deployed = parseTemplate(TemplateBody)?.Resources?.[logicalId]
  } catch (error) {
    if (error.message?.includes('does not exist')) return
    log.warning(
      `Could not read the deployed CloudFormation template to check for REST route throttles to remove (${error.message}). Any removed throttles are cleaned up after the stack update, where a failure does not roll the update back.`,
    )
    return
  }
  if (!deployed?.Properties?.Throttles?.length) return
  await addRouteThrottlesResource.call(this, new Map())
}
