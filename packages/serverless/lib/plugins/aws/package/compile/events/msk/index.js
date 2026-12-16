import getMskClusterNameToken from './get-msk-cluster-name-token.js'
import resolveLambdaTarget from '../../../../utils/resolve-lambda-target.js'
import ServerlessError from '../../../../../../serverless-error.js'
import usesDedicatedPerFunctionRole from '../../../lib/uses-dedicated-per-function-role.js'
import { buildMskStatements } from './permissions.js'
import _ from 'lodash'
import { DEFAULT_EXECUTION_ROLE_LOGICAL_ID } from '../../../../lib/execution-role.js'
import {
  compileKafkaFunctionResponseTypes,
  kafkaFunctionResponseTypeSchema,
} from '../lib/kafka-function-response-types.js'
import {
  onFailureDestinationsSchema,
  resolveOnFailureDestination,
  assertOnFailureDestinationFits,
} from '../lib/on-failure-destination.js'

// Destination types the msk event sends failed batches to.
const MSK_DESTINATION_TYPES = ['sqs', 'sns', 's3', 'kafka']

// A function `role` that names the generated role, by logical ID,
// `Fn::GetAtt` or a `Fn::Sub` of its ARN, still uses the shared role
const usesGeneratedRole = (role) => {
  if (role === DEFAULT_EXECUTION_ROLE_LOGICAL_ID) return true
  if (!_.isPlainObject(role)) return false
  if ('Fn::GetAtt' in role) {
    return _.isEqual(role['Fn::GetAtt'], [
      DEFAULT_EXECUTION_ROLE_LOGICAL_ID,
      'Arn',
    ])
  }
  if ('Fn::Sub' in role) {
    const sub = role['Fn::Sub']
    const [template, variables] = Array.isArray(sub) ? sub : [sub]
    return (
      template === `\${${DEFAULT_EXECUTION_ROLE_LOGICAL_ID}.Arn}` &&
      _.isEmpty(variables)
    )
  }
  return false
}

class AwsCompileMSKEvents {
  constructor(serverless) {
    this.serverless = serverless
    this.provider = this.serverless.getProvider('aws')

    this.hooks = {
      'package:compileEvents': async () => this.compileMSKEvents(),
    }

    this.serverless.configSchemaHandler.defineFunctionEvent('aws', 'msk', {
      description: `Amazon MSK (Managed Streaming for Kafka) event configuration.
@see https://www.serverless.com/framework/docs/providers/aws/events/msk
@remarks Amazon MSK event.
@example
msk:
  arn: arn:aws:kafka:us-east-1:123456789:cluster/my-cluster/abc-123
  topic: my-kafka-topic`,
      type: 'object',
      properties: {
        arn: {
          description: `MSK cluster ARN.`,
          anyOf: [
            { $ref: '#/definitions/awsArnString' },
            { $ref: '#/definitions/awsCfImport' },
            { $ref: '#/definitions/awsCfRef' },
          ],
        },
        batchSize: {
          description: `Maximum number of records to retrieve in a single batch.`,
          type: 'number',
          minimum: 1,
          maximum: 10000,
        },
        maximumBatchingWindow: {
          description: `Maximum batching window in seconds.`,
          type: 'number',
          minimum: 0,
          maximum: 300,
        },
        enabled: {
          description: `Enable or disable the event source mapping.`,
          type: 'boolean',
        },
        startingPosition: {
          description: `Where Lambda starts reading in the stream.`,
          type: 'string',
          enum: ['LATEST', 'TRIM_HORIZON', 'AT_TIMESTAMP'],
        },
        startingPositionTimestamp: {
          description: `Start timestamp used when startingPosition is AT_TIMESTAMP.`,
          type: 'number',
        },
        topic: {
          description: `Kafka topic to consume from.
@example 'my-kafka-topic'`,
          type: 'string',
        },
        saslScram512: {
          description: `Secrets Manager ARN for SASL/SCRAM-512 auth.`,
          $ref: '#/definitions/awsArnString',
        },
        consumerGroupId: {
          description: `Kafka consumer group id for this mapping.`,
          type: 'string',
          maxLength: 200,
          pattern: '[a-zA-Z0-9-/*:_+=.@-]*',
        },
        functionResponseType: kafkaFunctionResponseTypeSchema,
        destinations: onFailureDestinationsSchema,
        filterPatterns: {
          description: `Event filter patterns.
@see https://docs.aws.amazon.com/lambda/latest/dg/invocation-eventfiltering.html`,
          $ref: '#/definitions/filterPatterns',
        },
        provisionedPollers: {
          description: `Provisioned mode for the event source mapping — dedicated event pollers with min/max bounds and optional poller group. Set to false to disable provisioned mode on an existing mapping.
@see https://docs.aws.amazon.com/lambda/latest/dg/invocation-eventsourcemapping.html#invocation-eventsourcemapping-provisioned-mode
@example
provisionedPollers:
  min: 1
  max: 100`,
          anyOf: [
            { const: false },
            {
              type: 'object',
              properties: {
                min: {
                  description: `Minimum number of provisioned event pollers (1-200). AWS default: 1.`,
                  type: 'integer',
                  minimum: 1,
                  maximum: 200,
                },
                max: {
                  description: `Maximum number of provisioned event pollers (1-2000). AWS default: 200.`,
                  type: 'integer',
                  minimum: 1,
                  maximum: 2000,
                },
                group: {
                  description: `Provisioned poller group name — groups up to 100 event source mappings in the event source's VPC to share Event Poller Unit capacity. Letters, digits, hyphens and underscores only.`,
                  type: 'string',
                  minLength: 1,
                  maxLength: 128,
                  pattern: '^[a-zA-Z0-9_-]+$',
                },
              },
              minProperties: 1,
              additionalProperties: false,
            },
          ],
        },
      },
      additionalProperties: false,
      required: ['arn', 'topic'],
    })
  }

