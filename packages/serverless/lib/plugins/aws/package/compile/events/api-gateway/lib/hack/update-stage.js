import _ from 'lodash'
import { log } from '@serverless/util'
import ServerlessError from '../../../../../../../../serverless-error.js'
import {
  getDesiredRestThrottles,
  planRestThrottleOperations,
} from '../rest-route-throttles.js'

const defaultApiGatewayLogFormat = [
  'requestId: $context.requestId',
  'ip: $context.identity.sourceIp',
  'caller: $context.identity.caller',
  'user: $context.identity.user',
  'requestTime: $context.requestTime',
  'httpMethod: $context.httpMethod',
  'resourcePath: $context.resourcePath',
  'status: $context.status',
  'protocol: $context.protocol',
  'responseLength: $context.responseLength',
].join(', ')
const defaultApiGatewayLogLevel = 'INFO'

// NOTE --> Keep this file in sync with ../stage.js

// NOTE: This code was written since there are problem setting up dedicated CloudFormation
// Stage resource (see https://github.com/serverless/serverless/pull/5692#issuecomment-467849311 for more information).

export default {
  defaultApiGatewayLogLevel,
  async updateStage() {
    const provider = this.state.service.provider
    this.hasTracingConfigured =
      provider.tracing && provider.tracing.apiGateway != null
    this.hasMetricsConfigured =
      provider.apiGateway && provider.apiGateway.metrics != null
    this.hasLogsConfigured = provider.logs && provider.logs.restApi != null
    this.hasTagsConfigured = provider.tags != null || provider.stackTags != null
    const hasStageSettings =
      this.hasTracingConfigured ||
      this.hasLogsConfigured ||
      this.hasTagsConfigured ||
      this.hasMetricsConfigured
    // Routes contributed by native plugins (mcp) are not function events, but
    // their REST API still belongs to the stack and needs reconciling.
    const usesHttp =
      this.serverless.utils.isEventUsed(this.state.service.functions, 'http') ||
      Boolean(
        resolveApiGatewayResource(
          this.serverless.service.provider.compiledCloudFormationTemplate
            ?.Resources,
        ),
      )

    if (!hasStageSettings && !usesHttp) return null

    // this array is used to gather all the patch operations we need to
    // perform on the stage
    this.apiGatewayStagePatchOperations = []
    this.apiGatewayTagResourceParams = []
    this.apiGatewayUntagResourceParams = []
    this.apiGatewayStageState = {}
    this.apiGatewayDeploymentId = null
    this.apiGatewayRestApiId = null
    this.isApiGatewayRestApiFromStack = false
    // Do not update APIGW-wide settings, in case external APIGW is referenced
    this.isExternalRestApi = Boolean(provider.apiGateway?.restApiId)
    if (this.isExternalRestApi) return null

    if (hasStageSettings) await updateStageSettings.call(this)
    if (usesHttp) await reconcileRouteThrottles.call(this)
    return null
  },
}

async function updateStageSettings() {
  await resolveAccountInfo.call(this)
  await resolveRestApiId.call(this)
  if (this.apiGatewayRestApiId) await resolveDeploymentId.call(this)
  if (!this.apiGatewayDeploymentId) {
    // Could not resolve REST API id automatically
    if (
      !this.serverless.utils.isEventUsed(this.state.service.functions, 'http')
    ) {
      return
    }

    if (!this.hasTracingConfigured && !this.hasLogsConfigured) {
      // Do crash if there are no API Gateway customizations to apply
      return
    }

    const errorMessage = [
      'Rest API id could not be resolved.\n',
      'This might be caused by a custom API Gateway configuration.\n\n',
      'In given setup stage specific options such as ',
      '`tracing`, `logs` and `tags` are not supported.\n\n',
      'Please update your configuration (or open up an issue if you feel ',
      "that there's a way to support your setup).",
    ].join('')

    throw new ServerlessError(
      errorMessage,
      'API_GATEWAY_REST_API_ID_NOT_RESOLVED',
    )
  }
  await resolveStage.call(this)
  await ensureStage.call(this)
  handleTracing.call(this)
  handleMetrics.call(this)
  handleLogs.call(this)
  handleTags.call(this)
  await applyUpdates.call(this)
  await addTags.call(this)
  await removeTags.call(this)
  await removeAccessLoggingLogGroup.call(this)
}

