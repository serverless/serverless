import { describe, it, expect } from '@jest/globals'
import {
  buildMskStatements,
  getMskClusterChildArn,
} from '../../../../../../../../../lib/plugins/aws/package/compile/events/msk/permissions.js'

const clusterArn =
  'arn:aws:kafka:us-east-1:111111111111:cluster/orders/abcd-1234-s1'
const secretArn =
  'arn:aws:secretsmanager:us-east-1:111111111111:secret:AmazonMSK_orders-AbCdEf'

const build = (...mskEvents) =>
  buildMskStatements({
    functionName: 'worker',
    functionObject: { events: mskEvents.map((msk) => ({ msk })) },
  })

const withAction = (statements, action) =>
  statements.filter((statement) => statement.Action.includes(action))

describe('getMskClusterChildArn', () => {
  it('swaps the cluster segment of a string ARN', () => {
    expect(getMskClusterChildArn(clusterArn, 'topic', '/orders')).toBe(
      'arn:aws:kafka:us-east-1:111111111111:topic/orders/abcd-1234-s1/orders',
    )
    expect(getMskClusterChildArn(clusterArn, 'group', '/*')).toBe(
      'arn:aws:kafka:us-east-1:111111111111:group/orders/abcd-1234-s1/*',
    )
  })

  it('splits an intrinsic around ":cluster/" at deploy time', () => {
    const arn = { 'Fn::ImportValue': 'orders-cluster-arn' }
    const parts = { 'Fn::Split': [':cluster/', arn] }
    expect(getMskClusterChildArn(arn, 'topic', '/orders')).toEqual({
      'Fn::Join': [
        '',
        [
          { 'Fn::Select': [0, parts] },
          ':topic/',
          { 'Fn::Select': [1, parts] },
          '/orders',
        ],
      ],
    })
  })
})