  compileMSKEvents() {
    // The shared role gets one set of statements for the msk events of every
    // function that uses it, which keeps its policy small
    const sharedRoleEvents = []
    const sharedRoleDiscoveryClusters = []
    this.serverless.service.getAllFunctions().forEach((functionName) => {
      const functionObj = this.serverless.service.getFunction(functionName)
      const cfTemplate =
        this.serverless.service.provider.compiledCloudFormationTemplate
      const skipGlobalRolePermissions = usesDedicatedPerFunctionRole({
        functionObject: functionObj,
        serverless: this.serverless,
        awsProvider: this.provider,
      })

      functionObj.events.forEach((event) => {
        if (event.msk) {
          const eventSourceArn = event.msk.arn
          const topic = event.msk.topic
          const batchSize = event.msk.batchSize
          const maximumBatchingWindow = event.msk.maximumBatchingWindow
          const enabled = event.msk.enabled
          const startingPosition = event.msk.startingPosition || 'TRIM_HORIZON'
          const startingPositionTimestamp = event.msk.startingPositionTimestamp
          if (
            startingPosition === 'AT_TIMESTAMP' &&
            startingPositionTimestamp == null
          ) {
            throw new ServerlessError(
              `You must specify startingPositionTimestamp for function: ${functionName} when startingPosition is AT_TIMESTAMP.`,
              'FUNCTION_MSK_STARTING_POSITION_TIMESTAMP_INVALID',
            )
          }
          const saslScram512 = event.msk.saslScram512
          const consumerGroupId = event.msk.consumerGroupId
          const filterPatterns = event.msk.filterPatterns

          const mskClusterNameToken = getMskClusterNameToken(eventSourceArn)
          const mskEventLogicalId = this.provider.naming.getMSKEventLogicalId(
            functionName,
            mskClusterNameToken,
            topic,
          )

          const dependsOn = [
            this.provider.resolveFunctionIamRoleResourceName(functionObj),
            _.get(functionObj.targetAlias, 'logicalId'),
          ].filter(Boolean)

          const mskResource = {
            Type: 'AWS::Lambda::EventSourceMapping',
            DependsOn: dependsOn,
            Properties: {
              EventSourceArn: eventSourceArn,
              FunctionName: resolveLambdaTarget(functionName, functionObj),
              StartingPosition: startingPosition,
              Topics: [topic],
            },
          }

          if (startingPositionTimestamp != null) {
            mskResource.Properties.StartingPositionTimestamp =
              startingPositionTimestamp
          }

          if (batchSize) {
            mskResource.Properties.BatchSize = batchSize
          }

          if (maximumBatchingWindow) {
            mskResource.Properties.MaximumBatchingWindowInSeconds =
              maximumBatchingWindow
          }

          if (consumerGroupId) {
            mskResource.Properties.AmazonManagedKafkaEventSourceConfig = {
              ConsumerGroupId: consumerGroupId,
            }
          }

          if (enabled != null) {
            mskResource.Properties.Enabled = enabled
          }

          const functionResponseTypes = compileKafkaFunctionResponseTypes({
            eventType: 'msk',
            functionName,
            functionResponseType: event.msk.functionResponseType,
            provisionedPollers: event.msk.provisionedPollers,
          })
          if (functionResponseTypes) {
            mskResource.Properties.FunctionResponseTypes = functionResponseTypes
          }

          if (saslScram512 != null) {
            const secureAccessConfigurations = [
              {
                Type: 'SASL_SCRAM_512_AUTH',
                URI: saslScram512,
              },
            ]
            mskResource.Properties.SourceAccessConfigurations =
              secureAccessConfigurations
          }

          if (event.msk.destinations) {
            const destination = resolveOnFailureDestination(
              event.msk.destinations.onFailure,
              { eventType: 'msk', functionName },
            )
            if (!MSK_DESTINATION_TYPES.includes(destination.type)) {
              throw new ServerlessError(
                `The "msk" event of function "${functionName}" sends failed batches to ${JSON.stringify(destination.arn)}, which is not an SQS queue, SNS topic, S3 bucket or Kafka topic. The msk event's destinations.onFailure takes an SQS queue, SNS topic or S3 bucket ARN, or kafka://<topic>.`,
                'FUNCTION_MSK_DESTINATION_TYPE_UNSUPPORTED',
              )
            }
            const { provisionedPollers } = event.msk
            assertOnFailureDestinationFits(destination, {
              eventType: 'msk',
              functionName,
              topics: [topic],
              provisioned:
                provisionedPollers != null &&
                typeof provisionedPollers === 'object' &&
                (provisionedPollers.min != null ||
                  provisionedPollers.max != null),
            })
            mskResource.Properties.DestinationConfig = {
              OnFailure: { Destination: destination.arn },
            }
          }

          if (filterPatterns) {
            mskResource.Properties.FilterCriteria = {
              Filters: filterPatterns.map((pattern) => ({
                Pattern: JSON.stringify(pattern),
              })),
            }
          }

          const provisionedPollers = event.msk.provisionedPollers
          if (provisionedPollers && typeof provisionedPollers === 'object') {
            if (
              provisionedPollers.min != null &&
              provisionedPollers.max != null &&
              provisionedPollers.min > provisionedPollers.max
            ) {
              throw new ServerlessError(
                `The "msk" event of function "${functionName}" has "provisionedPollers.min" (${provisionedPollers.min}) greater than "max" (${provisionedPollers.max}).`,
                'EVENT_PROVISIONED_POLLERS_INVALID',
              )
            }
            mskResource.Properties.ProvisionedPollerConfig = {
              ...(provisionedPollers.min != null && {
                MinimumPollers: provisionedPollers.min,
              }),
              ...(provisionedPollers.max != null && {
                MaximumPollers: provisionedPollers.max,
              }),
              ...(provisionedPollers.group && {
                PollerGroupName: provisionedPollers.group,
              }),
            }
          } else if (provisionedPollers === false) {
            mskResource.Properties.ProvisionedPollerConfig = {}
          }

          cfTemplate.Resources[mskEventLogicalId] = mskResource
        }
      })

      if (!skipGlobalRolePermissions) {
        const mskEvents = functionObj.events.filter(
          (event) => event && event.msk,
        )
        if (functionObj.role && !usesGeneratedRole(functionObj.role)) {
          // A function with its own role keeps only the discovery and EC2
          // grants it has always put on the shared role; its secret, topic
          // and destination grants belong on its own role
          sharedRoleDiscoveryClusters.push(
            ...mskEvents.map((event) => event.msk.arn).filter(Boolean),
          )
        } else {
          sharedRoleEvents.push(...mskEvents)
        }
      }
    })

    const cfTemplate =
      this.serverless.service.provider.compiledCloudFormationTemplate
    if (
      (sharedRoleEvents.length || sharedRoleDiscoveryClusters.length) &&
      cfTemplate.Resources.IamRoleLambdaExecution
    ) {
      cfTemplate.Resources.IamRoleLambdaExecution.Properties.Policies[0].PolicyDocument.Statement.push(
        ...buildMskStatements({
          functionName: 'shared role',
          functionObject: { events: sharedRoleEvents },
          discoveryClusterArns: sharedRoleDiscoveryClusters,
        }),
      )
    }
  }
}

export default AwsCompileMSKEvents
