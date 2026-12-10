import _ from 'lodash'
import resolveFileSystemType from '../../utils/resolve-file-system-type.js'
import getStreamNameFromArn from '../../utils/get-stream-name-from-arn.js'
import { grantWebAppLogGroups } from '../../web-apps/iam.js'
import { SYNC_STATE_STATEMENT } from '../../cloud-extensions/compile.js'
import { getResolvedCloudExtensions } from '../../cloud-extensions/resolve.js'
import {
  resolveOnFailureDestination,
  createOnFailureStatements,
  addOnFailureDestination,
  pushOnFailureStatements,
} from '../compile/events/lib/on-failure-destination.js'

function applyLogPermissions({
  functionObject,
  policyStatements,
  serverless,
  provider,
}) {
  const awsProvider = provider || serverless.getProvider('aws')
  const configProvider = serverless.service.provider || {}

  const resolvedLogGroupName =
    functionObject?.logs?.logGroup ||
    configProvider.logs?.lambda?.logGroup ||
    awsProvider.naming.getLogGroupName(functionObject.name, {
      logGroupClass: awsProvider.getLogGroupClass(functionObject),
    })

  policyStatements[0] = {
    Effect: 'Allow',
    Action: [
      'logs:CreateLogStream',
      'logs:CreateLogGroup',
      'logs:PutLogEvents',
    ],
    Resource: [
      // logs:CreateLogGroup needs the log group ARN; the `:*:*` variant only
      // matches log stream ARNs.
      {
        'Fn::Sub':
          'arn:${AWS::Partition}:logs:${AWS::Region}:${AWS::AccountId}' +
          `:log-group:${resolvedLogGroupName}`,
      },
      {
        'Fn::Sub':
          'arn:${AWS::Partition}:logs:${AWS::Region}:${AWS::AccountId}' +
          `:log-group:${resolvedLogGroupName}:*:*`,
      },
    ],
  }

  if (functionObject && functionObject.disableLogs) {
    policyStatements.push({
      Effect: 'Deny',
      Action: ['logs:PutLogEvents'],
      Resource: [
        {
          'Fn::Sub':
            'arn:${AWS::Partition}:logs:${AWS::Region}:${AWS::AccountId}' +
            `:log-group:${resolvedLogGroupName}:*:*`,
        },
      ],
    })
  }
}

// A web app's role: the two statements of the shared role's template,
// granting the web function's log groups.
function applyWebAppLogPermissions({ webFunctionName, policyStatements }) {
  policyStatements[0] = {
    Effect: 'Allow',
    Action: ['logs:CreateLogStream', 'logs:CreateLogGroup', 'logs:TagResource'],
    Resource: [],
  }
  policyStatements[1] = {
    Effect: 'Allow',
    Action: ['logs:PutLogEvents'],
    Resource: [],
  }
  grantWebAppLogGroups(policyStatements, webFunctionName)
}

function applyVpcPermissions({
  functionObject,
  functionIamRole,
  configProvider,
}) {
  if (!_.isEmpty(functionObject.vpc) || !_.isEmpty(configProvider.vpc)) {
    functionIamRole.Properties.ManagedPolicyArns.push({
      'Fn::Join': [
        '',
        [
          'arn:',
          { Ref: 'AWS::Partition' },
          ':iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole',
        ],
      ],
    })
  }
}

function applyDurablePermissions({ functionObject, functionIamRole }) {
  if (!functionObject.durableConfig) return

  functionIamRole.Properties.ManagedPolicyArns.push({
    'Fn::Join': [
      '',
      [
        'arn:',
        { Ref: 'AWS::Partition' },
        ':iam::aws:policy/service-role/AWSLambdaBasicDurableExecutionRolePolicy',
      ],
    ],
  })
}

