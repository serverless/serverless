import ServerlessError from '../../../../../serverless-error.js'
import resolveLambdaTarget from '../../../utils/resolve-lambda-target.js'
import usesDedicatedPerFunctionRole from '../../lib/uses-dedicated-per-function-role.js'
import _ from 'lodash'
import { anyCasePattern } from '../../../lib/any-case-pattern.js'
import {
  compileKafkaFunctionResponseTypes,
  kafkaFunctionResponseTypeSchema,
} from './lib/kafka-function-response-types.js'
import {
  KAFKA_CONSUMPTION_MODES,
  normalizeKafkaConsumptionMode,
  toCloudFormationConsumptionMode,
} from './lib/kafka-consumption-mode.js'
import {
  onFailureDestinationsSchema,
  resolveOnFailureDestination,
  assertOnFailureDestinationFits,
  createOnFailureStatements,
  addOnFailureDestination,
  pushOnFailureStatements,
} from './lib/on-failure-destination.js'

// Destination types the kafka event sends failed batches to.
const KAFKA_DESTINATION_TYPES = ['sqs', 'sns', 's3', 'kafka']

// Lambda rejects these with ConsumptionMode Queue: a share group reads from its
// own position and acknowledges every record before the next fetch.
const QUEUE_MODE_UNSUPPORTED_KEYS = [
  'startingPosition',
  'startingPositionTimestamp',
  'maximumBatchingWindow',
]