async function reconcileRouteThrottles() {
  const desired = getDesiredRestThrottles(this.state.service.functions)
  const stageName = this.provider.getApiGatewayStage()
  let stage
  try {
    if (!this.apiGatewayRestApiId) await resolveRestApiId.call(this)
    if (!this.apiGatewayRestApiId) {
      throw new ServerlessError(
        'Cannot identify the REST API owned by this service.',
        'API_GATEWAY_REST_API_ID_NOT_RESOLVED',
      )
    }
    if (!this.isApiGatewayRestApiFromStack) {
      // Throttles are only ever written to the stack-owned API; a name match
      // may belong to another service, so never clean up its throttles.
      if (!desired.size) return
      throw new ServerlessError(
        "Cannot configure http throttles: the REST API could not be identified from this service's CloudFormation stack.",
        'API_GATEWAY_REST_API_ID_NOT_RESOLVED',
      )
    }
    stage = await this.provider.request('APIGateway', 'getStage', {
      restApiId: this.apiGatewayRestApiId,
      stageName,
    })
  } catch (error) {
    // Without configured throttles, only stale ones from an earlier deploy
    // could need removing; do not fail deployments that never used them.
    if (desired.size) throw error
    log.warning(
      `Could not check REST API stage "${stageName}" for route throttles managed by an earlier deployment: ${error.message}`,
    )
    return
  }

  const patchOperations = planRestThrottleOperations({
    stage: { ...stage, stageName },
    desired,
  })
  if (!patchOperations.length) return
  try {
    await this.provider.request('APIGateway', 'updateStage', {
      restApiId: this.apiGatewayRestApiId,
      stageName,
      patchOperations,
    })
  } catch (error) {
    throw new ServerlessError(
      `CloudFormation deployment succeeded, but updating http route throttles on REST API stage "${stageName}" failed: ${error.message}. Fix the cause and deploy again to retry.`,
      'API_GATEWAY_THROTTLE_UPDATE_FAILED',
    )
  }
}

async function resolveAccountInfo() {
  return this.provider.getAccountInfo().then((account) => {
    this.accountId = account.accountId
    this.partition = account.partition
  })
}

// The REST API this service deploys is the one a Deployment references; other
// REST APIs declared in `resources` are not deployed by the Framework.
function resolveApiGatewayResource(resources = {}) {
  const deployedApiIds = new Set()
  for (const resource of Object.values(resources)) {
    if (resource?.Type !== 'AWS::ApiGateway::Deployment') continue
    const id = resource.Properties?.RestApiId?.Ref
    if (resources[id]?.Type === 'AWS::ApiGateway::RestApi')
      deployedApiIds.add(id)
  }
  return deployedApiIds.size === 1 ? [...deployedApiIds][0] : null
}

