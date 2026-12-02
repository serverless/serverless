const ALREADY_EXISTS_REASON =
  /mapping already exists|already exists\. Please update or delete the existing mapping/i
// Reached only through a template edited outside the kafka event (for
// example `resources.extensions`): the kafka event never writes
// `ConsumptionMode` for an event that can be updated in place.
const CONSUMPTION_MODE_UPDATE_REASON =
  /Updates to the ConsumptionMode parameter are not supported/i
const KAFKA_REASON = /topics \(|KafkaEventSourceConfig|ConsumptionMode/
const MSK_REASON = /arn:aws[\w-]*:kafka:|amazonManagedKafkaEventSourceConfig/
// The field Lambda names, (selfManaged|amazonManaged)KafkaEventSourceConfig,
// not the bare word, which a topic name can contain
const CONSUMER_GROUP_ID_REASON = /KafkaEventSourceConfig\.consumerGroupId/
// Logical IDs the Framework gives the mappings of `msk` and `kafka` events
const MSK_LOGICAL_ID = /EventSourceMappingMSK/
const KAFKA_LOGICAL_ID = /EventSourceMappingKafka/

const TWO_DEPLOYS =
  'remove the event and deploy, then add it back with the new setting and deploy again.'

const KAFKA_FIXED_SETTINGS =
  "Lambda fixes a Kafka event source mapping's consumption mode, starting position and brokers when it creates the mapping"

const MSK_FIXED_SETTINGS =
  "Lambda fixes an MSK event source mapping's starting position and cluster when it creates the mapping"

export const KAFKA_REPLACEMENT_CONTEXT = `${KAFKA_FIXED_SETTINGS}, and keeps one mapping per function, brokers and topic. To change one of these settings on an existing event, ${TWO_DEPLOYS} If another stack or the console created the existing mapping, delete it or remove this event.`

export const KAFKA_CONSUMER_GROUP_CONTEXT = `${KAFKA_FIXED_SETTINGS}, and keeps one mapping per consumerGroupId on the brokers. If this deploy changes one of these settings on an existing event, ${TWO_DEPLOYS} Otherwise another mapping uses this consumerGroupId: choose a different one.`

export const MSK_REPLACEMENT_CONTEXT = `${MSK_FIXED_SETTINGS}, and keeps one mapping per function, cluster and topic. To change one of these settings on an existing event, ${TWO_DEPLOYS} If another stack or the console created the existing mapping, delete it or remove this event.`

export const MSK_CONSUMER_GROUP_CONTEXT = `${MSK_FIXED_SETTINGS}, and keeps one mapping per consumerGroupId on the cluster. If this deploy changes one of these settings on an existing event, ${TWO_DEPLOYS} Otherwise another mapping uses this consumerGroupId: choose a different one.`

export const EVENT_SOURCE_MAPPING_REPLACEMENT_CONTEXT = `Lambda keeps one event source mapping per function and event source. If another stack or the console created the existing mapping, delete it or remove this event. If this deploy changes a setting Lambda fixes when it creates a mapping, such as a Kinesis or DynamoDB stream's starting position, ${TWO_DEPLOYS}`

/**
 * The line to add to an event source mapping that Lambda would not create or
 * update. A replacement collides with the mapping it replaces, because
 * CloudFormation creates the new mapping first and Lambda allows only one per
 * function and event source (per topic and per consumer group ID for Kafka
 * and MSK), and a Kafka consumption mode can't be updated in place. A mapping
 * another stack created collides the same way. The CloudFormation reason
 * stays in front of the line unchanged.
 *
 * The source is told apart by the Framework's logical ID, else by the
 * reason: an MSK reason names the cluster ARN and also matches the
 * self-managed Kafka pattern, so MSK is checked first.
 *
 * @param {{ResourceType?: string, LogicalResourceId?: string, ResourceStatusReason?: string}} event
 * @returns {string|undefined}
 */
export function getEventSourceMappingReplacementContext(event) {
  if (event.ResourceType !== 'AWS::Lambda::EventSourceMapping') return undefined
  const reason = event.ResourceStatusReason ?? ''
  const logicalId = event.LogicalResourceId ?? ''
  if (CONSUMPTION_MODE_UPDATE_REASON.test(reason)) {
    return KAFKA_REPLACEMENT_CONTEXT
  }
  if (!ALREADY_EXISTS_REASON.test(reason)) return undefined
  const isConsumerGroup = CONSUMER_GROUP_ID_REASON.test(reason)
  if (MSK_LOGICAL_ID.test(logicalId) || MSK_REASON.test(reason)) {
    return isConsumerGroup
      ? MSK_CONSUMER_GROUP_CONTEXT
      : MSK_REPLACEMENT_CONTEXT
  }
  if (KAFKA_LOGICAL_ID.test(logicalId) || KAFKA_REASON.test(reason)) {
    return isConsumerGroup
      ? KAFKA_CONSUMER_GROUP_CONTEXT
      : KAFKA_REPLACEMENT_CONTEXT
  }
  return EVENT_SOURCE_MAPPING_REPLACEMENT_CONTEXT
}