describe('buildMskStatements', () => {
  it('returns nothing for a function without msk events', () => {
    expect(
      buildMskStatements({
        functionName: 'worker',
        functionObject: { events: [{ sqs: 'arn:aws:sqs:x' }] },
      }),
    ).toEqual([])
    expect(
      buildMskStatements({ functionName: 'worker', functionObject: {} }),
    ).toEqual([])
  })

  it('grants the cluster describe calls, including DescribeClusterV2', () => {
    const [first] = build({ arn: clusterArn, topic: 'orders' })
    expect(first).toEqual({
      Effect: 'Allow',
      Action: [
        'kafka:DescribeCluster',
        'kafka:DescribeClusterV2',
        'kafka:GetBootstrapBrokers',
      ],
      Resource: [clusterArn],
    })
  })

  it('gives discovery-only clusters the two legacy actions, skipping clusters already granted', () => {
    const otherArn =
      'arn:aws:kafka:us-east-1:111111111111:cluster/other/efgh-5678-s1'
    const statements = buildMskStatements({
      functionName: 'shared role',
      functionObject: { events: [{ msk: { arn: clusterArn, topic: 'a' } }] },
      discoveryClusterArns: [clusterArn, otherArn, otherArn],
    })
    expect(statements[1]).toEqual({
      Effect: 'Allow',
      Action: ['kafka:DescribeCluster', 'kafka:GetBootstrapBrokers'],
      Resource: [otherArn],
    })
    expect(withAction(statements, 'kafka:DescribeClusterV2')).toEqual([
      expect.objectContaining({ Resource: [clusterArn] }),
    ])
  })

  it('ends with the EC2 networking statement', () => {
    const statements = build({ arn: clusterArn, topic: 'orders' })
    expect(statements.at(-1)).toEqual({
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
  })

  describe('with saslScram512', () => {
    const statements = build({
      arn: clusterArn,
      topic: 'orders',
      saslScram512: secretArn,
    })

    it('grants ListScramSecrets on the cluster', () => {
      expect(withAction(statements, 'kafka:ListScramSecrets')).toEqual([
        {
          Effect: 'Allow',
          Action: ['kafka:ListScramSecrets'],
          Resource: [clusterArn],
        },
      ])
    })

    it('grants GetSecretValue on the secret only', () => {
      expect(withAction(statements, 'secretsmanager:GetSecretValue')).toEqual([
        {
          Effect: 'Allow',
          Action: ['secretsmanager:GetSecretValue'],
          Resource: [secretArn],
        },
      ])
    })

    it('limits kms:Decrypt to Secrets Manager decrypting that secret', () => {
      expect(withAction(statements, 'kms:Decrypt')).toEqual([
        {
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
        },
      ])
    })

    it('grants no kafka-cluster actions', () => {
      expect(
        statements.filter((statement) =>
          statement.Action.some((action) =>
            action.startsWith('kafka-cluster:'),
          ),
        ),
      ).toEqual([])
    })
  })

  describe('with IAM authentication (no saslScram512)', () => {
    it('grants connect, topic read and consumer-group access', () => {
      const statements = build({ arn: clusterArn, topic: 'orders' })
      expect(statements).toContainEqual({
        Effect: 'Allow',
        Action: ['kafka-cluster:Connect'],
        Resource: [clusterArn],
      })
      expect(statements).toContainEqual({
        Effect: 'Allow',
        Action: ['kafka-cluster:DescribeTopic', 'kafka-cluster:ReadData'],
        Resource: [
          'arn:aws:kafka:us-east-1:111111111111:topic/orders/abcd-1234-s1/orders',
        ],
      })
      expect(statements).toContainEqual({
        Effect: 'Allow',
        Action: ['kafka-cluster:DescribeGroup', 'kafka-cluster:AlterGroup'],
        Resource: [
          'arn:aws:kafka:us-east-1:111111111111:group/orders/abcd-1234-s1/*',
        ],
      })
    })

    it('scopes the group grant to consumerGroupId when set', () => {
      const statements = build({
        arn: clusterArn,
        topic: 'orders',
        consumerGroupId: 'orders-worker',
      })
      expect(withAction(statements, 'kafka-cluster:AlterGroup')).toEqual([
        {
          Effect: 'Allow',
          Action: ['kafka-cluster:DescribeGroup', 'kafka-cluster:AlterGroup'],
          Resource: [
            'arn:aws:kafka:us-east-1:111111111111:group/orders/abcd-1234-s1/orders-worker',
          ],
        },
      ])
    })

    it('matches a consumerGroupId with an asterisk literally', () => {
      const statements = build({
        arn: clusterArn,
        topic: 'orders',
        consumerGroupId: 'orders-*',
      })
      expect(
        withAction(statements, 'kafka-cluster:AlterGroup')[0].Resource,
      ).toEqual([
        'arn:aws:kafka:us-east-1:111111111111:group/orders/abcd-1234-s1/orders-${*}',
      ])
    })

    it('grants no secret or key access', () => {
      const statements = build({ arn: clusterArn, topic: 'orders' })
      expect(withAction(statements, 'secretsmanager:GetSecretValue')).toEqual(
        [],
      )
      expect(withAction(statements, 'kms:Decrypt')).toEqual([])
      expect(withAction(statements, 'kafka:ListScramSecrets')).toEqual([])
    })
  })

  it('lists a cluster, topic or secret once when two events share it', () => {
    const statements = build(
      { arn: clusterArn, topic: 'orders', saslScram512: secretArn },
      { arn: clusterArn, topic: 'orders', saslScram512: secretArn },
    )
    expect(statements[0].Resource).toEqual([clusterArn])
    expect(withAction(statements, 'kms:Decrypt')).toHaveLength(1)
    expect(
      withAction(statements, 'secretsmanager:GetSecretValue')[0].Resource,
    ).toEqual([secretArn])
  })

  it('mixes SCRAM and IAM-authenticated clusters in one function', () => {
    const otherCluster =
      'arn:aws:kafka:us-east-1:111111111111:cluster/payments/ef01-s1'
    const statements = build(
      { arn: clusterArn, topic: 'orders', saslScram512: secretArn },
      { arn: otherCluster, topic: 'payments' },
    )
    expect(statements[0].Resource).toEqual([clusterArn, otherCluster])
    expect(
      withAction(statements, 'kafka:ListScramSecrets')[0].Resource,
    ).toEqual([clusterArn])
    expect(withAction(statements, 'kafka-cluster:Connect')[0].Resource).toEqual(
      [otherCluster],
    )
  })

  describe('on-failure destinations', () => {
    it.each([
      [
        'an SQS queue',
        'arn:aws:sqs:us-east-1:111111111111:orders-failed',
        {
          Effect: 'Allow',
          Action: ['sqs:ListQueues', 'sqs:SendMessage'],
          Resource: ['arn:aws:sqs:us-east-1:111111111111:orders-failed'],
        },
      ],
      [
        'an SNS topic',
        'arn:aws:sns:us-east-1:111111111111:orders-failed',
        {
          Effect: 'Allow',
          Action: ['sns:Publish'],
          Resource: ['arn:aws:sns:us-east-1:111111111111:orders-failed'],
        },
      ],
      [
        'an S3 bucket',
        'arn:aws:s3:::orders-failed',
        {
          Effect: 'Allow',
          Action: ['s3:PutObject', 's3:ListBucket'],
          Resource: [
            'arn:aws:s3:::orders-failed',
            'arn:aws:s3:::orders-failed/*',
          ],
        },
      ],
    ])('grants sending to %s', (_name, onFailure, expected) => {
      expect(
        build({
          arn: clusterArn,
          topic: 'orders',
          destinations: { onFailure },
        }),
      ).toContainEqual(expected)
    })

    it('grants writing to a kafka:// topic with IAM authentication', () => {
      expect(
        build({
          arn: clusterArn,
          topic: 'orders',
          provisionedPollers: { min: 1 },
          destinations: { onFailure: 'kafka://orders-dlt' },
        }),
      ).toContainEqual({
        Effect: 'Allow',
        Action: ['kafka-cluster:WriteData', 'kafka-cluster:DescribeTopic'],
        Resource: [
          'arn:aws:kafka:us-east-1:111111111111:topic/orders/abcd-1234-s1/orders-dlt',
        ],
      })
    })

    it('grants no write for a kafka:// topic with SASL/SCRAM', () => {
      expect(
        withAction(
          build({
            arn: clusterArn,
            topic: 'orders',
            saslScram512: secretArn,
            provisionedPollers: { min: 1 },
            destinations: { onFailure: 'kafka://orders-dlt' },
          }),
          'kafka-cluster:WriteData',
        ),
      ).toEqual([])
    })

    it('builds the kafka:// topic ARN from an intrinsic cluster ARN', () => {
      const arn = { 'Fn::ImportValue': 'orders-cluster-arn' }
      const [statement] = withAction(
        build({
          arn,
          topic: 'orders',
          provisionedPollers: { min: 1 },
          destinations: { onFailure: 'kafka://orders-dlt' },
        }),
        'kafka-cluster:WriteData',
      )
      expect(statement.Resource).toEqual([
        {
          'Fn::Join': [
            '',
            [getMskClusterChildArn(arn, 'topic', ''), '/orders-dlt'],
          ],
        },
      ])
    })

    it('lists a destination once when two events share it', () => {
      const onFailure = 'arn:aws:sqs:us-east-1:111111111111:orders-failed'
      const [statement] = withAction(
        build(
          { arn: clusterArn, topic: 'orders', destinations: { onFailure } },
          { arn: clusterArn, topic: 'refunds', destinations: { onFailure } },
        ),
        'sqs:SendMessage',
      )
      expect(statement.Resource).toEqual([onFailure])
    })
  })
})
