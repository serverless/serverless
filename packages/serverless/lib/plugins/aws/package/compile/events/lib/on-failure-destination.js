import ServerlessError from '../../../../../../serverless-error.js'

/**
 * The `destinations.onFailure` setting shared by the event source mapping
 * events that accept one (`stream`, `kafka`): its schema, how it resolves to
 * a destination and a destination type, which events take which types, and
 * the execution-role statements that let Lambda send failed records there.
 *
 * Types: `sqs`, `sns` and `s3` take an ARN; `kafka` takes `kafka://<topic>`,
 * a topic in the event's own cluster.
 */

// Kafka topic names: letters, digits, `.`, `_` and `-`, up to 249 characters,
// not starting with a dot (Lambda's pattern). CloudFormation also requires
// the whole destination to be at least 12 characters, so at least 4 here.
const KAFKA_DESTINATION_PREFIX = 'kafka://'
const KAFKA_TOPIC_PATTERN = /^[a-zA-Z0-9_-][a-zA-Z0-9._-]{3,248}$/

export const onFailureDestinationsSchema = {
  description: `Destination configuration for failed batches.`,
  type: 'object',
  properties: {
    onFailure: {
      description: `Destination target for failed batch records: an SQS queue, SNS topic or S3 bucket ARN, or, for kafka events in provisioned mode, kafka://<topic> in the same cluster.`,
      anyOf: [
        { $ref: '#/definitions/awsArnString' },
        { type: 'string', pattern: '^kafka://' },
        {
          type: 'object',
          properties: {
            // arn constraints are listed in oneOf property of this schema
            arn: {},
            type: { enum: ['sns', 'sqs', 's3'] },
          },
          additionalProperties: false,
          anyOf: [
            {
              properties: {
                arn: { $ref: '#/definitions/awsCfFunction' },
              },
              required: ['arn', 'type'],
            },
            {
              properties: {
                arn: { $ref: '#/definitions/awsArnString' },
              },
              required: ['arn'],
            },
          ],
        },
      ],
    },
  },
  additionalProperties: false,
  required: ['onFailure'],
}

const where = ({ eventType = 'stream', functionName = '' }) =>
  `The "${eventType}" event of function "${functionName}"`

/**
 * The destination (an ARN string, a CloudFormation intrinsic, or
 * `kafka://<topic>`) and its type: `kafka` for a Kafka topic, the `type` the
 * user set (in lowercase), otherwise the ARN's service segment. Throws for
 * shapes the schema rejects, which a `configValidationMode: warn` service can
 * still reach.
 *
 * @param {string|{arn: unknown, type?: string}} onFailure
 * @param {{eventType?: string, functionName?: string}} [context]
 * @returns {{arn: unknown, type: string, topic?: string}}
 */
export const resolveOnFailureDestination = (onFailure, context = {}) => {
  const isObject = onFailure !== null && typeof onFailure === 'object'
  const arn = isObject ? onFailure.arn : onFailure
  if (typeof arn === 'string' && arn.startsWith(KAFKA_DESTINATION_PREFIX)) {
    // The object form takes ARNs only, so its `type` never contradicts a topic
    if (isObject) {
      throw new ServerlessError(
        `${where(context)} sets destinations.onFailure.arn to "${arn}". Write a Kafka topic destination as the string "kafka://<topic>"; the object form with arn and type takes ARNs only.`,
        'EVENT_ON_FAILURE_DESTINATION_INVALID',
      )
    }
    // The topic name is checked in assertOnFailureDestinationFits, after
    // the event type, so a stream event hears that it takes no Kafka topic
    return {
      arn,
      type: 'kafka',
      topic: arn.slice(KAFKA_DESTINATION_PREFIX.length),
    }
  }
  const type =
    isObject && typeof onFailure.type === 'string'
      ? onFailure.type.toLowerCase()
      : undefined
  const resolvedType =
    arn != null && type
      ? type
      : typeof arn === 'string'
        ? arn.split(':')[2]
        : undefined
  // A Kafka topic is only ever `kafka://<topic>`: an MSK cluster ARN or an
  // object with `type: kafka` names no topic
  if (resolvedType === 'kafka') {
    throw new ServerlessError(
      `${where(context)} sets destinations.onFailure to a Kafka cluster rather than a topic. Write a Kafka topic destination as "kafka://<topic>".`,
      'EVENT_ON_FAILURE_DESTINATION_INVALID',
    )
  }
  if (resolvedType) return { arn, type: resolvedType }
  if (isObject && arn != null) {
    throw new ServerlessError(
      `${where(context)} sets destinations.onFailure.arn to a CloudFormation reference without a type. Add "type: sqs", "type: sns" or "type: s3".`,
      'EVENT_ON_FAILURE_DESTINATION_INVALID',
    )
  }
  throw new ServerlessError(
    `${where(context)} sets destinations without an onFailure destination. Set destinations.onFailure to an SQS queue, SNS topic or S3 bucket ARN.`,
    'EVENT_ON_FAILURE_DESTINATION_INVALID',
  )
}

