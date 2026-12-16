<!--
title: Amazon MSK Events
description: 'Trigger a Lambda function from an Amazon MSK topic with the msk event: authentication, batching, filters, provisioned mode, on-failure destinations and IAM.'
short_title: MSK
keywords:
  [
    'Serverless Framework',
    'AWS Lambda MSK trigger',
    'Amazon Managed Streaming for Apache Kafka',
    'MSK event source mapping',
    'Kafka',
  ]
-->

<!-- DOCS-SITE-LINK:START automatically generated  -->

### [Read this on the main serverless docs site](https://www.serverless.com/framework/docs/providers/aws/events/msk)

<!-- DOCS-SITE-LINK:END -->

# Amazon MSK Events

The `msk` event triggers a Lambda function with records from a topic on an Amazon MSK (Amazon Managed Streaming for Apache Kafka) cluster. The Framework creates a Lambda event source mapping: Lambda polls the topic, invokes the function with batches of records, and commits the offsets. The `msk` event connects to an existing cluster and topic; for a Kafka cluster outside Amazon MSK, use the [`kafka` event](./kafka.md).

Lambda's queue mode, which reads a topic with a Kafka share group so many pollers process one partition at once, is available for self-managed Kafka clusters through the `kafka` event: see [Kafka queue mode](./kafka.md#queue-mode).

The `msk` event requires the cluster's `arn` and the `topic`. This `serverless.yml` consumes the `orders` topic:

```yaml
# serverless.yml
service: my-service

provider:
  name: aws
  runtime: nodejs24.x

functions:
  compute:
    handler: handler.compute
    events:
      - msk:
          arn: arn:aws:kafka:us-east-1:123456789012:cluster/MyCluster/a1b2c3d4-5678-90ab-cdef-11111EXAMPLE-1
          topic: orders
```

The handler receives the records in `event.records`, an object keyed by `<topic>-<partition>` (for example `orders-0`) whose values are arrays of records, each with its message in `value` as a base64-encoded string. The `.mjs` extension makes the handler an ES module:

```javascript
// handler.mjs
export const compute = async (event) => {
  for (const records of Object.values(event.records)) {
    for (const record of records) {
      const message = Buffer.from(record.value, 'base64').toString('utf8')
      console.log(record.topic, record.partition, record.offset, message)
    }
  }
}
```

