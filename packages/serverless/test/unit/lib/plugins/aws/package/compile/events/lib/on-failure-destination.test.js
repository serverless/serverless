import {
  addOnFailureDestination,
  createOnFailureStatements,
  pushOnFailureStatements,
  resolveOnFailureDestination,
} from '../../../../../../../../../lib/plugins/aws/package/compile/events/lib/on-failure-destination.js'

const context = { eventType: 'kafka', functionName: 'worker' }

describe('resolveOnFailureDestination', () => {
  it.each([
    [
      'an SQS ARN string',
      'arn:aws:sqs:us-east-1:123456789012:failed',
      { arn: 'arn:aws:sqs:us-east-1:123456789012:failed', type: 'sqs' },
    ],
    [
      'an SNS ARN in the object form',
      { arn: 'arn:aws:sns:us-east-1:123456789012:failed' },
      { arn: 'arn:aws:sns:us-east-1:123456789012:failed', type: 'sns' },
    ],
    [
      'an intrinsic with a type',
      { arn: { Ref: 'FailedTopic' }, type: 'sns' },
      { arn: { Ref: 'FailedTopic' }, type: 'sns' },
    ],
    [
      'a type in upper case',
      { arn: { 'Fn::GetAtt': ['Failed', 'Arn'] }, type: 'SQS' },
      { arn: { 'Fn::GetAtt': ['Failed', 'Arn'] }, type: 'sqs' },
    ],
    [
      'an S3 bucket ARN',
      'arn:aws:s3:::failed',
      { arn: 'arn:aws:s3:::failed', type: 's3' },
    ],
    [
      'a Kafka topic',
      'kafka://orders-dlt',
      { arn: 'kafka://orders-dlt', type: 'kafka', topic: 'orders-dlt' },
    ],
  ])('resolves %s', (_label, onFailure, expected) => {
    expect(resolveOnFailureDestination(onFailure, context)).toEqual(expected)
  })

  it.each([
    [undefined, 'without an onFailure destination'],
    [{ type: 'sqs' }, 'without an onFailure destination'],
    [{ arn: { Ref: 'Failed' } }, 'a CloudFormation reference without a type'],
    [
      'arn:aws:kafka:us-east-1:123456789012:cluster/orders/11111111-2222-3333-4444-555555555555-1',
      'a Kafka cluster rather than a topic',
    ],
    [
      { arn: { Ref: 'Cluster' }, type: 'kafka' },
      'a Kafka cluster rather than a topic',
    ],
  ])('refuses %j', (onFailure, text) => {
    expect(() => resolveOnFailureDestination(onFailure, context)).toThrow(
      expect.objectContaining({
        code: 'EVENT_ON_FAILURE_DESTINATION_INVALID',
        message: expect.stringContaining(text),
      }),
    )
  })
})

describe('addOnFailureDestination', () => {
  const kafkaDestination = {
    arn: 'kafka://failed-records',
    type: 'kafka',
    topic: 'failed-records',
  }
  const build = (destination, options) => {
    const statements = createOnFailureStatements()
    addOnFailureDestination(statements, destination, options)
    const policyStatements = []
    pushOnFailureStatements(statements, policyStatements)
    return policyStatements
  }

  it('adds no statement for a Kafka topic without a topic ARN prefix', () => {
    expect(build(kafkaDestination)).toEqual([])
  })

  it('grants the Kafka topic under a string topic ARN prefix', () => {
    const prefix =
      'arn:aws:kafka:us-east-1:123456789012:topic/cluster/11111111-2222-3333-4444-555555555555'
    expect(build(kafkaDestination, { kafkaTopicArnPrefix: prefix })).toEqual([
      {
        Effect: 'Allow',
        Action: ['kafka-cluster:WriteData', 'kafka-cluster:DescribeTopic'],
        Resource: [`${prefix}/failed-records`],
      },
    ])
  })

  it('joins the Kafka topic onto an intrinsic topic ARN prefix', () => {
    const prefix = { 'Fn::Sub': 'prefix' }
    expect(
      build(kafkaDestination, { kafkaTopicArnPrefix: prefix })[0].Resource,
    ).toEqual([{ 'Fn::Join': ['', [prefix, '/failed-records']] }])
  })
})