class AwsCompileKafkaEvents {
  constructor(serverless) {
    this.serverless = serverless
    this.provider = this.serverless.getProvider('aws')

    this.hooks = {
      'package:compileEvents': async () => this.compileKafkaEvents(),
    }

    this.serverless.configSchemaHandler.defineFunctionEvent('aws', 'kafka', {
      description: `Self-managed Apache Kafka event configuration.
@see https://www.serverless.com/framework/docs/providers/aws/events/kafka
@see https://docs.aws.amazon.com/lambda/latest/dg/with-kafka.html
@remarks Self-managed Kafka event.
@example
events:
  - kafka:
      accessConfigurations:
        saslScram512Auth: arn:aws:secretsmanager:region:account:secret:name
      bootstrapServers:
        - broker1.example.com:9092
      topic: my-topic
      batchSize: 100`,
      type: 'object',
      properties: {
        accessConfigurations: {
          description: `Self-managed Kafka access configuration.`,
          type: 'object',
          minProperties: 1,
          properties: {
            vpcSubnet: {
              description: `VPC subnet ids used by the event source mapping.`,
              type: 'array',
              minItems: 1,
              items: {
                type: 'string',
                pattern: 'subnet-[a-z0-9]+',
              },
            },
            vpcSecurityGroup: {
              description: `VPC security group ids used by the event source mapping.`,
              type: 'array',
              minItems: 1,
              items: {
                type: 'string',
                pattern: 'sg-[a-z0-9]+',
              },
            },
            saslPlainAuth: {
              description: `Secrets Manager ARNs for SASL/PLAIN auth.`,
              type: 'array',
              minItems: 1,
              items: { $ref: '#/definitions/awsSecretsManagerArnString' },
            },
            saslScram256Auth: {
              description: `Secrets Manager ARNs for SASL/SCRAM-256 auth.`,
              type: 'array',
              minItems: 1,
              items: { $ref: '#/definitions/awsSecretsManagerArnString' },
            },
            saslScram512Auth: {
              description: `Secrets Manager ARNs for SASL/SCRAM-512 auth.`,
              type: 'array',
              minItems: 1,
              items: { $ref: '#/definitions/awsSecretsManagerArnString' },
            },
            clientCertificateTlsAuth: {
              description: `Secrets Manager ARNs containing client TLS certificates.`,
              type: 'array',
              minItems: 1,
              items: { $ref: '#/definitions/awsSecretsManagerArnString' },
            },
            serverRootCaCertificate: {
              description: `Secrets Manager ARNs containing server root CA certificates.`,
              type: 'array',
              minItems: 1,
              items: { $ref: '#/definitions/awsSecretsManagerArnString' },
            },
          },
          additionalProperties: false,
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
        bootstrapServers: {
          description: `Kafka bootstrap servers.`,
          type: 'array',
          minItems: 1,
          items: {
            type: 'string',
          },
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
          description: `Topic to consume from.`,
          type: 'string',
        },
        consumerGroupId: {
          description: `Consumer group ID for the Kafka consumer.`,
          type: 'string',
          maxLength: 200,
          pattern: '[a-zA-Z0-9-/*:_+=.@-]*',
        },
        consumptionMode: {
          description: `How Lambda reads the topic: stream (default) reads each partition in order with a consumer group; queue reads it with a Kafka share group, so many pollers process one partition at once, unordered. Queue mode needs Apache Kafka 4.2 or later with share groups enabled, and doesn't take startingPosition, startingPositionTimestamp or maximumBatchingWindow. Any case.
@see https://docs.aws.amazon.com/lambda/latest/dg/polling-kafka-queue.html
@example 'queue'`,
          type: 'string',
          pattern: anyCasePattern(KAFKA_CONSUMPTION_MODES),
        },
        functionResponseType: kafkaFunctionResponseTypeSchema,
        destinations: onFailureDestinationsSchema,
        filterPatterns: { $ref: '#/definitions/filterPatterns' },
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
      required: ['accessConfigurations', 'bootstrapServers', 'topic'],
    })
  }

  compileKafkaEvents() {
    this.validatePollerGroupModes()

    this.serverless.service.getAllFunctions().forEach((functionName) => {
      const functionObj = this.serverless.service.getFunction(functionName)
      const cfTemplate =
        this.serverless.service.provider.compiledCloudFormationTemplate
      const skipGlobalRolePermissions = usesDedicatedPerFunctionRole({
        functionObject: functionObj,
        serverless: this.serverless,
        awsProvider: this.provider,
      })

      // Collect Kafka events with their index and iterate from end to start.
      // Rationale:
      // - Historically, Kafka EventSourceMapping logical IDs were derived only from the topic
      //   (see getKafkaEventLogicalId). When multiple kafka events used the same topic (and often
      //   the same consumer group) but different clusters, they collided under one logical ID and
      //   effectively only the last event “won”.
      // - We must preserve backward compatibility for existing stacks. The mapping that previously
      //   “won” must keep the legacy (topic-only) logical ID to avoid resource replacement.
      // - For additional mappings for the same topic, we now append a short, deterministic hash
      //   derived from the source identity (sorted bootstrapServers + topic + consumerGroupId)
      //   to guarantee uniqueness without being impacted by property order.
      // - Reverse iteration naturally implements the “last-wins keeps legacy” rule without a
      //   pre-scan: the first time we see a base ID while walking from the end is the winner; any
      //   earlier duplicates get a suffixed ID.
      const kafkaEvents = functionObj.events
        .map((event, index) => ({ event, index }))
        .filter(({ event }) => Boolean(event.kafka))
      const assignedBaseIds = new Set()

      // It is required to add the following statement in order to be able to connect to Kafka cluster
      const ec2Statement = {
        Effect: 'Allow',
        Action: [
          'ec2:CreateNetworkInterface',
          'ec2:DescribeNetworkInterfaces',
          'ec2:DescribeVpcs',
          'ec2:DeleteNetworkInterface',
          'ec2:DescribeSubnets',
          'ec2:DescribeSecurityGroups',
        ],
        Resource: '*',
      }

      // The omission of kms:Decrypt is intentional, since we won't know
      // which resources should be valid to decrypt.  It's also probably
      // not best practice to allow '*' for this.
      const secretsManagerStatement = {
        Effect: 'Allow',
        Action: ['secretsmanager:GetSecretValue'],
        Resource: [],
      }

      const onFailureStatements = createOnFailureStatements()

      let hasKafkaEvent = false
      let needsEc2Permissions = false

      for (let i = kafkaEvents.length - 1; i >= 0; i--) {
        const { event } = kafkaEvents[i]

        const {
          accessConfigurations: { vpcSecurityGroup, vpcSubnet },
        } = event.kafka

        if (
          (vpcSecurityGroup && !vpcSubnet) ||
          (vpcSubnet && !vpcSecurityGroup)
        ) {
          const missing = vpcSecurityGroup ? 'vpcSubnet' : 'vpcSecurityGroup'
          throw new ServerlessError(
            `You must specify at least one "${missing}" accessConfiguration for function: ${functionName}`,
            'FUNCTION_KAFKA_VPC_ACCESS_CONFIGURATION_INVALID',
          )
        }

        hasKafkaEvent = true
        const {
          topic,
          batchSize,
          maximumBatchingWindow,
          enabled,
          consumerGroupId,
        } = event.kafka
        const consumptionMode = this.resolveConsumptionMode(
          functionName,
          event.kafka,
        )
        const isQueueMode = consumptionMode === 'queue'
        const startingPosition = isQueueMode
          ? undefined
          : event.kafka.startingPosition || 'TRIM_HORIZON'
        const startingPositionTimestamp = event.kafka.startingPositionTimestamp

        if (
          startingPosition === 'AT_TIMESTAMP' &&
          startingPositionTimestamp == null
        ) {
          throw new ServerlessError(
            `You must specify startingPositionTimestamp for function: ${functionName} when startingPosition is AT_TIMESTAMP.`,
            'FUNCTION_KAFKA_STARTING_POSITION_TIMESTAMP_INVALID',
          )
        }

        // Base logical ID uses topic only (legacy behavior, subject to collisions)
        const baseKafkaEventLogicalId =
          this.provider.naming.getKafkaEventLogicalId(functionName, topic)
        // If this base ID was already claimed by a later event, generate a
        // disambiguated ID using the identity hash; otherwise keep legacy.
        let kafkaEventLogicalId
        if (assignedBaseIds.has(baseKafkaEventLogicalId)) {
          kafkaEventLogicalId = this.provider.naming.getKafkaEventLogicalId(
            functionName,
            topic,
            consumerGroupId,
            event.kafka.bootstrapServers,
          )
        } else {
          assignedBaseIds.add(baseKafkaEventLogicalId)
          kafkaEventLogicalId = baseKafkaEventLogicalId
        }
        const dependsOn = [
          this.provider.resolveFunctionIamRoleResourceName(functionObj),
          _.get(functionObj.targetAlias, 'logicalId'),
        ].filter(Boolean)

        const kafkaResource = {
          Type: 'AWS::Lambda::EventSourceMapping',
          DependsOn: dependsOn,
          Properties: {
            FunctionName: resolveLambdaTarget(functionName, functionObj),
            ...(startingPosition && { StartingPosition: startingPosition }),
            SelfManagedEventSource: {
              Endpoints: {
                KafkaBootstrapServers: event.kafka.bootstrapServers,
              },
            },
            Topics: [topic],
          },
        }

        kafkaResource.Properties.SourceAccessConfigurations = []
        Object.entries(event.kafka.accessConfigurations).forEach(
          ([accessConfigurationType, accessConfigurationValues]) => {
            let type
            let prefix = ''
            let needsSecretsManagerPermissions = false
            switch (accessConfigurationType) {
              case 'vpcSubnet':
                type = 'VPC_SUBNET'
                prefix = 'subnet:'
                needsEc2Permissions = true
                break
              case 'vpcSecurityGroup':
                type = 'VPC_SECURITY_GROUP'
                prefix = 'security_group:'
                needsEc2Permissions = true
                break
              case 'saslPlainAuth':
                type = 'BASIC_AUTH'
                needsSecretsManagerPermissions = true
                break
              case 'saslScram256Auth':
                type = 'SASL_SCRAM_256_AUTH'
                needsSecretsManagerPermissions = true
                break
              case 'saslScram512Auth':
                type = 'SASL_SCRAM_512_AUTH'
                needsSecretsManagerPermissions = true
                break
              case 'clientCertificateTlsAuth':
                type = 'CLIENT_CERTIFICATE_TLS_AUTH'
                needsSecretsManagerPermissions = true
                break
              case 'serverRootCaCertificate':
                type = 'SERVER_ROOT_CA_CERTIFICATE'
                needsSecretsManagerPermissions = true
                break
              default:
                type = accessConfigurationType
            }

            accessConfigurationValues.forEach((accessConfigurationValue) => {
              if (needsSecretsManagerPermissions) {
                secretsManagerStatement.Resource.push(accessConfigurationValue)
              }
              kafkaResource.Properties.SourceAccessConfigurations.push({
                Type: type,
                URI: `${prefix}${accessConfigurationValue}`,
              })
            })
          },
        )

        if (batchSize) {
          kafkaResource.Properties.BatchSize = batchSize
        }

        if (maximumBatchingWindow) {
          kafkaResource.Properties.MaximumBatchingWindowInSeconds =
            maximumBatchingWindow
        }

        if (enabled != null) {
          kafkaResource.Properties.Enabled = enabled
        }

        const functionResponseTypes = compileKafkaFunctionResponseTypes({
          eventType: 'kafka',
          functionName,
          functionResponseType: event.kafka.functionResponseType,
          provisionedPollers: event.kafka.provisionedPollers,
        })
        if (functionResponseTypes) {
          kafkaResource.Properties.FunctionResponseTypes = functionResponseTypes
        }

        // Only queue mode is emitted: stream is Lambda's default, so an explicit
        // `consumptionMode: stream` compiles like an unset key and never
        // updates a deployed mapping (Lambda refuses updates that carry
        // ConsumerGroupId).
        if (consumerGroupId || isQueueMode) {
          kafkaResource.Properties.SelfManagedKafkaEventSourceConfig = {
            ...(consumerGroupId && { ConsumerGroupId: consumerGroupId }),
            ...(isQueueMode && {
              ConsumptionMode: toCloudFormationConsumptionMode(consumptionMode),
            }),
          }
        }

        if (event.kafka.destinations) {
          const destination = resolveOnFailureDestination(
            event.kafka.destinations.onFailure,
            { eventType: 'kafka', functionName },
          )
          if (!KAFKA_DESTINATION_TYPES.includes(destination.type)) {
            throw new ServerlessError(
              `The "kafka" event of function "${functionName}" sends failed batches to ${JSON.stringify(destination.arn)}, which is not an SQS queue, SNS topic, S3 bucket or Kafka topic. The kafka event's destinations.onFailure takes an SQS queue, SNS topic or S3 bucket ARN, or kafka://<topic>.`,
              'FUNCTION_KAFKA_DESTINATION_TYPE_UNSUPPORTED',
            )
          }
          const { provisionedPollers } = event.kafka
          assertOnFailureDestinationFits(destination, {
            eventType: 'kafka',
            functionName,
            topics: [topic],
            provisioned:
              provisionedPollers != null &&
              typeof provisionedPollers === 'object' &&
              (provisionedPollers.min != null ||
                provisionedPollers.max != null),
          })
          addOnFailureDestination(onFailureStatements, destination)
          kafkaResource.Properties.DestinationConfig = {
            OnFailure: { Destination: destination.arn },
          }
        }

        if (startingPositionTimestamp != null) {
          kafkaResource.Properties.StartingPositionTimestamp =
            startingPositionTimestamp
        }

        const filterPatterns = event.kafka.filterPatterns
        if (filterPatterns) {
          kafkaResource.Properties.FilterCriteria = {
            Filters: filterPatterns.map((pattern) => ({
              Pattern: JSON.stringify(pattern),
            })),
          }
        }

        const provisionedPollers = event.kafka.provisionedPollers
        if (provisionedPollers && typeof provisionedPollers === 'object') {
          if (
            provisionedPollers.min != null &&
            provisionedPollers.max != null &&
            provisionedPollers.min > provisionedPollers.max
          ) {
            throw new ServerlessError(
              `The "kafka" event of function "${functionName}" has "provisionedPollers.min" (${provisionedPollers.min}) greater than "max" (${provisionedPollers.max}).`,
              'EVENT_PROVISIONED_POLLERS_INVALID',
            )
          }
          kafkaResource.Properties.ProvisionedPollerConfig = {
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
          kafkaResource.Properties.ProvisionedPollerConfig = {}
        }

        cfTemplate.Resources[kafkaEventLogicalId] = kafkaResource
      }

      // https://docs.aws.amazon.com/lambda/latest/dg/smaa-permissions.html
      if (
        !skipGlobalRolePermissions &&
        cfTemplate.Resources.IamRoleLambdaExecution &&
        hasKafkaEvent
      ) {
        const statement =
          cfTemplate.Resources.IamRoleLambdaExecution.Properties.Policies[0]
            .PolicyDocument.Statement
        if (secretsManagerStatement.Resource.length) {
          statement.push(secretsManagerStatement)
        }
        if (needsEc2Permissions) {
          statement.push(ec2Statement)
        }
        pushOnFailureStatements(onFailureStatements, statement)
      }
    })
  }

  /**
   * The event's consumption mode in lowercase, or `undefined` when the event
   * doesn't set one. Throws for an unknown value, which a
   * `configValidationMode: warn` service can still reach, and for keys Lambda
   * rejects in queue mode.
   */
  resolveConsumptionMode(functionName, kafkaEvent) {
    if (kafkaEvent.consumptionMode == null) return undefined
    const consumptionMode = normalizeKafkaConsumptionMode(
      kafkaEvent.consumptionMode,
    )
    if (!consumptionMode) {
      throw new ServerlessError(
        `The "kafka" event of function "${functionName}" has consumptionMode ${JSON.stringify(kafkaEvent.consumptionMode)}. Use "stream" or "queue".`,
        'FUNCTION_KAFKA_CONSUMPTION_MODE_INVALID',
      )
    }
    if (consumptionMode === 'queue') {
      const unsupported = QUEUE_MODE_UNSUPPORTED_KEYS.filter(
        (key) => kafkaEvent[key] != null,
      )
      if (unsupported.length) {
        throw new ServerlessError(
          `The "kafka" event of function "${functionName}" sets consumptionMode "queue" with ${unsupported
            .map((key) => `"${key}"`)
            .join(
              ', ',
            )}. Lambda reads a topic in queue mode from the share group's position, with no batching window, so remove ${
            unsupported.length > 1 ? 'these keys' : 'this key'
          } from the event.`,
          'FUNCTION_KAFKA_QUEUE_MODE_UNSUPPORTED_OPTION',
        )
      }
    }
    return consumptionMode
  }

  /**
   * Lambda keeps queue-mode and stream-mode mappings in separate poller
   * groups. Within this service, report a group shared by both modes before
   * deploying; across services Lambda's own error applies.
   */
  validatePollerGroupModes() {
    const firstByGroup = new Map()
    for (const functionName of this.serverless.service.getAllFunctions()) {
      const functionObj = this.serverless.service.getFunction(functionName)
      for (const event of functionObj.events || []) {
        const group = event?.kafka?.provisionedPollers?.group
        if (typeof group !== 'string' || !group) continue
        // An unknown mode gets its own error from resolveConsumptionMode
        if (
          event.kafka.consumptionMode != null &&
          !normalizeKafkaConsumptionMode(event.kafka.consumptionMode)
        ) {
          continue
        }
        const mode =
          normalizeKafkaConsumptionMode(event.kafka.consumptionMode) ?? 'stream'
        const first = firstByGroup.get(group)
        if (!first) {
          firstByGroup.set(group, { functionName, mode })
          continue
        }
        if (first.mode === mode) continue
        const functions =
          first.functionName === functionName
            ? `function "${functionName}"`
            : `functions "${first.functionName}" and "${functionName}"`
        throw new ServerlessError(
          `The "kafka" events of ${functions} share provisionedPollers.group "${group}" but use different consumption modes. Lambda keeps queue-mode and stream-mode event source mappings in separate poller groups, so give each mode its own group name.`,
          'FUNCTION_KAFKA_POLLER_GROUP_MODE_MISMATCH',
        )
      }
    }
  }
}

export default AwsCompileKafkaEvents
