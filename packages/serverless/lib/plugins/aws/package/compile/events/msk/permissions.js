import _ from 'lodash'
import {
  resolveOnFailureDestination,
  createOnFailureStatements,
  addOnFailureDestination,
  pushOnFailureStatements,
} from '../lib/on-failure-destination.js'

/**
 * Execution-role statements the msk event needs. The shared role
 * (`msk/index.js`) and dedicated per-function roles
 * (`roles-per-function-permissions.js`) both use these, so the two stay the
 * same.
 *
 * Lambda checks some of these permissions when it creates the event source
 * mapping (cluster describe calls, the SASL/SCRAM secret and its key) and the
 * rest when it polls (the `kafka-cluster` actions for IAM authentication).
 */

const createEc2Statement = () => ({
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

// IAM reads * and ? in a resource as wildcards, but a consumer group name is
// a literal: ${*} and ${?} keep a group such as `orders*` from matching others.
const escapeIamWildcards = (value) =>
  value.replace(/[*?]/g, (char) => `\${${char}}`)

/**
 * The ARN of a topic or group in the cluster: `:cluster/<name>/<uuid>`
 * becomes `:<kind>/<name>/<uuid><suffix>`. A CloudFormation intrinsic is
 * split around `:cluster/` at deploy time.
 *
 * @param {string|object} clusterArn
 * @param {'topic'|'group'} kind
 * @param {string} suffix
 */
export const getMskClusterChildArn = (clusterArn, kind, suffix) => {
  if (typeof clusterArn === 'string') {
    return `${clusterArn.replace(':cluster/', `:${kind}/`)}${suffix}`
  }
  const parts = { 'Fn::Split': [':cluster/', clusterArn] }
  return {
    'Fn::Join': [
      '',
      [
        { 'Fn::Select': [0, parts] },
        `:${kind}/`,
        { 'Fn::Select': [1, parts] },
        suffix,
      ],
    ],
  }
}

/**
 * The statements for every msk event of one function, in the order they go
 * into the role's policy. Empty when the function has no msk event.
 *
 * - every cluster: DescribeCluster, DescribeClusterV2 (MSK Serverless) and
 *   GetBootstrapBrokers, plus the EC2 networking statement;
 * - `saslScram512`: ListScramSecrets on the cluster, GetSecretValue on the
 *   secret, and kms:Decrypt limited to Secrets Manager decrypting that secret
 *   (the secret's key isn't in the config);
 * - otherwise (IAM authentication, which MSK Serverless always uses): connect
 *   to the cluster, read the topic, and manage the consumer group;
 * - `destinations.onFailure`: send to the queue, topic or bucket; for a
 *   `kafka://` topic with IAM authentication, write to it.
 *
 * `discoveryClusterArns` adds clusters that get only the discovery and EC2
 * statements: the clusters of functions with a role of their own, whose
 * authentication and destination grants belong on that role.
 *
 * @param {{functionName: string, functionObject: {events?: unknown[]}, discoveryClusterArns?: unknown[]}} params
 * @returns {object[]}
 */
export const buildMskStatements = ({
  functionName,
  functionObject,
  discoveryClusterArns = [],
}) => {
  const clusters = []
  const events = Array.isArray(functionObject.events)
    ? functionObject.events
    : []
  const scramSecrets = []
  const scramClusters = []
  const connectClusters = []
  const topicArns = []
  const groupArns = []
  const onFailureStatements = createOnFailureStatements()

  for (const event of events) {
    if (!event || !event.msk) continue
    const { arn, topic, saslScram512, consumerGroupId, destinations } =
      event.msk
    if (!arn) continue
    clusters.push(arn)

    const usesIamAuth = saslScram512 == null
    if (usesIamAuth) {
      connectClusters.push(arn)
      topicArns.push(getMskClusterChildArn(arn, 'topic', `/${topic}`))
      groupArns.push(
        getMskClusterChildArn(
          arn,
          'group',
          `/${consumerGroupId ? escapeIamWildcards(consumerGroupId) : '*'}`,
        ),
      )
    } else {
      scramClusters.push(arn)
      scramSecrets.push(saslScram512)
    }

    if (destinations) {
      addOnFailureDestination(
        onFailureStatements,
        resolveOnFailureDestination(destinations.onFailure, {
          eventType: 'msk',
          functionName,
        }),
        // With SASL/SCRAM, Lambda writes to a Kafka topic as the SCRAM user,
        // so the cluster's ACLs decide; with IAM authentication the role does
        usesIamAuth
          ? { kafkaTopicArnPrefix: getMskClusterChildArn(arn, 'topic', '') }
          : {},
      )
    }
  }

  // Two events on the same cluster, topic or secret need one entry each
  const unique = (list) => _.uniqWith(list, _.isEqual)
  // Clusters of functions with their own role keep the two actions they
  // have always had here, and gain nothing new
  const discoveryOnlyClusters = unique(discoveryClusterArns).filter(
    (arn) => !clusters.some((cluster) => _.isEqual(cluster, arn)),
  )
  if (!clusters.length && !discoveryOnlyClusters.length) return []

  const statements = []
  if (clusters.length) {
    statements.push({
      Effect: 'Allow',
      Action: [
        'kafka:DescribeCluster',
        'kafka:DescribeClusterV2',
        'kafka:GetBootstrapBrokers',
      ],
      Resource: unique(clusters),
    })
  }
  if (discoveryOnlyClusters.length) {
    statements.push({
      Effect: 'Allow',
      Action: ['kafka:DescribeCluster', 'kafka:GetBootstrapBrokers'],
      Resource: discoveryOnlyClusters,
    })
  }

  if (scramSecrets.length) {
    statements.push(
      {
        Effect: 'Allow',
        Action: ['kafka:ListScramSecrets'],
        Resource: unique(scramClusters),
      },
      {
        Effect: 'Allow',
        Action: ['secretsmanager:GetSecretValue'],
        Resource: unique(scramSecrets),
      },
      // One statement per secret: each condition names a single secret
      ...unique(scramSecrets).map((secretArn) => ({
        Effect: 'Allow',
        Action: ['kms:Decrypt'],
        Resource: '*',
        Condition: {
          StringEquals: {
            'kms:ViaService': {
              'Fn::Sub': 'secretsmanager.${AWS::Region}.amazonaws.com',
            },
            'kms:EncryptionContext:SecretARN': secretArn,
          },
        },
      })),
    )
  }

  if (connectClusters.length) {
    statements.push(
      {
        Effect: 'Allow',
        Action: ['kafka-cluster:Connect'],
        Resource: unique(connectClusters),
      },
      {
        Effect: 'Allow',
        Action: ['kafka-cluster:DescribeTopic', 'kafka-cluster:ReadData'],
        Resource: unique(topicArns),
      },
      {
        Effect: 'Allow',
        Action: ['kafka-cluster:DescribeGroup', 'kafka-cluster:AlterGroup'],
        Resource: unique(groupArns),
      },
    )
  }

  for (const statement of Object.values(onFailureStatements)) {
    statement.Resource = unique(statement.Resource)
  }
  pushOnFailureStatements(onFailureStatements, statements)
  statements.push(createEc2Statement())
  return statements
}