async function resolveRestApiId() {
  const resources =
    this.serverless.service.provider.compiledCloudFormationTemplate.Resources
  const logicalResourceId = resolveApiGatewayResource(resources)
  if (logicalResourceId) {
    const { StackResourceDetail } = await this.provider.request(
      'CloudFormation',
      'describeStackResource',
      {
        StackName: this.provider.naming.getStackName(),
        LogicalResourceId: logicalResourceId,
      },
    )
    if (
      StackResourceDetail?.ResourceType !== 'AWS::ApiGateway::RestApi' ||
      !StackResourceDetail.PhysicalResourceId
    ) {
      throw new ServerlessError(
        `Cannot identify the REST API owned by CloudFormation resource "${logicalResourceId}".`,
        'API_GATEWAY_REST_API_ID_NOT_RESOLVED',
      )
    }
    this.apiGatewayRestApiId = StackResourceDetail.PhysicalResourceId
    this.isApiGatewayRestApiFromStack = true
    return
  }

  // If there are 'http' events, assume that there is API Gateway configured
  // it's just probably hidden in nested stack (some rely on plugins that split stacks)
  if (!this.serverless.utils.isEventUsed(this.state.service.functions, 'http'))
    return
  const apiName = this.provider.naming.getApiGatewayName()
  const matches = []
  let position
  do {
    const result = await this.provider.request('APIGateway', 'getRestApis', {
      position,
      limit: 500,
    })
    matches.push(...result.items.filter((api) => api.name === apiName))
    position = result.position
  } while (position)
  if (matches.length > 1) {
    throw new ServerlessError(
      `Cannot identify the REST API for stage updates: ${matches.length} REST APIs are named "${apiName}" (${matches.map(({ id }) => id).join(', ')}). Rename or remove the APIs that do not belong to this service.`,
      'API_GATEWAY_REST_API_ID_AMBIGUOUS',
    )
  }
  this.apiGatewayRestApiId = matches[0]?.id ?? null
}

async function resolveStage() {
  const restApiId = this.apiGatewayRestApiId

  return this.provider
    .request('APIGateway', 'getStage', {
      restApiId,
      stageName: this.provider.getApiGatewayStage(),
    })
    .then((res) => {
      this.apiGatewayStageState = res
    })
    .catch(() => {
      // fail silently...
    })
}

async function resolveDeploymentId() {
  if (!Object.keys(this.apiGatewayStageState).length) {
    const restApiId = this.apiGatewayRestApiId

    return this.provider
      .request('APIGateway', 'getDeployments', {
        restApiId,
        limit: 500,
      })
      .then((res) => {
        if (res.items.length) {
          // there will ever only be 1 deployment associated
          const deployment = res.items.shift()
          return deployment.id
        }
        return null
      })
      .then((deploymentId) => {
        this.apiGatewayDeploymentId = deploymentId
      })
  }

  return Promise.resolve()
}

async function ensureStage() {
  if (!Object.keys(this.apiGatewayStageState).length) {
    const restApiId = this.apiGatewayRestApiId
    const deploymentId = this.apiGatewayDeploymentId

    return this.provider.request('APIGateway', 'createStage', {
      deploymentId,
      restApiId,
      stageName: this.provider.getApiGatewayStage(),
    })
  }

  return Promise.resolve()
}

function handleTracing() {
  if (!this.hasTracingConfigured) return
  const tracingEnabled = this.state.service.provider.tracing.apiGateway

  let operation = { op: 'replace', path: '/tracingEnabled', value: 'false' }
  if (tracingEnabled) {
    operation = { op: 'replace', path: '/tracingEnabled', value: 'true' }
  }
  this.apiGatewayStagePatchOperations.push(operation)
}

function handleMetrics() {
  if (!this.hasMetricsConfigured) return
  const metricsEnabled = this.state.service.provider.apiGateway.metrics

  const operation = {
    op: 'replace',
    path: '/*/*/metrics/enabled',
    value: metricsEnabled ? 'true' : 'false',
  }
  this.apiGatewayStagePatchOperations.push(operation)
}

