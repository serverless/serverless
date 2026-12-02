/**
 * The consumption modes of a self-managed Kafka event source mapping, as the
 * `kafka` event's `consumptionMode` accepts them (any case; documented
 * lowercase), and the value CloudFormation's
 * `SelfManagedKafkaEventSourceConfig.ConsumptionMode` takes for each.
 */
export const KAFKA_CONSUMPTION_MODES = ['stream', 'queue']

const CLOUDFORMATION_VALUES = { stream: 'Stream', queue: 'Queue' }

/**
 * The mode in lowercase, or `undefined` when the value is not a known mode.
 *
 * @param {unknown} value
 * @returns {'stream'|'queue'|undefined}
 */
export const normalizeKafkaConsumptionMode = (value) => {
  if (typeof value !== 'string') return undefined
  const mode = value.toLowerCase()
  return KAFKA_CONSUMPTION_MODES.includes(mode) ? mode : undefined
}

export const toCloudFormationConsumptionMode = (mode) =>
  CLOUDFORMATION_VALUES[mode]
