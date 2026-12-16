import ServerlessError from '../../../../../../serverless-error.js'

/**
 * The schema of the `kafka` and `msk` events' `functionResponseType`:
 * `ReportBatchItemFailures` turns partial batch responses on, and `false`
 * turns them off on a mapping that had them.
 */
export const kafkaFunctionResponseTypeSchema = {
  description: `Partial batch responses: the function returns the topic-partition and offset of each record that failed, so that Lambda delivers only part of the batch again. In stream mode Lambda reads the partition again from the failed record's offset; in the kafka event's queue mode it delivers only the failed records again. Needs provisioned mode (provisionedPollers). Removing the key leaves partial batch responses on for a deployed mapping; set it to false to turn them off.
@see https://docs.aws.amazon.com/lambda/latest/dg/kafka-retry-configurations.html
@example 'ReportBatchItemFailures'`,
  enum: ['ReportBatchItemFailures', false],
}

/**
 * The `FunctionResponseTypes` property for a `kafka` or `msk` event, or
 * `undefined` when the event doesn't set `functionResponseType`.
 *
 * `false` compiles to an empty list: CloudFormation leaves the property as it
 * is on the mapping when it is only removed from the template, so the empty
 * list is what turns partial batch responses off. Lambda accepts partial batch
 * responses only in provisioned mode, so a value without `provisionedPollers`
 * is rejected before any AWS call.
 *
 * @param {object} params
 * @param {'kafka'|'msk'} params.eventType
 * @param {string} params.functionName
 * @param {unknown} params.functionResponseType
 * @param {unknown} params.provisionedPollers
 * @returns {string[]|undefined}
 */
export const compileKafkaFunctionResponseTypes = ({
  eventType,
  functionName,
  functionResponseType,
  provisionedPollers,
}) => {
  if (functionResponseType == null) return undefined
  if (functionResponseType === false) return []
  if (!provisionedPollers || typeof provisionedPollers !== 'object') {
    throw new ServerlessError(
      `The "${eventType}" event of function "${functionName}" sets functionResponseType "${functionResponseType}" without provisionedPollers. Lambda accepts partial batch responses only in provisioned mode. Add provisionedPollers (for example "min: 1"), or set functionResponseType to false to turn partial batch responses off.`,
      'EVENT_FUNCTION_RESPONSE_TYPE_REQUIRES_PROVISIONED_POLLERS',
    )
  }
  return [functionResponseType]
}