function applyStreamPermissions({
  functionName,
  functionObject,
  policyStatements,
  provider,
  throwError,
}) {
  if (!Array.isArray(functionObject.events) || !functionObject.events.length)
    return
  const dynamodbStreamStatement = {
    Effect: 'Allow',
    Action: [
      'dynamodb:GetRecords',
      'dynamodb:GetShardIterator',
      'dynamodb:DescribeStream',
      'dynamodb:ListStreams',
    ],
    Resource: [],
  }
  const kinesisStreamStatement = {
    Effect: 'Allow',
    Action: [
      'kinesis:GetRecords',
      'kinesis:GetShardIterator',
      'kinesis:DescribeStream',
      'kinesis:ListStreams',
    ],
    Resource: [],
  }
  const kinesisStreamWithConsumerStatement = {
    Effect: 'Allow',
    Action: [
      'kinesis:GetRecords',
      'kinesis:GetShardIterator',
      'kinesis:DescribeStreamSummary',
      'kinesis:ListShards',
    ],
    Resource: [],
  }
  const kinesisConsumerStatement = {
    Effect: 'Allow',
    Action: ['kinesis:SubscribeToShard'],
    Resource: [],
  }
  const onFailureStatements = createOnFailureStatements()
  for (const event of functionObject.events) {
    if (!event.stream) continue
    const streamArn = event.stream.arn || event.stream
    const streamType = event.stream.type || String(streamArn).split(':')[2]
    switch (streamType) {
      case 'dynamodb':
        dynamodbStreamStatement.Resource.push(streamArn)
        break
      case 'kinesis':
        if (event.stream.consumer) {
          kinesisStreamWithConsumerStatement.Resource.push(streamArn)
          if (event.stream.consumer === true) {
            const streamName = getStreamNameFromArn(streamArn)
            const consumerName = provider.naming.getStreamConsumerName(
              functionName,
              streamName,
            )
            kinesisConsumerStatement.Resource.push({
              Ref: provider.naming.getStreamConsumerLogicalId(consumerName),
            })
          } else {
            kinesisConsumerStatement.Resource.push(event.stream.consumer)
          }
        } else {
          kinesisStreamStatement.Resource.push(streamArn)
        }
        break
      default:
        if (typeof throwError === 'function') {
          throwError(
            `Unsupported stream type: ${streamType} for function: `,
            functionObject,
          )
        }
    }
    if (event.stream.destinations) {
      addOnFailureDestination(
        onFailureStatements,
        resolveOnFailureDestination(event.stream.destinations.onFailure, {
          eventType: 'stream',
          functionName,
        }),
      )
    }
  }
  if (dynamodbStreamStatement.Resource.length) {
    policyStatements.push(dynamodbStreamStatement)
  }
  if (kinesisStreamStatement.Resource.length) {
    policyStatements.push(kinesisStreamStatement)
  }
  if (kinesisStreamWithConsumerStatement.Resource.length) {
    policyStatements.push(kinesisStreamWithConsumerStatement)
  }
  if (kinesisConsumerStatement.Resource.length) {
    policyStatements.push(kinesisConsumerStatement)
  }
  pushOnFailureStatements(onFailureStatements, policyStatements)
}

function applySqsPermissions({ functionObject, policyStatements }) {
  const sqsStatement = {
    Effect: 'Allow',
    Action: [
      'sqs:ReceiveMessage',
      'sqs:DeleteMessage',
      'sqs:GetQueueAttributes',
    ],
    Resource: [],
  }
  if (!Array.isArray(functionObject.events)) return
  for (const event of functionObject.events) {
    if (event.sqs) {
      const sqsArn = event.sqs.arn || event.sqs
      sqsStatement.Resource.push(sqsArn)
    }
  }
  if (sqsStatement.Resource.length) {
    policyStatements.push(sqsStatement)
  }
}

function applyOnErrorPermissions({ functionObject, policyStatements }) {
  if (!_.isEmpty(functionObject.onError)) {
    policyStatements.push({
      Effect: 'Allow',
      Action: ['sns:Publish'],
      Resource: functionObject.onError,
    })
  }
}

function applyWebsocketsPermissions({ functionObject, policyStatements }) {
  if (!Array.isArray(functionObject.events)) return
  const hasWebsocketEvent = functionObject.events.some(
    (event) => event.websocket,
  )
  if (!hasWebsocketEvent) return

  policyStatements.push({
    Effect: 'Allow',
    Action: ['execute-api:ManageConnections'],
    Resource: [
      {
        'Fn::Sub': 'arn:${AWS::Partition}:execute-api:*:*:*/@connections/*',
      },
    ],
  })
}

