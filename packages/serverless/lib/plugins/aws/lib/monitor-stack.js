import wait from 'timers-ext/promise/sleep.js'
import ServerlessError from '../../../serverless-error.js'
import { getCustomerManagedRuntimeFailureContext } from './customer-managed-runtime.js'
import { log, progress, style } from '@serverless/util'
import getMonitoringFrequency from '../utils/get-monitoring-frequency.js'
import { WEB_FUNCTION_QUOTA_CONTEXT, serviceHasWebApps } from './web-apps.js'
import { getSandboxVersionLimitContext } from '../sandboxes/utils/failure-context.js'
import { getFunctionReplacementContext } from './function-replacement-context.js'
import { getEventSourceMappingReplacementContext } from './event-source-mapping-replacement-context.js'
import { getCloudExtensionsFailureContext } from '../cloud-extensions/hints.js'
import { getNetworkConnectorFailureContext } from './network-connector-failure.js'

const mainProgress = progress.get('main')
const validStatuses = new Set([
  'CREATE_COMPLETE',
  'UPDATE_COMPLETE',
  'DELETE_COMPLETE',
])

const normalizerPattern = /(?<!^)([A-Z])/g
const resourceTypePattern =
  /^(?<domain>[^:]+)::(?<service>[^:]+)(?:::(?<method>.+))?$/
const resourceTypeToErrorCodePostfix = (resourceType) => {
  const { domain, service, method } =
    resourceType.match(resourceTypePattern).groups
  if (domain !== 'AWS')
    return `_${domain.replace(normalizerPattern, '_$1').toUpperCase()}`
  return `_${service.replace(normalizerPattern, '_$1')}_${method.replace(
    normalizerPattern,
    '_$1',
  )}`.toUpperCase()
}

/**
 * The lines to add to a failed resource's reason, if any: a Web Function
 * resource that failed on a quota or limit gets the command that shows the
 * account's Web Function quotas, a sandbox image at its version limit gets
 * how to prune old versions, and a function that would need replacing under
 * its custom name gets which settings are fixed at creation and how to change
 * them, and so does an event source mapping that collides with the mapping it
 * replaces. A Cloud Extensions failure gets what to change in cloudExtensions.
 */
const getFailureContext = (serverless, event) => {
  if (
    serviceHasWebApps(serverless) &&
    event.ResourceType?.startsWith('AWS::Lambda::WebFunction') &&
    /quota|limit exceeded/i.test(event.ResourceStatusReason ?? '')
  ) {
    return WEB_FUNCTION_QUOTA_CONTEXT
  }
  return (
    getSandboxVersionLimitContext(serverless, event) ??
    getCustomerManagedRuntimeFailureContext(serverless, event) ??
    getCloudExtensionsFailureContext(serverless, event) ??
    getFunctionReplacementContext(event) ??
    getEventSourceMappingReplacementContext(event)
  )
}

const isOwnStackEvent = (event) =>
  event.ResourceType === 'AWS::CloudFormation::Stack' &&
  event.StackName === event.LogicalResourceId

/**
 * Index of the event that starts the current operation, given the index of its
 * newest stack-level <ACTION>_IN_PROGRESS event in a newest-first list: the
 * oldest such event of the stack itself that is newer than the stack's
 * previous event with another status.
 */
const findOperationStart = (stackEvents, index, action) => {
  const startStatus = `${action.toUpperCase()}_IN_PROGRESS`
  let start = index
  for (let i = index + 1; i < stackEvents.length; i++) {
    if (!isOwnStackEvent(stackEvents[i])) continue
    if (stackEvents[i].ResourceStatus !== startStatus) break
    start = i
  }
  return start
}