Without `saslScram512`, Lambda connects with IAM authentication when the cluster has it enabled, or without authentication (see [Authentication](#authentication)). The Framework adds the permissions each method needs to the execution role it generates (see [IAM permissions for MSK events](#iam-permissions-for-msk-events)). The function itself needs no `vpc` settings: the event source mapping connects through the cluster's subnets and security groups, which must allow that traffic; see [Configuring your Amazon MSK cluster and Amazon VPC network for Lambda](https://docs.aws.amazon.com/lambda/latest/dg/with-msk-cluster-network.html).

## msk event options

The `msk` event accepts these keys:

| Key                         | Type                                                                       | Default                      | Description                                                                         |
| --------------------------- | -------------------------------------------------------------------------- | ---------------------------- | ----------------------------------------------------------------------------------- |
| `arn`                       | cluster ARN, `Ref` or `Fn::ImportValue`                                    | Required                     | The MSK cluster                                                                     |
| `topic`                     | string                                                                     | Required                     | The topic to consume                                                                |
| `saslScram512`              | Secrets Manager secret ARN                                                 | Not set                      | Authenticate with SASL/SCRAM-SHA-512, the SCRAM mechanism Amazon MSK uses           |
| `consumerGroupId`           | string, up to 200 characters                                               | Not set                      | The Kafka consumer group to join                                                    |
| `startingPosition`          | `TRIM_HORIZON`, `LATEST` or `AT_TIMESTAMP`                                 | `TRIM_HORIZON`               | Where Lambda starts reading                                                         |
| `startingPositionTimestamp` | number, Unix time in seconds                                               | Required with `AT_TIMESTAMP` | The time to start reading from                                                      |
| `batchSize`                 | number, `1`–`10000`                                                        | `100`                        | The largest number of records in one invocation                                     |
| `maximumBatchingWindow`     | integer, `1`–`300` seconds                                                 | 500 ms (AWS)                 | How long Lambda gathers records before it invokes the function                      |
| `filterPatterns`            | list of 1–10 patterns                                                      | No filter                    | Patterns a record must match to reach the function                                  |
| `enabled`                   | boolean                                                                    | `true`                       | Whether Lambda polls the topic                                                      |
| `provisionedPollers`        | object, or `false`                                                         | Not set: on-demand mode      | Provisioned mode settings                                                           |
| `functionResponseType`      | `ReportBatchItemFailures`, or `false`                                      | Not set                      | Let the function report which records of a batch failed; needs `provisionedPollers` |
| `destinations.onFailure`    | SQS queue, SNS topic or S3 bucket ARN, `{arn, type}`, or `kafka://<topic>` | Not set                      | Where Lambda sends a record of each batch it stops retrying                         |

## Cluster ARN formats

The `msk` event's `arn` takes the cluster ARN as a string, a `Ref` to an `AWS::MSK::Cluster` resource in the same service, or an `Fn::ImportValue` of an ARN that another stack exports. Other intrinsic functions, such as `Fn::GetAtt`, aren't accepted:

```yaml
functions:
  compute:
    handler: handler.compute
    events:
      # A literal ARN
      - msk:
          arn: arn:aws:kafka:us-east-1:123456789012:cluster/MyCluster/a1b2c3d4-5678-90ab-cdef-11111EXAMPLE-1
          topic: orders
      # An ARN exported by another CloudFormation stack
      - msk:
          arn: !ImportValue MyExportedMSKClusterArn
          topic: payments
      # A cluster declared in this service's resources
      - msk:
          arn: !Ref MyMSKCluster
          topic: refunds
```

## Authentication

The `msk` event supports these Amazon MSK authentication methods:

- **SASL/SCRAM**: set `saslScram512` to the ARN of a Secrets Manager secret that you have associated with the cluster in Amazon MSK; the Framework doesn't create or associate the secret. Amazon MSK requires the secret's name to start with `AmazonMSK_` and the secret to be encrypted with a customer managed KMS key.
- **IAM**: omit `saslScram512`. When IAM authentication is enabled on the cluster, Lambda uses it. MSK Serverless clusters always use IAM authentication.
- **Unauthenticated**: omit `saslScram512` on a cluster without IAM authentication.

```yaml
functions:
  compute:
    handler: handler.compute
    events:
      - msk:
          arn: arn:aws:kafka:us-east-1:123456789012:cluster/MyCluster/a1b2c3d4-5678-90ab-cdef-11111EXAMPLE-1
          topic: orders
          saslScram512: arn:aws:secretsmanager:us-east-1:123456789012:secret:AmazonMSK_MySecret-AbCdEf
```

The Framework adds the permissions that SASL/SCRAM and IAM authentication need to the execution role it generates; see [IAM permissions for MSK events](#iam-permissions-for-msk-events). For the methods and how Lambda chooses between them, see [Configuring Amazon MSK cluster authentication methods in Lambda](https://docs.aws.amazon.com/lambda/latest/dg/msk-cluster-auth.html).

## Starting position and consumer group

The `msk` event's `startingPosition` sets where a new event source mapping starts reading:

- `TRIM_HORIZON` (the default): the oldest record in the topic.
- `LATEST`: just after the newest record. Lambda can miss records written while it creates or updates the mapping.
- `AT_TIMESTAMP`: the position at the time in `startingPositionTimestamp`, in Unix time seconds.

```yaml
functions:
  compute:
    handler: handler.compute
    events:
      - msk:
          arn: arn:aws:kafka:us-east-1:123456789012:cluster/MyCluster/a1b2c3d4-5678-90ab-cdef-11111EXAMPLE-1
          topic: orders
          consumerGroupId: orders-processor
          startingPosition: AT_TIMESTAMP
          startingPositionTimestamp: 1767225600
```

The `msk` event's `consumerGroupId` sets the Kafka consumer group that Lambda joins:

- It must be unique among your Kafka event sources, and it can't be changed after the event source mapping is created.
- If the group already exists in the cluster, Lambda starts from the group's committed offsets and ignores `startingPosition`.
- Other active consumers in the group receive part of the topic's records, and Lambda receives the rest.

See [Customizable consumer group ID](https://docs.aws.amazon.com/lambda/latest/dg/kafka-consumer-group-id.html) and [Starting positions](https://docs.aws.amazon.com/lambda/latest/dg/kafka-starting-positions.html).

## Batch size and batching window

The `msk` event's `batchSize` sets the largest number of records in one invocation, and `maximumBatchingWindow` sets how many seconds Lambda gathers records before it invokes the function:

```yaml
functions:
  compute:
    handler: handler.compute
    events:
      - msk:
          arn: arn:aws:kafka:us-east-1:123456789012:cluster/MyCluster/a1b2c3d4-5678-90ab-cdef-11111EXAMPLE-1
          topic: orders
          batchSize: 1000
          maximumBatchingWindow: 30
```

- `batchSize`: `1` to `10000`; AWS uses `100` when it isn't set.
- `maximumBatchingWindow`: `1` to `300` seconds. When it isn't set, AWS uses a 500 ms window. The Framework doesn't pass `0`, so `0` also leaves the 500 ms default in place on a new event source mapping. AWS can't return an existing mapping to 500 ms once its window has been 1 second or more: removing `maximumBatchingWindow` or setting `0` doesn't restore it. To restore the 500 ms default, remove the event and deploy, then add the event back without `maximumBatchingWindow` and deploy again, which creates a new mapping. Without `consumerGroupId`, each mapping gets a consumer group of its own, so the new mapping doesn't continue from the old mapping's offsets: with `LATEST` it skips the records produced between the two deployments, and with `TRIM_HORIZON` it processes again every record still in the topic. When the event sets `consumerGroupId` and that group still exists in the cluster, the new mapping continues from the group's committed offsets; see [Starting position and consumer group](#starting-position-and-consumer-group).

Lambda invokes the function when the batch is full, when the window ends, or when the batch reaches the 6 MB payload limit, whichever comes first. See [Batching behavior](https://docs.aws.amazon.com/lambda/latest/dg/invocation-eventsourcemapping.html#invocation-eventsourcemapping-batching).

## Filter patterns

The `msk` event's `filterPatterns` passes only the records that match at least one pattern. MSK event source mappings filter on the `value` key, which holds the message; a pattern on message fields matches only messages that are valid JSON. This example passes only messages whose field `status` is `paid`:

```yaml
functions:
  compute:
    handler: handler.compute
    events:
      - msk:
          arn: arn:aws:kafka:us-east-1:123456789012:cluster/MyCluster/a1b2c3d4-5678-90ab-cdef-11111EXAMPLE-1
          topic: orders
          filterPatterns:
            - value:
                status: ['paid']
```

This pattern passes records whose JSON value has `"status": "paid"`; list several values to match any of them (`status: ['paid', 'refunded']`), and match numbers without quotes (`quantity: [1, 2]`). A pattern on fields doesn't apply to a value that isn't JSON; to filter plain-string messages, match the whole value, as in `value: [{ prefix: 'ERROR' }]`.

- Lambda drops records that match no pattern and commits their offsets, so the function never receives them.
- AWS allows 5 patterns per event source mapping by default, and up to 10 with a quota increase; the Framework accepts up to 10.

For the pattern syntax, see [Event filtering with Kafka event sources](https://docs.aws.amazon.com/lambda/latest/dg/kafka-filtering.html).

## Provisioned mode

Provisioned mode gives the event source mapping a dedicated pool of event pollers between a minimum and a maximum, for consistent low-latency processing. To use it, set the `msk` event's `provisionedPollers`:

```yaml
functions:
  compute:
    handler: handler.compute
    events:
      - msk:
          arn: arn:aws:kafka:us-east-1:123456789012:cluster/MyCluster/a1b2c3d4-5678-90ab-cdef-11111EXAMPLE-1
          topic: orders
          provisionedPollers:
            min: 1
            max: 100
            group: shared-capacity
```

- `min`: integer, `1` to `200`; AWS uses `1` when it isn't set.
- `max`: integer, `1` to `2000`, at least `min`; AWS uses `200` when it isn't set. Lambda caps it at the topic's partition count.
- `group`: up to 128 letters, digits, hyphens and underscores. Up to 100 event source mappings in the same VPC that share a group name share event poller capacity, which lowers cost; the `max` values in a group add up to at most 2,000. Removing `group` takes the mapping out of its group on the next deploy and keeps its `min` and `max`.

Provisioned mode adds a charge per event poller, and `min` pollers run all the time; see [AWS Lambda pricing](https://aws.amazon.com/lambda/pricing/).

**Important:** Removing `provisionedPollers` from `serverless.yml`, or running `serverless rollback` to a deployment without it, leaves provisioned mode on for the deployed mapping, and its pollers keep running. To turn provisioned mode off, deploy once with `provisionedPollers: false`. Use `false` only for a mapping that already exists; for a new mapping, omit the key. When the mapping has partial batch responses on, set `functionResponseType: false` in the same deploy (see [Partial batch failures](#partial-batch-failures)).

See [Provisioned mode for Kafka event source mappings](https://docs.aws.amazon.com/lambda/latest/dg/kafka-scaling-modes.html#kafka-provisioned-mode).

## Partial batch failures

By default, when the function returns an error, Lambda treats the whole batch as failed and processes every record in it again; whether Lambda ever stops retrying the batch depends on `destinations.onFailure` (see [On-failure destination](#on-failure-destination)). To let the function report which records failed, so that Lambda delivers only part of the batch again, set the `msk` event's `functionResponseType` to `ReportBatchItemFailures`:

```yaml
functions:
  compute:
    handler: handler.compute
    events:
      - msk:
          arn: arn:aws:kafka:us-east-1:123456789012:cluster/MyCluster/a1b2c3d4-5678-90ab-cdef-11111EXAMPLE-1
          topic: orders
          functionResponseType: ReportBatchItemFailures
          provisionedPollers:
            min: 1
```

Lambda accepts partial batch responses only in provisioned mode, so the example sets `provisionedPollers`; a `provisionedPollers` with only `max` works too, because AWS then uses a `min` of `1`. The Framework stops before deploying when the `msk` event sets `functionResponseType: ReportBatchItemFailures` and `provisionedPollers` is missing or `false`. Provisioned mode adds a charge per event poller (see [Provisioned mode](#provisioned-mode)).

The handler then returns the topic-partition and offset of each failed record in `batchItemFailures`. The `partition` value has the form `<topic>-<partition number>`, and `offset` is an integer:

```javascript
// handler.mjs
export const compute = async (event) => {
  const batchItemFailures = []
  for (const records of Object.values(event.records)) {
    for (const record of records) {
      try {
        await processRecord(
          JSON.parse(Buffer.from(record.value, 'base64').toString()),
        )
      } catch (error) {
        batchItemFailures.push({
          itemIdentifier: {
            partition: `${record.topic}-${record.partition}`,
            offset: record.offset,
          },
        })
      }
    }
  }
  return { batchItemFailures }
}

const processRecord = async (order) => {
  console.log(order)
}
```

With partial batch responses on, Lambda reads the partition again from the failed record's offset. The function receives that record and the records after it in the same partition again, including records it already processed, so make the handler idempotent. Records before the failed record are not delivered again.

Returning `null` or an empty `batchItemFailures` list tells Lambda the whole batch succeeded, and a `partition` or `offset` that isn't in the invoked event counts as a failure of the whole batch. See [Configuring error handling controls for Kafka event sources](https://docs.aws.amazon.com/lambda/latest/dg/kafka-retry-configurations.html).

**Important:** Removing `functionResponseType` from `serverless.yml` leaves partial batch responses on for the deployed mapping. To turn them off, deploy with `functionResponseType: false`. To turn provisioned mode off as well, set `functionResponseType: false` and `provisionedPollers: false` in the same deploy: with `provisionedPollers: false` alone, Lambda refuses the update and CloudFormation rolls the stack back.

## On-failure destination

The `msk` event's `destinations.onFailure` names where Lambda sends a record of each batch it stops retrying: an SQS queue, an SNS topic, an S3 bucket, or a topic in the same cluster. The destination decides what happens to a batch whose invocations keep failing:

- Without `destinations.onFailure`, Lambda keeps retrying the batch, and the partition doesn't advance past it until an invocation succeeds.
- With `destinations.onFailure`, Lambda retries the batch 10 times, 11 invocations in all, in on-demand mode and in provisioned mode alike. Lambda then sends a record of the batch to the destination and continues with the next records of the partition.

The Framework doesn't create the destination. For a queue, an SNS topic or a bucket, set `onFailure` to its ARN. An SQS queue, SNS topic or S3 bucket destination works with and without `provisionedPollers`:

```yaml
functions:
  compute:
    handler: handler.compute
    events:
      - msk:
          arn: arn:aws:kafka:us-east-1:123456789012:cluster/MyCluster/a1b2c3d4-5678-90ab-cdef-11111EXAMPLE-1
          topic: orders
          destinations:
            onFailure: arn:aws:sqs:us-east-1:123456789012:orders-failed
```

When the ARN is a CloudFormation reference, `onFailure` takes an object with the reference in `arn` and the destination's `type`: `sqs`, `sns` or `s3`:

```yaml
destinations:
  onFailure:
    arn:
      Fn::GetAtt: [OrdersFailedQueue, Arn]
    type: sqs
```

A queue or topic in SQS or SNS receives the topic, partition and offsets of the batch, not the record values; an S3 bucket or a Kafka topic also receives the records. The message an SQS queue receives is a JSON document: its `requestContext` holds the `condition`, `RetryAttemptsExhausted`, and `approximateInvokeCount`, and its `KafkaBatchInfo` holds the batch's topic, partition and offsets.

The Framework adds the permission to send to the destination to the execution role it generates (see [IAM permissions for MSK events](#iam-permissions-for-msk-events)). For an S3 bucket encrypted with a customer managed KMS key, and to keep the records in a bucket your account owns, see [Send failed records to an S3 bucket](./kafka.md#send-failed-records-to-an-s3-bucket) on the `kafka` event page: the same rules apply to the `msk` event.

Lambda's retry settings for Kafka event source mappings (maximum retry attempts, splitting a failing batch) aren't options of the `msk` event. To have Lambda deliver only part of a failing batch again, see [Partial batch failures](#partial-batch-failures). See [Retaining records of Kafka invocations](https://docs.aws.amazon.com/lambda/latest/dg/kafka-on-failure.html).

### Network access to the destination

Lambda sends the record from the cluster's VPC, so the VPC must have a route to the destination's service. For an SQS queue, SNS topic or S3 bucket, add a VPC endpoint for that service, or a NAT gateway, in the cluster's VPC. Without one, the delivery waits and the partition doesn't advance, and neither the deploy nor the function's logs show an error. A `kafka://` destination is in the cluster itself and needs no extra route. See [Configuring your Amazon MSK cluster and Amazon VPC network for Lambda](https://docs.aws.amazon.com/lambda/latest/dg/with-msk-cluster-network.html).

### Send failed records to a Kafka topic

To send failed records to a topic in the same cluster, set the `msk` event's `destinations.onFailure` to `kafka://` followed by the topic name. The event must use [provisioned mode](#provisioned-mode):

```yaml
functions:
  compute:
    handler: handler.compute
    events:
      - msk:
          arn: arn:aws:kafka:us-east-1:123456789012:cluster/MyCluster/a1b2c3d4-5678-90ab-cdef-11111EXAMPLE-1
          topic: orders
          provisionedPollers:
            min: 1
          destinations:
            onFailure: kafka://orders-failed
```

The Framework checks these rules before the deploy:

- The event sets `provisionedPollers` with `min` or `max`.
- The destination topic differs from the event's `topic`.
- The topic name is 4 to 249 characters of letters, digits, `.`, `_` and `-`, and doesn't start with `.`.
- The destination is the plain string `kafka://<topic>`; the object form with `arn` and `type` takes ARNs only.

How Lambda is allowed to write to the topic depends on the event's authentication:

- IAM authentication (no `saslScram512`): the Framework adds `kafka-cluster:WriteData` and `kafka-cluster:DescribeTopic` on the destination topic to the execution role it generates.
- SASL/SCRAM (`saslScram512`): Lambda writes to the topic as the SCRAM user in the secret, so the Framework adds no IAM statement for it; the cluster's ACLs must allow that user to write to the topic.

Provisioned mode adds a charge per event poller (see [Provisioned mode](#provisioned-mode)). To go back to on-demand mode, remove the `kafka://` destination, or replace it with a queue, SNS topic or bucket, in the same deploy that sets `provisionedPollers: false`.

## Disable the event source mapping

To stop Lambda from polling the topic without removing the mapping, set the `msk` event's `enabled: false`:

```yaml
functions:
  compute:
    handler: handler.compute
    events:
      - msk:
          arn: arn:aws:kafka:us-east-1:123456789012:cluster/MyCluster/a1b2c3d4-5678-90ab-cdef-11111EXAMPLE-1
          topic: orders
          enabled: false
```

## IAM permissions for MSK events

For `msk` events, the Framework adds the permissions below to the execution role it generates (the service's shared role, or each function's role with `provider.iam.role.mode: perFunction`). When the function uses a role of your own, set in `provider.iam.role` as an ARN, in `provider.role` or in the function's `role`, add them to that role, as [Add other permissions to a function](../guide/iam.md#add-other-permissions-to-a-function) describes.

For every `msk` event:

- `kafka:DescribeCluster`, `kafka:DescribeClusterV2` and `kafka:GetBootstrapBrokers` on the cluster ARN. `kafka:DescribeClusterV2` is the action MSK Serverless clusters need.
- `ec2:CreateNetworkInterface`, `ec2:DescribeNetworkInterfaces`, `ec2:DescribeVpcs`, `ec2:DeleteNetworkInterface`, `ec2:DescribeSubnets` and `ec2:DescribeSecurityGroups`.

With `saslScram512` (SASL/SCRAM):

- `kafka:ListScramSecrets` on the cluster ARN.
- `secretsmanager:GetSecretValue` on the secret.
- `kms:Decrypt` on `*`, with the conditions `kms:ViaService` equal to `secretsmanager.<region>.amazonaws.com` and `kms:EncryptionContext:SecretARN` equal to the secret's ARN. The statement lets Secrets Manager decrypt that one secret with the customer managed key that encrypts it, whichever key that is; it allows no other use of a key.

Without `saslScram512` (IAM authentication, which MSK Serverless clusters always use):

- `kafka-cluster:Connect` on the cluster ARN.
- `kafka-cluster:DescribeTopic` and `kafka-cluster:ReadData` on the topic ARN, `arn:<partition>:kafka:<region>:<account>:topic/<cluster-name>/<cluster-uuid>/<topic>`.
- `kafka-cluster:DescribeGroup` and `kafka-cluster:AlterGroup` on the consumer group ARN: `arn:<partition>:kafka:<region>:<account>:group/<cluster-name>/<cluster-uuid>/<consumerGroupId>` when the event sets `consumerGroupId`, otherwise `group/<cluster-name>/<cluster-uuid>/*`, because Lambda then names the group after the event source mapping's ID.

With `destinations.onFailure`:

- An SQS queue: `sqs:ListQueues` and `sqs:SendMessage` on the queue.
- An SNS topic: `sns:Publish` on the topic.
- An S3 bucket: `s3:PutObject` and `s3:ListBucket` on the bucket and on `<bucket ARN>/*`.
- A `kafka://` topic with IAM authentication: `kafka-cluster:WriteData` and `kafka-cluster:DescribeTopic` on that topic's ARN. With `saslScram512`, a `kafka://` destination adds no statement (see [Send failed records to a Kafka topic](#send-failed-records-to-a-kafka-topic)).

When the event's `arn` is a `Ref` or an `Fn::ImportValue`, the Framework derives the topic and consumer group ARNs from the cluster ARN at deploy time.

### KMS key policy for a SASL/SCRAM secret

Amazon MSK requires a SASL/SCRAM secret to be encrypted with a customer managed KMS key, and `serverless.yml` doesn't name that key. The `kms:Decrypt` statement the Framework adds takes effect when the key's policy lets IAM policies in the account grant access to the key. The default key policy does, with its statement for the account root; see [Default key policy](https://docs.aws.amazon.com/kms/latest/developerguide/key-policy-default.html#key-policy-default-allow-root-enable-iam).

When the key policy has no such statement, or the key belongs to another AWS account, allow the function's execution role to use `kms:Decrypt` in the key policy. Otherwise the deploy stops when Lambda creates the event source mapping, with an access-denied error from AWS KMS (see [Troubleshooting MSK events](#troubleshooting-msk-events)).

See [Lambda execution role permissions for Amazon MSK](https://docs.aws.amazon.com/lambda/latest/dg/with-msk-permissions.html) and [IAM permissions for functions](../guide/iam.md).

## Troubleshooting MSK events

### `You must specify startingPositionTimestamp for function: ... when startingPosition is AT_TIMESTAMP.`

This happens when `startingPosition` is `AT_TIMESTAMP` without `startingPositionTimestamp`. Add the start time in Unix time seconds.

### `The "msk" event of function "..." has "provisionedPollers.min" (...) greater than "max" (...).`

This happens when `provisionedPollers.min` is larger than `provisionedPollers.max`. Lower `min` or raise `max`.

### `The "msk" event of function "..." sets functionResponseType "ReportBatchItemFailures" without provisionedPollers. ...`

This happens when the `msk` event sets `functionResponseType: ReportBatchItemFailures` and `provisionedPollers` is missing or `false`. Lambda accepts partial batch responses only in provisioned mode. Add `provisionedPollers` (for example `min: 1`), or, to turn partial batch responses off on a mapping that has them, set `functionResponseType: false`.

### `The "msk" event of function "..." sends failed batches to "...", which is not an SQS queue, SNS topic, S3 bucket or Kafka topic. ...`

This happens when `destinations.onFailure` is an ARN of another service, such as a Lambda function (error code `FUNCTION_MSK_DESTINATION_TYPE_UNSUPPORTED`). Set it to an SQS queue, SNS topic or S3 bucket ARN, to an object with `arn` and `type` (`sqs`, `sns` or `s3`) for a CloudFormation reference, or to `kafka://<topic>`.

### `The "msk" event of function "..." sends failed batches to "kafka://..." without provisioned pollers. Lambda writes to a Kafka topic only in provisioned mode: add provisionedPollers with min or max.`

This happens when `destinations.onFailure` is a `kafka://` topic and the event has no `provisionedPollers` with `min` or `max` (error code `EVENT_ON_FAILURE_KAFKA_DESTINATION_NEEDS_PROVISIONED_POLLERS`). Add `provisionedPollers` with `min` or `max`, or use an SQS queue, SNS topic or S3 bucket ARN, which work in on-demand mode too.

### `The "msk" event of function "..." sends failed batches to "kafka://...", the topic it reads. Set a different topic in the same cluster.`

This happens when the `kafka://` destination names the event's own `topic` (error code `EVENT_ON_FAILURE_KAFKA_DESTINATION_IS_SOURCE`). Set a different topic in the same cluster.

### `The "msk" event of function "..." sets destinations.onFailure to "kafka://...". A Kafka topic destination is "kafka://" followed by a topic name of 4 to 249 letters, digits, ".", "_" or "-" that doesn't start with ".".`

This happens when the topic name after `kafka://` is shorter than 4 characters, longer than 249, starts with `.` or contains another character (error code `EVENT_ON_FAILURE_DESTINATION_INVALID`). Correct the topic name.

### The deploy stops with an AWS KMS access-denied error when Lambda creates the event source mapping

This happens with `saslScram512` when the KMS key that encrypts the secret doesn't let the function's execution role decrypt it: the key policy doesn't delegate access to IAM policies, or the key belongs to another AWS account. Allow the role to use `kms:Decrypt` in the key policy (see [KMS key policy for a SASL/SCRAM secret](#kms-key-policy-for-a-saslscram-secret)).

### Failed batches don't reach the destination and the function stops receiving new records

This happens when the cluster's VPC has no route to the destination's service: Lambda waits to deliver the record of the failed batch, and the partition doesn't advance. No error appears. Add a VPC endpoint for SQS, SNS or S3, or a NAT gateway, in the cluster's VPC (see [Network access to the destination](#network-access-to-the-destination)).

### `An event source mapping with event source (...), function (...), topics (...) already exists. ...`

This happens when a deploy changes a setting that Lambda fixes when it creates the mapping: `startingPosition`, `startingPositionTimestamp` or `arn` (the cluster). CloudFormation creates the new mapping before it deletes the old one, and Lambda keeps one mapping per function, cluster and topic, so the deploy stops and the stack rolls back with the existing mapping in place. Remove the event and deploy, then add it back with the new setting and deploy again. If the deploy changed none of those settings, a mapping created outside this service already reads the topic for this function: delete it or remove this event.

## Related

- [Self-managed Apache Kafka events](./kafka.md)
- [MSK settings in the serverless.yml reference](../guide/serverless.yml.md#msk)
- [Using Lambda with Amazon MSK](https://docs.aws.amazon.com/lambda/latest/dg/with-msk.html)