function applyMqPermissions({ functionObject, policyStatements }) {
  if (!Array.isArray(functionObject.events)) return

  const secretsResources = []
  const brokerResources = []
  let needsEc2Permissions = false

  for (const event of functionObject.events) {
    if (event.rabbitmq) {
      const { basicAuthArn, arn } = event.rabbitmq
      if (basicAuthArn) secretsResources.push(basicAuthArn)
      if (arn) brokerResources.push(arn)
      needsEc2Permissions = true
    }
    if (event.activemq) {
      const { basicAuthArn, arn } = event.activemq
      if (basicAuthArn) secretsResources.push(basicAuthArn)
      if (arn) brokerResources.push(arn)
      needsEc2Permissions = true
    }
  }

  if (secretsResources.length) {
    policyStatements.push({
      Effect: 'Allow',
      Action: ['secretsmanager:GetSecretValue'],
      Resource: secretsResources,
    })
  }

  if (brokerResources.length) {
    policyStatements.push({
      Effect: 'Allow',
      Action: ['mq:DescribeBroker'],
      Resource: brokerResources,
    })
  }

  if (needsEc2Permissions) {
    policyStatements.push({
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
    })
  }
}

function applyKafkaPermissions({
  functionName,
  functionObject,
  policyStatements,
}) {
  if (!Array.isArray(functionObject.events)) return

  const secretsResources = []
  let needsEc2Permissions = false
  const onFailureStatements = createOnFailureStatements()

  for (const event of functionObject.events) {
    if (event.kafka?.destinations) {
      addOnFailureDestination(
        onFailureStatements,
        resolveOnFailureDestination(event.kafka.destinations.onFailure, {
          eventType: 'kafka',
          functionName,
        }),
      )
    }
    if (!event.kafka || !event.kafka.accessConfigurations) continue
    const { accessConfigurations } = event.kafka
    for (const [type, values] of Object.entries(accessConfigurations)) {
      if (!Array.isArray(values) || !values.length) continue
      switch (type) {
        case 'vpcSubnet':
        case 'vpcSecurityGroup':
          needsEc2Permissions = true
          break
        case 'saslPlainAuth':
        case 'saslScram256Auth':
        case 'saslScram512Auth':
        case 'clientCertificateTlsAuth':
        case 'serverRootCaCertificate':
          for (const value of values) {
            secretsResources.push(value)
          }
          break
        default:
          break
      }
    }
  }

  if (secretsResources.length) {
    policyStatements.push({
      Effect: 'Allow',
      Action: ['secretsmanager:GetSecretValue'],
      Resource: secretsResources,
    })
  }

  if (needsEc2Permissions) {
    policyStatements.push({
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
    })
  }

  pushOnFailureStatements(onFailureStatements, policyStatements)
}

function applyMskPermissions({ functionObject, policyStatements }) {
  if (!Array.isArray(functionObject.events)) return

  const mskResources = []
  let needsEc2Permissions = false

  for (const event of functionObject.events) {
    if (!event.msk) continue
    const { arn } = event.msk
    if (arn) mskResources.push(arn)
    // MSK always needs EC2 networking permissions when used
    needsEc2Permissions = true
  }

  if (mskResources.length) {
    policyStatements.push({
      Effect: 'Allow',
      Action: ['kafka:DescribeCluster', 'kafka:GetBootstrapBrokers'],
      Resource: mskResources,
    })
  }

  if (needsEc2Permissions) {
    policyStatements.push({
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
    })
  }
}

function applyCloudFrontPermissionsAndTrust({
  functionObject,
  functionIamRole,
  policyStatements,
}) {
  if (!Array.isArray(functionObject.events)) return
  const hasCloudFrontEvent = functionObject.events.some(
    (event) => event.cloudFront,
  )
  if (!hasCloudFrontEvent) return

  const assumeRole = functionIamRole.Properties.AssumeRolePolicyDocument
  if (assumeRole && Array.isArray(assumeRole.Statement)) {
    const lambdaAssumeStatement = assumeRole.Statement.find((statement) => {
      const principal = statement.Principal || {}
      const services = principal.Service
      if (Array.isArray(services)) {
        return services.includes('lambda.amazonaws.com')
      }
      return services === 'lambda.amazonaws.com'
    })
    if (lambdaAssumeStatement) {
      let services = lambdaAssumeStatement.Principal.Service
      if (!Array.isArray(services)) services = [services]
      if (!services.includes('edgelambda.amazonaws.com')) {
        services.push('edgelambda.amazonaws.com')
      }
      lambdaAssumeStatement.Principal.Service = services
    }
  }

  policyStatements.push({
    Effect: 'Allow',
    Action: [
      'logs:CreateLogGroup',
      'logs:CreateLogStream',
      'logs:PutLogEvents',
      'logs:TagResource',
    ],
    Resource: [{ 'Fn::Sub': 'arn:${AWS::Partition}:logs:*:*:*' }],
  })
}