function handleLogs() {
  if (!this.hasLogsConfigured) return
  const logs = this.state.service.provider.logs.restApi
  const ops = this.apiGatewayStagePatchOperations

  let operations = [
    { op: 'replace', path: '/*/*/logging/dataTrace', value: 'false' },
    { op: 'replace', path: '/*/*/logging/loglevel', value: 'OFF' },
  ]

  if (logs) {
    const service = this.state.service.service
    const stage = this.provider.getApiGatewayStage()
    const region = this.options.region
    const partition = this.partition
    const logGroupName = `/aws/api-gateway/${service}-${stage}`

    operations = []

    let logFormat = defaultApiGatewayLogFormat
    if (logs.format) {
      logFormat = logs.format
    }

    const executionLogging =
      logs.executionLogging == null ? true : logs.executionLogging

    let level = defaultApiGatewayLogLevel
    if (!executionLogging) {
      level = 'OFF'
    } else if (logs.level) {
      level = logs.level
    }

    const accessLogging = logs.accessLogging == null ? true : logs.accessLogging

    if (accessLogging) {
      const resourceArn = `arn:${partition}:logs:${region}:${this.accountId}:log-group:${logGroupName}`
      const destinationArn = {
        op: 'replace',
        path: '/accessLogSettings/destinationArn',
        value: resourceArn,
      }
      const format = {
        op: 'replace',
        path: '/accessLogSettings/format',
        value: logFormat,
      }

      operations.push(destinationArn, format)
    } else {
      // this is required to remove any existing log setting
      operations.push({
        op: 'remove',
        path: '/accessLogSettings',
      })
    }

    const fullExecutionData =
      logs.fullExecutionData == null ? true : logs.fullExecutionData
    operations.push({
      op: 'replace',
      path: '/*/*/logging/dataTrace',
      value: String(Boolean(fullExecutionData)),
    })

    operations.push({
      op: 'replace',
      path: '/*/*/logging/loglevel',
      value: level,
    })
  }

  ops.push(...operations)
}

function handleTags() {
  if (!this.hasTagsConfigured) return
  const provider = this.state.service.provider
  const tagsMerged = _.mapValues(
    Object.assign({}, provider.stackTags, provider.tags),
    (v) => String(v),
  )
  const currentTags = this.apiGatewayStageState.tags || {}
  const tagKeysToBeRemoved = Object.keys(currentTags).filter(
    (currentKey) =>
      !currentKey.startsWith('aws:') &&
      typeof tagsMerged[currentKey] !== 'string',
  )

  const restApiId = this.apiGatewayRestApiId
  const stageName = this.provider.getApiGatewayStage()
  const region = this.options.region
  const partition = this.partition
  const resourceArn = `arn:${partition}:apigateway:${region}::/restapis/${restApiId}/stages/${stageName}`

  if (tagKeysToBeRemoved.length > 0) {
    this.apiGatewayUntagResourceParams.push({
      resourceArn,
      tagKeys: tagKeysToBeRemoved,
    })
  }
  if (
    !_.isEqual(currentTags, tagsMerged) &&
    Object.keys(tagsMerged).length > 0
  ) {
    this.apiGatewayTagResourceParams.push({
      resourceArn,
      tags: tagsMerged,
    })
  }
}

async function addTags() {
  const requests = this.apiGatewayTagResourceParams.map((tagResourceParam) =>
    this.provider.request('APIGateway', 'tagResource', tagResourceParam),
  )
  return Promise.all(requests)
}

async function removeTags() {
  const requests = this.apiGatewayUntagResourceParams.map(
    (untagResourceParam) =>
      this.provider.request('APIGateway', 'untagResource', untagResourceParam),
  )
  return Promise.all(requests)
}

function applyUpdates() {
  const restApiId = this.apiGatewayRestApiId
  const patchOperations = this.apiGatewayStagePatchOperations

  if (patchOperations.length) {
    return this.provider.request('APIGateway', 'updateStage', {
      restApiId,
      stageName: this.provider.getApiGatewayStage(),
      patchOperations,
    })
  }

  return Promise.resolve()
}

async function removeAccessLoggingLogGroup() {
  const service = this.state.service.service
  const provider = this.state.service.provider
  const stage = this.provider.getApiGatewayStage()
  const logGroupName = `/aws/api-gateway/${service}-${stage}`

  let accessLogging = provider.logs && provider.logs.restApi

  if (accessLogging) {
    accessLogging =
      accessLogging.accessLogging == null ? true : accessLogging.accessLogging
  }

  // if there are no logs setup (or the user has disabled them) we need to
  // ensure that the log group is removed. Otherwise we'll run into duplicate
  // log group name issues when logs are enabled again
  if (!accessLogging) {
    return this.provider
      .request('CloudWatchLogs', 'deleteLogGroup', {
        logGroupName,
      })
      .catch(() => {
        // fail silently...
      })
  }

  return Promise.resolve()
}