/**
 * Throws when the event can't send failed batches to this destination: a
 * Kafka topic outside a kafka or msk event, a topic name Lambda refuses, a
 * Kafka topic without provisioned pollers, or a Kafka topic the event reads
 * from.
 *
 * @param {{arn: unknown, type: string, topic?: string}} destination
 * @param {{eventType?: string, functionName?: string, provisioned?: boolean, topics?: string[]}} context
 */
export const assertOnFailureDestinationFits = (destination, context) => {
  if (destination.type !== 'kafka') return
  const { eventType, provisioned, topics = [] } = context
  if (eventType !== 'kafka' && eventType !== 'msk') {
    throw new ServerlessError(
      `${where(context)} sends failed batches to "${destination.arn}". A Kafka topic destination works only with kafka and msk events; use an SQS queue, SNS topic or S3 bucket ARN.`,
      'EVENT_ON_FAILURE_DESTINATION_UNSUPPORTED',
    )
  }
  if (!KAFKA_TOPIC_PATTERN.test(destination.topic)) {
    throw new ServerlessError(
      `${where(context)} sets destinations.onFailure to "${destination.arn}". A Kafka topic destination is "kafka://" followed by a topic name of 4 to 249 letters, digits, ".", "_" or "-" that doesn't start with ".".`,
      'EVENT_ON_FAILURE_DESTINATION_INVALID',
    )
  }
  if (!provisioned) {
    throw new ServerlessError(
      `${where(context)} sends failed batches to "${destination.arn}" without provisioned pollers. Lambda writes to a Kafka topic only in provisioned mode: add provisionedPollers with min or max.`,
      'EVENT_ON_FAILURE_KAFKA_DESTINATION_NEEDS_PROVISIONED_POLLERS',
    )
  }
  if (topics.includes(destination.topic)) {
    throw new ServerlessError(
      `${where(context)} sends failed batches to "${destination.arn}", the topic it reads. Set a different topic in the same cluster.`,
      'EVENT_ON_FAILURE_KAFKA_DESTINATION_IS_SOURCE',
    )
  }
}

/**
 * Empty execution-role statements to collect on-failure destinations in.
 * Push each destination with `addOnFailureDestination`, then add the
 * statements that hold a resource with `pushOnFailureStatements`.
 */
export const createOnFailureStatements = () => ({
  sns: { Effect: 'Allow', Action: ['sns:Publish'], Resource: [] },
  sqs: {
    Effect: 'Allow',
    Action: ['sqs:ListQueues', 'sqs:SendMessage'],
    Resource: [],
  },
  s3: {
    Effect: 'Allow',
    Action: ['s3:PutObject', 's3:ListBucket'],
    Resource: [],
  },
  kafkaTopic: {
    Effect: 'Allow',
    Action: ['kafka-cluster:WriteData', 'kafka-cluster:DescribeTopic'],
    Resource: [],
  },
})

/**
 * Adds the destination's resources to the statements. A Kafka topic needs a
 * statement only when the caller passes `kafkaTopicArnPrefix` (the cluster's
 * topic ARN prefix, as for an msk event with IAM authentication); otherwise
 * Lambda writes to it with the event's own cluster authentication.
 * `kafkaTopicArnPrefix` is a string or a CloudFormation intrinsic.
 */
export const addOnFailureDestination = (
  statements,
  { arn, type, topic },
  { kafkaTopicArnPrefix } = {},
) => {
  if (type === 'kafka') {
    if (!kafkaTopicArnPrefix) return
    statements.kafkaTopic.Resource.push(
      typeof kafkaTopicArnPrefix === 'string'
        ? `${kafkaTopicArnPrefix}/${topic}`
        : { 'Fn::Join': ['', [kafkaTopicArnPrefix, `/${topic}`]] },
    )
    return
  }
  if (type === 'sns') statements.sns.Resource.push(arn)
  else if (type === 's3') {
    statements.s3.Resource.push(
      arn,
      typeof arn === 'string' ? `${arn}/*` : { 'Fn::Join': ['', [arn, '/*']] },
    )
  } else statements.sqs.Resource.push(arn)
}

export const pushOnFailureStatements = (statements, policyStatements) => {
  if (statements.sns.Resource.length) policyStatements.push(statements.sns)
  if (statements.sqs.Resource.length) policyStatements.push(statements.sqs)
  if (statements.s3.Resource.length) policyStatements.push(statements.s3)
  if (statements.kafkaTopic.Resource.length) {
    policyStatements.push(statements.kafkaTopic)
  }
}