function applySchedulerPermissionsAndTrust({
  functionName,
  functionObject,
  functionIamRole,
  policyStatements,
}) {
  if (!Array.isArray(functionObject.events)) return

  const schedulerResources = []

  for (const event of functionObject.events) {
    if (!event.schedule || !event.schedule.method) continue
    if (event.schedule.method !== 'scheduler') continue

    const functionArnBase =
      'arn:${AWS::Partition}:lambda:${AWS::Region}:${AWS::AccountId}' +
      `:function:${functionObject.name || functionName}`

    schedulerResources.push(
      { 'Fn::Sub': functionArnBase },
      { 'Fn::Sub': `${functionArnBase}:*` },
    )
  }

  if (!schedulerResources.length) return

  const assumeRole = functionIamRole.Properties.AssumeRolePolicyDocument
  if (assumeRole && Array.isArray(assumeRole.Statement)) {
    const lambdaAssumeStatement = assumeRole.Statement.find((statement) => {
      const principal = statement.Principal || {}
      const services = principal.Service
      if (Array.isArray(services)) {
        return services.includes('lambda.amazonaws.com')
      }
      return services === 'lambda.amazonaws.com'
    })
    if (lambdaAssumeStatement) {
      let services = lambdaAssumeStatement.Principal.Service
      if (!Array.isArray(services)) services = [services]
      if (!services.includes('scheduler.amazonaws.com')) {
        services.push('scheduler.amazonaws.com')
      }
      lambdaAssumeStatement.Principal.Service = services
    }
  }

  policyStatements.push({
    Effect: 'Allow',
    Action: ['lambda:InvokeFunction'],
    Resource: schedulerResources,
  })
}

function applyXrayPermissions({
  functionName,
  functionObject,
  policyStatements,
  serverless,
}) {
  const provider = serverless.service.provider || {}
  const providerTracing = provider.tracing && provider.tracing.lambda
  const tracing = functionObject.tracing || providerTracing
  if (!tracing) return

  const stmt = {
    Effect: 'Allow',
    Action: ['xray:PutTraceSegments', 'xray:PutTelemetryRecords'],
    Resource: ['*'],
  }

  const hasExisting = policyStatements.some((s) => _.isEqual(s, stmt))
  if (!hasExisting) {
    policyStatements.push(stmt)
  }
}

// A function attached to a Cloud Extensions profile: its runtime reads the
// profile with the function's role. Lambda@Edge functions and functions with
// cloudExtensions: false have no attachment.
function applyCloudExtensionsPermissions({
  functionName,
  serverless,
  policyStatements,
}) {
  const { attachments } = getResolvedCloudExtensions(serverless)
  if (!attachments.has(functionName)) return

  const hasExisting = policyStatements.some((s) =>
    _.isEqual(s, SYNC_STATE_STATEMENT),
  )
  if (!hasExisting) {
    policyStatements.push(_.cloneDeep(SYNC_STATE_STATEMENT))
  }
}

function applyKmsPermissions({ functionObject, policyStatements, serverless }) {
  const configProvider = serverless.service.provider || {}
  let kmsKeyArn
  if (configProvider.kmsKeyArn) kmsKeyArn = configProvider.kmsKeyArn
  if (functionObject.kmsKeyArn) kmsKeyArn = functionObject.kmsKeyArn
  if (!kmsKeyArn || typeof kmsKeyArn !== 'string') return
  policyStatements.push({
    Effect: 'Allow',
    Action: ['kms:Decrypt'],
    Resource: [kmsKeyArn],
  })
}

function applyFileSystemPermissions({ functionObject, policyStatements }) {
  const fileSystemConfig = functionObject.fileSystemConfig
  if (!fileSystemConfig || !fileSystemConfig.arn) return

  const fsType = resolveFileSystemType(fileSystemConfig)
  const actions =
    fsType === 's3files'
      ? ['s3files:ClientMount', 's3files:ClientWrite']
      : ['elasticfilesystem:ClientMount', 'elasticfilesystem:ClientWrite']

  const stmt = {
    Effect: 'Allow',
    Action: actions,
    Resource: [fileSystemConfig.arn],
  }

  policyStatements.push(stmt)
}

