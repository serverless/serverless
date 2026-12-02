import ServerlessError from '../../../../../../serverless-error.js'

/**
 * The `destinations.onFailure` setting shared by the event source mapping
 * events that accept one (`stream`, `kafka`): its schema, how it resolves to
 * an ARN and a destination type, and the execution-role statements that let
 * Lambda send failed records there.
 */

export const onFailureDestinationsSchema = {
  description: `Destination configuration for failed batches.`,
  type: 'object',
  properties: {
    onFailure: {
      description: `Destination target for failed batch records.`,
      anyOf: [
        { $ref: '#/definitions/awsArnString' },
        {
          type: 'object',
          properties: {
            // arn constraints are listed in oneOf property of this schema
            arn: {},
            type: { enum: ['sns', 'sqs'] },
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

/**
 * The destination's ARN (a string or a CloudFormation intrinsic) and its
 * type: the `type` the user set (in lowercase), otherwise the ARN's service
 * segment. Throws for shapes the schema rejects, which a
 * `configValidationMode: warn` service can still reach.
 *
 * @param {string|{arn: unknown, type?: string}} onFailure
 * @param {{eventType?: string, functionName?: string}} [context]
 * @returns {{arn: unknown, type: string}}
 */
export const resolveOnFailureDestination = (
  onFailure,
  { eventType = 'stream', functionName = '' } = {},
) => {
  const where = `The "${eventType}" event of function "${functionName}"`
  const isObject = onFailure !== null && typeof onFailure === 'object'
  const arn = isObject ? onFailure.arn : onFailure
  const type =
    isObject && typeof onFailure.type === 'string'
      ? onFailure.type.toLowerCase()
      : undefined
  if (arn != null && type) return { arn, type }
  if (typeof arn === 'string') return { arn, type: arn.split(':')[2] }
  if (isObject && arn != null) {
    throw new ServerlessError(
      `${where} sets destinations.onFailure.arn to a CloudFormation reference without a type. Add "type: sqs" or "type: sns".`,
      'EVENT_ON_FAILURE_DESTINATION_INVALID',
    )
  }
  throw new ServerlessError(
    `${where} sets destinations without an onFailure ARN. Set destinations.onFailure to an SQS queue or SNS topic ARN.`,
    'EVENT_ON_FAILURE_DESTINATION_INVALID',
  )
}

/**
 * Empty execution-role statements to collect on-failure destination ARNs in.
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
})

export const addOnFailureDestination = (statements, { arn, type }) => {
  if (type === 'sns') statements.sns.Resource.push(arn)
  else statements.sqs.Resource.push(arn)
}

export const pushOnFailureStatements = (statements, policyStatements) => {
  if (statements.sns.Resource.length) policyStatements.push(statements.sns)
  if (statements.sqs.Resource.length) policyStatements.push(statements.sqs)
}
