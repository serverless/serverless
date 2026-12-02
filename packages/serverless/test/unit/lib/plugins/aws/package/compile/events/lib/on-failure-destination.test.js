import { resolveOnFailureDestination } from '../../../../../../../../../lib/plugins/aws/package/compile/events/lib/on-failure-destination.js'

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
  ])('resolves %s', (_label, onFailure, expected) => {
    expect(resolveOnFailureDestination(onFailure, context)).toEqual(expected)
  })

  it.each([
    [undefined, 'without an onFailure ARN'],
    [{ type: 'sqs' }, 'without an onFailure ARN'],
    [{ arn: { Ref: 'Failed' } }, 'a CloudFormation reference without a type'],
  ])('refuses %j', (onFailure, text) => {
    expect(() => resolveOnFailureDestination(onFailure, context)).toThrow(
      expect.objectContaining({
        code: 'EVENT_ON_FAILURE_DESTINATION_INVALID',
        message: expect.stringContaining(text),
      }),
    )
  })
})