function getDestinationAction(destinationProperty) {
  if (typeof destinationProperty === 'object') {
    if (destinationProperty.type === 'function') return 'lambda:InvokeFunction'
    if (destinationProperty.type === 'sqs') return 'sqs:SendMessage'
    if (destinationProperty.type === 'sns') return 'sns:Publish'
    if (destinationProperty.type === 'eventBus') return 'events:PutEvents'
  }

  if (typeof destinationProperty === 'string') {
    if (
      !destinationProperty.startsWith('arn:') ||
      destinationProperty.includes(':function:')
    ) {
      return 'lambda:InvokeFunction'
    }
    if (destinationProperty.includes(':sqs:')) return 'sqs:SendMessage'
    if (destinationProperty.includes(':sns:')) return 'sns:Publish'
    if (destinationProperty.includes(':event-bus/')) return 'events:PutEvents'
  }

  return null
}

function getDestinationArn(destinationProperty, serverless) {
  if (typeof destinationProperty === 'object') {
    return destinationProperty.arn
  }

  if (
    typeof destinationProperty === 'string' &&
    destinationProperty.startsWith('arn:')
  ) {
    return destinationProperty
  }

  // It's a function name reference - build an ARN using Fn::Sub
  // We can't use Fn::GetAtt because it would create a circular dependency
  // if the target function also uses per-function roles
  const functionData = serverless.service.getFunction(destinationProperty)
  if (functionData) {
    return {
      'Fn::Sub': `arn:\${AWS::Partition}:lambda:\${AWS::Region}:\${AWS::AccountId}:function:${functionData.name}`,
    }
  }

  return destinationProperty
}

function applyDestinationPermissions({
  functionObject,
  policyStatements,
  serverless,
  throwError,
}) {
  const { destinations } = functionObject
  if (!destinations) return

  const processDestination = (destinationProperty) => {
    const action = getDestinationAction(destinationProperty)
    if (!action) {
      throwError(
        `Unsupported destination target ${JSON.stringify(destinationProperty)} for function: `,
        functionObject,
      )
      return
    }

    const resourceArn = getDestinationArn(destinationProperty, serverless)

    policyStatements.push({
      Effect: 'Allow',
      Action: action,
      Resource: resourceArn,
    })
  }

  if (destinations.onSuccess) {
    processDestination(destinations.onSuccess)
  }

  if (destinations.onFailure) {
    processDestination(destinations.onFailure)
  }
}

/**
 * @param {object} params
 * @param {string} [params.webFunctionName] - set for a web app (the entry is
 *   `webApps.<functionName>`): its role gets the web function's log groups and
 *   its KMS key, and none of the function permissions. No VPC policy: the
 *   network connector creates the network interfaces.
 */
export default function applyPerFunctionPermissions({
  functionName,
  functionObject,
  functionIamRole,
  policyStatements,
  serverless,
  provider,
  throwError,
  webFunctionName,
}) {
  if (!functionObject || !functionIamRole) return

  if (webFunctionName !== undefined) {
    applyWebAppLogPermissions({ webFunctionName, policyStatements })
    applyKmsPermissions({ functionObject, policyStatements, serverless })
    return
  }

  applyLogPermissions({
    functionObject,
    policyStatements,
    serverless,
    provider,
  })
  applyVpcPermissions({
    functionObject,
    functionIamRole,
    configProvider: serverless.service.provider || {},
  })
  applyDurablePermissions({ functionObject, functionIamRole })
  applyStreamPermissions({
    functionName,
    functionObject,
    policyStatements,
    provider: provider || serverless.getProvider('aws'),
    throwError,
  })
  applySqsPermissions({ functionObject, policyStatements })
  applyOnErrorPermissions({ functionObject, policyStatements })

  applyWebsocketsPermissions({ functionObject, policyStatements })
  applyMqPermissions({ functionObject, policyStatements })
  applyKafkaPermissions({ functionName, functionObject, policyStatements })
  applyMskPermissions({ functionObject, policyStatements })
  applyCloudFrontPermissionsAndTrust({
    functionObject,
    functionIamRole,
    policyStatements,
  })
  applySchedulerPermissionsAndTrust({
    functionName,
    functionObject,
    functionIamRole,
    policyStatements,
  })
  applyXrayPermissions({
    functionName,
    functionObject,
    policyStatements,
    serverless,
  })
  applyCloudExtensionsPermissions({
    functionName,
    serverless,
    policyStatements,
  })
  applyKmsPermissions({ functionObject, policyStatements, serverless })
  applyFileSystemPermissions({ functionObject, policyStatements })
  applyDestinationPermissions({
    functionObject,
    policyStatements,
    serverless,
    throwError,
  })
}
