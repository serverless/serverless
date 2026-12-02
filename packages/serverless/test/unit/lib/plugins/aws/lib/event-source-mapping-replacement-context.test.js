import {
  getEventSourceMappingReplacementContext,
  EVENT_SOURCE_MAPPING_REPLACEMENT_CONTEXT,
  KAFKA_REPLACEMENT_CONTEXT,
  MSK_REPLACEMENT_CONTEXT,
} from '../../../../../../lib/plugins/aws/lib/event-source-mapping-replacement-context.js'

const alreadyExists = (source) =>
  `An event source mapping with event source ("${source}"), function ("worker"), topics ("orders") already exists. Please update or delete the existing mapping with UUID 1`

const event = (logicalId, reason) => ({
  ResourceType: 'AWS::Lambda::EventSourceMapping',
  LogicalResourceId: logicalId,
  ResourceStatusReason: reason,
})

describe('getEventSourceMappingReplacementContext', () => {
  it('names the MSK settings for the mapping of an msk event', () => {
    expect(
      getEventSourceMappingReplacementContext(
        event(
          'WorkerEventSourceMappingMSKOrdersOrders',
          alreadyExists('broker.example.com:9092'),
        ),
      ),
    ).toBe(MSK_REPLACEMENT_CONTEXT)
  })

  it('names the Kafka settings for the mapping of a kafka event', () => {
    expect(
      getEventSourceMappingReplacementContext(
        event(
          'WorkerEventSourceMappingKafkaOrders',
          alreadyExists('broker.example.com:9092'),
        ),
      ),
    ).toBe(KAFKA_REPLACEMENT_CONTEXT)
  })

  it('tells MSK apart by the cluster ARN when the logical ID is not the Framework one', () => {
    expect(
      getEventSourceMappingReplacementContext(
        event(
          'CustomMapping',
          alreadyExists('arn:aws:kafka:us-east-1:123456789012:cluster/c/1'),
        ),
      ),
    ).toBe(MSK_REPLACEMENT_CONTEXT)
  })

  it('reads a topic named consumerGroupId as a topic', () => {
    expect(
      getEventSourceMappingReplacementContext(
        event(
          'WorkerEventSourceMappingKafkaConsumerGroupId',
          'An event source mapping with event source ("broker.example.com:9092"), function ("worker"), topics ("consumerGroupId") already exists. Please update or delete the existing mapping with UUID 1',
        ),
      ),
    ).toBe(KAFKA_REPLACEMENT_CONTEXT)
  })

  it('gives an SQS mapping the source-neutral line', () => {
    expect(
      getEventSourceMappingReplacementContext(
        event(
          'WorkerEventSourceMappingSQSOrders',
          'The event source arn (" arn:aws:sqs:us-east-1:123456789012:orders ") and function (" worker ") provided mapping already exists. Please update or delete the existing mapping with UUID 1',
        ),
      ),
    ).toBe(EVENT_SOURCE_MAPPING_REPLACEMENT_CONTEXT)
  })

  it('adds nothing to other failures', () => {
    expect(
      getEventSourceMappingReplacementContext(
        event('WorkerEventSourceMappingKafkaOrders', 'Invalid request'),
      ),
    ).toBeUndefined()
    expect(
      getEventSourceMappingReplacementContext({
        ResourceType: 'AWS::Lambda::Function',
        ResourceStatusReason: alreadyExists('x'),
      }),
    ).toBeUndefined()
  })
})