export default {
  async checkStackProgress(
    action,
    cfData,
    stackUrl,
    options,
    {
      loggedEventIds = new Set(),
      stackStatus = null,
      stackLatestError = null,
      firstEventId = null,
      completedResources = new Set(),
    },
  ) {
    return wait(getMonitoringFrequency(options.frequency))
      .then(() =>
        this.provider
          .request('CloudFormation', 'describeStackEvents', {
            StackName: cfData.StackId,
          })
          .then(
            async ({ StackEvents: stackEvents }) => {
              if (!stackEvents.length) return

              // Resolve only events applicable to current deployment
              stackEvents.some((event, index) => {
                if (firstEventId) {
                  if (event.EventId !== firstEventId) return false
                } else {
                  if (event.ResourceType !== 'AWS::CloudFormation::Stack')
                    return false
                  if (
                    event.ResourceStatus !==
                    `${action.toUpperCase()}_IN_PROGRESS`
                  )
                    return false
                  // An Express mode create adds a second stack-level
                  // CREATE_IN_PROGRESS event near its end: the operation
                  // starts at the oldest one since the previous operation
                  index = findOperationStart(stackEvents, index, action)
                  firstEventId = stackEvents[index].EventId
                }
                stackEvents = stackEvents.slice(0, index + 1)
                return true
              })
              stackEvents.reverse()

              // Loop through stack events
              stackEvents.forEach((event) => {
                if (loggedEventIds.has(event.EventId)) return
                const eventStatus = event.ResourceStatus || null
                // Keep track of stack status
                if (
                  event.ResourceType === 'AWS::CloudFormation::Stack' &&
                  event.StackName === event.LogicalResourceId
                ) {
                  stackStatus = eventStatus
                }
                // Keep track of first failed event
                if (
                  eventStatus &&
                  (eventStatus.endsWith('FAILED') ||
                    eventStatus === 'UPDATE_ROLLBACK_IN_PROGRESS' ||
                    // Stack-level DELETE_IN_PROGRESS indicates creation failure
                    (action !== 'delete' &&
                      eventStatus === 'DELETE_IN_PROGRESS' &&
                      event.ResourceType === 'AWS::CloudFormation::Stack' &&
                      event.StackName === event.LogicalResourceId)) &&
                  stackLatestError === null
                ) {
                  stackLatestError = event
                }
                // Log stack events
                log.info(
                  style.aside(
                    `  ${eventStatus} - ${event.ResourceType} - ${event.LogicalResourceId}`,
                  ),
                )

                if (
                  event.ResourceType !== 'AWS::CloudFormation::Stack' &&
                  eventStatus &&
                  eventStatus.endsWith('COMPLETE')
                ) {
                  completedResources.add(event.LogicalResourceId)
                }

                if (action !== 'delete' && cfData.Changes) {
                  const progressMessagePrefix = (() => {
                    if (action === 'create') return 'Creating'
                    if (action === 'update') return 'Updating'
                    throw new Error(`Unrecgonized action: ${action}`)
                  })()
                  mainProgress.notice(
                    `${progressMessagePrefix} AWS CloudFormation stack (${completedResources.size}/${cfData.Changes.length})`,
                  )
                }

                // Prepare for next monitoring action
                loggedEventIds.add(event.EventId)
              })
              // Handle stack create/update/delete failures
              if (
                stackLatestError &&
                (!this.options.verbose ||
                  (stackStatus &&
                    (stackStatus.endsWith('ROLLBACK_COMPLETE') ||
                      [
                        'CREATE_FAILED',
                        'UPDATE_FAILED',
                        'DELETE_FAILED',
                        'DELETE_COMPLETE',
                      ].includes(stackStatus))))
              ) {
                const connectorFailure =
                  await getNetworkConnectorFailureContext(
                    this.provider,
                    stackLatestError,
                  )
                const failureContext =
                  connectorFailure?.context ??
                  getFailureContext(this.serverless, stackLatestError)
                const contextSuffix = failureContext
                  ? `\n${failureContext}`
                  : ''
                const decoratedErrorMessage = `${
                  stackLatestError.ResourceStatus
                }: ${stackLatestError.LogicalResourceId} ${style.aside(
                  `(${stackLatestError.ResourceType})`,
                )}\n${stackLatestError.ResourceStatusReason}${contextSuffix}\n\n${style.aside(
                  `View the full error: ${style.link(stackUrl)}`,
                )}`

                let errorMessage = 'An error occurred: '
                errorMessage += `${stackLatestError.LogicalResourceId} - `
                errorMessage += `${
                  stackLatestError.ResourceStatusReason ||
                  stackLatestError.ResourceStatus
                }.`
                errorMessage += contextSuffix
                const errorCode = (() => {
                  if (connectorFailure?.code) return connectorFailure.code
                  if (stackLatestError.ResourceStatusReason) {
                    if (
                      stackLatestError.ResourceStatusReason.startsWith(
                        'Properties validation failed',
                      )
                    ) {
                      return `AWS_CLOUD_FORMATION_${action.toUpperCase()}_STACK_INTERNAL_VALIDATION_ERROR`
                    }
                    if (
                      stackLatestError.ResourceStatusReason.includes(
                        'is not authorized to perform',
                      )
                    ) {
                      return `AWS_CLOUD_FORMATION_${action.toUpperCase()}_STACK_INTERNAL_INSUFFICIENT_PERMISSIONS`
                    }
                  }
                  return (
                    `AWS_CLOUD_FORMATION_${action.toUpperCase()}_STACK_INTERNAL` +
                    `${resourceTypeToErrorCodePostfix(
                      stackLatestError.ResourceType,
                    )}_${stackLatestError.ResourceStatus}`
                  )
                })()
                throw new ServerlessError(errorMessage, errorCode, {
                  decoratedMessage: decoratedErrorMessage,
                })
              }
            },
            (e) => {
              if (action === 'delete' && e.message.includes('does not exist')) {
                stackStatus = 'DELETE_COMPLETE'
                return
              }
              throw e
            },
          ),
      )
      .then(() => {
        if (validStatuses.has(stackStatus)) return stackStatus
        return this.checkStackProgress(action, cfData, stackUrl, options, {
          loggedEventIds,
          stackStatus,
          stackLatestError,
          firstEventId,
          completedResources,
        })
      })
  },
  async monitorStack(action, cfData, options = {}) {
    // Skip monitoring if stack was already created
    if (cfData === 'alreadyCreated') return Promise.resolve(this)

    const region = this.provider.getRegion()
    const baseCfUrl = `https://${region}.console.aws.amazon.com/cloudformation/home`
    const encodedStackId = `${encodeURIComponent(cfData.StackId)}`
    const cfQueryString = `region=${region}#/stack/detail?stackId=${encodedStackId}`
    const stackUrl = `${baseCfUrl}?${cfQueryString}`

    // Monitor stack creation/update/removal

    return this.checkStackProgress(action, cfData, stackUrl, options, {})
  },
}
