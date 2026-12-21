'use strict'

const {
  getEnvironment,
  handlerWrapper,
  MAX_AWS_REQUEST_TRY,
} = require('../utils')
const {
  APIGatewayClient,
  GetStageCommand,
  UpdateStageCommand,
} = require('@aws-sdk/client-api-gateway')
const {
  planOperations,
  readStageSettings,
  readThrottles,
} = require('./lib/plan')

const apiGateway = new APIGatewayClient({ maxAttempts: MAX_AWS_REQUEST_TRY })

const physicalResourceId = ({ RestApiId, StageName }) =>
  `${RestApiId}/${StageName}`

// Makes the stage's managed route throttles match `desired` in one
// UpdateStage request, so a failed request changes nothing.
async function reconcile({ target, desired, stageSettings }) {
  const { RestApiId: restApiId, StageName: stageName } = target
  let stage
  try {
    stage = await apiGateway.send(new GetStageCommand({ restApiId, stageName }))
  } catch (error) {
    // Removing throttles from a stage or API that no longer exists is done.
    if (error.name === 'NotFoundException' && !desired.size) return
    throw error
  }
  const patchOperations = planOperations({
    stage,
    stageName,
    desired,
    stageSettings,
  })
  if (!patchOperations.length) return
  await apiGateway.send(
    new UpdateStageCommand({ restApiId, stageName, patchOperations }),
  )
}

async function handler(event, context) {
  const { Region } = getEnvironment(context)
  apiGateway.config.region = () => Region
  const properties = event.ResourceProperties
  const stageSettings = readStageSettings(properties.StageSettings)

  if (event.RequestType === 'Create' || event.RequestType === 'Update') {
    // The stage records what was applied, so an update needs no previous
    // properties: a rollback simply makes the stage match the earlier ones.
    return reconcile({
      target: properties,
      desired: readThrottles(properties.Throttles),
      stageSettings,
    })
  }
  if (event.RequestType === 'Delete') {
    // Kept with no throttles after the last one was removed, the resource has
    // already cleared the stage, and its permission may already be gone.
    if (!properties.Throttles?.length) return
    return reconcile({ target: properties, desired: new Map(), stageSettings })
  }
  throw new Error(`Unhandled RequestType ${event.RequestType}`)
}

module.exports = {
  handler: (event, context) =>
    handlerWrapper(handler, physicalResourceId(event.ResourceProperties))(
      event,
      context,
    ),
}
