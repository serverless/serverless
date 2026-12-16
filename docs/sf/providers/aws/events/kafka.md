<!--
title: Self-Managed Apache Kafka Events
description: 'Trigger a Lambda function from a self-managed Apache Kafka topic with the kafka event: authentication, VPC access, queue mode, batching and filters.'
short_title: Kafka
keywords:
  [
    'Serverless Framework',
    'AWS Lambda Kafka trigger',
    'self-managed Apache Kafka',
    'Kafka event source mapping',
    'Kafka queue mode',
    'Kafka share groups',
    'SASL/SCRAM',
    'mTLS',
  ]
-->

<!-- DOCS-SITE-LINK:START automatically generated  -->

### [Read this on the main serverless docs site](https://www.serverless.com/framework/docs/providers/aws/events/kafka)

<!-- DOCS-SITE-LINK:END -->

# Self-Managed Apache Kafka Events

The `kafka` event triggers a Lambda function with records from a topic on a self-managed Apache Kafka cluster: a cluster you run yourself or with a provider other than Amazon MSK. The Framework creates a Lambda event source mapping: Lambda polls the topic, invokes the function with batches of records, and commits the offsets. The `kafka` event connects to an existing cluster and topic; for an Amazon MSK cluster, use the [`msk` event](./msk.md).

The `kafka` event requires `accessConfigurations`, `bootstrapServers` and `topic`. This `serverless.yml` consumes the `orders` topic, authenticating with SASL/SCRAM credentials stored in AWS Secrets Manager:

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
      - kafka:
          accessConfigurations:
            saslScram512Auth: arn:aws:secretsmanager:us-east-1:123456789012:secret:MyBrokerSecret
          bootstrapServers:
            - broker1.example.com:9092
            - broker2.example.com:9092
          topic: orders
```

The handler receives the records grouped by topic and partition in `event.records`, each with its message in `value` as a base64-encoded string:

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

Lambda must reach the brokers: either they have public endpoints, or you give the event source mapping access to the cluster's VPC (see [VPC access](#vpc-access)).

## kafka event options

The `kafka` event accepts these keys:

| Key                         | Type                                                                       | Default                      | Description                                                                         |
| --------------------------- | -------------------------------------------------------------------------- | ---------------------------- | ----------------------------------------------------------------------------------- |
| `accessConfigurations`      | object                                                                     | Required                     | Authentication and VPC settings; at least one key                                   |
| `bootstrapServers`          | list of `host:port` strings                                                | Required                     | The cluster's bootstrap brokers                                                     |
| `topic`                     | string                                                                     | Required                     | The topic to consume                                                                |
| `consumptionMode`           | `stream` or `queue`                                                        | `stream`                     | How Lambda reads the topic; see [Queue mode](#queue-mode)                           |
| `consumerGroupId`           | string, up to 200 characters                                               | Not set                      | The Kafka consumer group to join (share group in queue mode)                        |
| `startingPosition`          | `TRIM_HORIZON`, `LATEST` or `AT_TIMESTAMP`                                 | `TRIM_HORIZON`               | Where Lambda starts reading                                                         |
| `startingPositionTimestamp` | number, Unix time in seconds                                               | Required with `AT_TIMESTAMP` | The time to start reading from                                                      |
| `batchSize`                 | number, `1`–`10000`                                                        | `100`                        | The largest number of records in one invocation                                     |
| `maximumBatchingWindow`     | number, `0`–`300` seconds                                                  | 500 ms                       | How long Lambda gathers records before it invokes the function                      |
| `filterPatterns`            | list of 1–10 patterns (5 in queue mode)                                    | No filter                    | Patterns a record must match to reach the function                                  |
| `enabled`                   | boolean                                                                    | `true`                       | Whether Lambda polls the topic                                                      |
| `provisionedPollers`        | object, or `false`                                                         | Not set: on-demand mode      | Provisioned mode settings                                                           |
| `functionResponseType`      | `ReportBatchItemFailures`, or `false`                                      | Not set                      | Let the function report which records of a batch failed; needs `provisionedPollers` |
| `destinations.onFailure`    | SQS queue, SNS topic or S3 bucket ARN, `{arn, type}`, or `kafka://<topic>` | Not set                      | Where Lambda sends a record of each batch it stops retrying                         |

## Authentication

The `kafka` event's `accessConfigurations` holds the authentication method and, optionally, VPC access. Each authentication key takes the ARN of a Secrets Manager secret (one value or a list):

| Key                        | Authentication                  | Secret contents                                                                                      |
| -------------------------- | ------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `saslScram512Auth`         | SASL/SCRAM with SHA-512         | The username and password                                                                            |
| `saslScram256Auth`         | SASL/SCRAM with SHA-256         | The username and password                                                                            |
| `saslPlainAuth`            | SASL/PLAIN, over TLS            | The username and password                                                                            |
| `clientCertificateTlsAuth` | Mutual TLS                      | `certificate` (PEM chain) and `privateKey` (PKCS #8), plus `privateKeyPassword` for an encrypted key |
| `serverRootCaCertificate`  | Server certificate verification | `certificate`: the root CA certificate that signed the brokers' certificates                         |

The secret ARNs must have the form `arn:aws:secretsmanager:<region>:<account>:secret:<name>`. For the secret formats, see [Configuring cluster authentication methods](https://docs.aws.amazon.com/lambda/latest/dg/kafka-cluster-auth.html).

### SASL/SCRAM and SASL/PLAIN

To authenticate with a username and password, store them in a Secrets Manager secret and set the key that matches the cluster's mechanism. The example at the top of this page uses `saslScram512Auth`. Lambda supports SASL/SCRAM over TLS only, and SASL/PLAIN needs a TLS connection to protect the clear-text credentials.

### Mutual TLS

To authenticate with a client certificate, set `clientCertificateTlsAuth`. When the brokers' certificates are signed by a private CA, also set `serverRootCaCertificate`:

```yaml
functions:
  compute:
    handler: handler.compute
    events:
      - kafka:
          accessConfigurations:
            clientCertificateTlsAuth: arn:aws:secretsmanager:us-east-1:123456789012:secret:ClientCertificate
            serverRootCaCertificate: arn:aws:secretsmanager:us-east-1:123456789012:secret:ServerRootCa
          bootstrapServers:
            - broker1.example.com:9093
          topic: orders
```

### VPC access

When the brokers are in a VPC, set the `kafka` event's `vpcSubnet` and `vpcSecurityGroup` in `accessConfigurations`, together. Each takes an ID or a list of IDs, without the `subnet:` or `security_group:` prefix that the AWS API uses:

```yaml
functions:
  compute:
    handler: handler.compute
    events:
      - kafka:
          accessConfigurations:
            saslScram512Auth: arn:aws:secretsmanager:us-east-1:123456789012:secret:MyBrokerSecret
            vpcSubnet:
              - subnet-0011001100
              - subnet-0022002200
            vpcSecurityGroup: sg-0123456789
          bootstrapServers:
            - broker1.internal.example.com:9092
          topic: orders
```

Lambda creates network interfaces in these subnets to reach the brokers, so the security group must allow traffic to the brokers' ports. In the default on-demand mode, the event source mapping also needs AWS PrivateLink VPC endpoints for Lambda, AWS STS and, with secrets, Secrets Manager, or a NAT gateway; provisioned mode doesn't. See [Configuring self-managed Apache Kafka cluster network access](https://docs.aws.amazon.com/lambda/latest/dg/with-kafka-cluster-network.html).

## Queue mode

The `kafka` event's `consumptionMode: queue` reads the topic through a Kafka share group instead of a consumer group. In stream mode, the default, Lambda reads each partition with one poller and in order, so a topic with 10 partitions processes at most 10 batches at a time. In queue mode, several pollers read the same partition at once, each poller runs up to 10 invocations at a time, and records arrive in no particular order. Use queue mode for records that don't depend on each other, such as image renditions, notifications or enrichment jobs.

Queue mode needs Apache Kafka 4.2 or later with share groups enabled (the `share.version` feature), on a cluster you run or a provider that offers it. Amazon MSK events don't offer queue mode.

This `serverless.yml` processes the `thumbnails` topic in queue mode and sends a record of the batches Lambda gives up on to an SQS queue:

```yaml
# serverless.yml
service: my-service

provider:
  name: aws
  runtime: nodejs26.x

functions:
  render:
    handler: handler.render
    events:
      - kafka:
          accessConfigurations:
            saslScram512Auth: arn:aws:secretsmanager:us-east-1:123456789012:secret:MyBrokerSecret
          bootstrapServers:
            - broker1.example.com:9092
          topic: thumbnails
          consumptionMode: queue
          consumerGroupId: thumbnails-render
          batchSize: 10
          destinations:
            onFailure: arn:aws:sqs:us-east-1:123456789012:thumbnails-failed
```

- `consumptionMode`: `stream` or `queue`, in any case. When it isn't set, Lambda uses stream mode.
- Queue mode doesn't take `startingPosition`, `startingPositionTimestamp` or `maximumBatchingWindow`: the share group reads from its own position, and Lambda acknowledges each batch before it fetches the next. The Framework stops before deploying when the event sets one of them.
- In queue mode, `consumerGroupId` names the share group. It's optional, and it's the only way to configure the group before the first deploy (see [Where a new share group starts reading](#where-a-new-share-group-starts-reading)).
- The function receives the same event shape as in stream mode. Lambda processes each record at least once and in any order, so make the handler idempotent.
- Queue mode works with `batchSize`, `filterPatterns` (up to 5 patterns, instead of 10 in stream mode), `enabled` and `provisionedPollers`. A `provisionedPollers.group` holds mappings of one mode only.

See [Polling Kafka topics in Queue mode](https://docs.aws.amazon.com/lambda/latest/dg/polling-kafka-queue.html) for the scaling limits of each mode.

### Where a new share group starts reading

A new share group starts at the newest record, because the cluster's `share.auto.offset.reset` defaults to `latest`. Records already in the topic, and records written while Lambda creates the mapping, are not processed. To process the topic from its oldest record, set the `kafka` event's `consumerGroupId`, and before the first deploy set that group's `share.auto.offset.reset` to `earliest` with Kafka's `kafka-configs.sh`:

```bash
kafka-configs.sh --bootstrap-server BROKER --command-config CLIENT_PROPERTIES --alter --entity-type groups --entity-name thumbnails-render --add-config share.auto.offset.reset=earliest
```

- `BROKER`: one of the cluster's bootstrap servers, as `host:port`.
- `CLIENT_PROPERTIES`: a client properties file with the credentials of a user allowed to change group settings.

Without `consumerGroupId`, Lambda names the share group after the mapping's ID, which exists only after the deploy.

### Failed records in queue mode

What happens to a batch whose invocation fails depends on the scaling mode and on `destinations.onFailure`:

- On-demand mode, no destination: the cluster delivers the failing records again, up to its `group.share.delivery.count.limit` (5 by default), and then archives them. Nothing records which records were archived.
- On-demand mode with `destinations.onFailure`: Lambda retries the whole batch, then sends a record of it to the destination: the topic, partition and offsets, and for an S3 bucket also the records. The batch's other records are processed again on each retry.
- Provisioned mode: `destinations.onFailure` also takes a topic in the same cluster (see [Send failed records to a Kafka topic](#send-failed-records-to-a-kafka-topic)). Lambda also offers Kafka retry settings (maximum retry attempts, splitting a failing batch), which the `kafka` event has no keys for; see [Kafka retry configurations](https://docs.aws.amazon.com/lambda/latest/dg/kafka-retry-configurations.html). To have Lambda deliver only the failed records of a batch again, see [Partial batch failures](#partial-batch-failures).

### Switch an existing event between stream and queue mode

Lambda fixes a mapping's consumption mode when it creates the mapping, and keeps one mapping per function, brokers and topic. A single deploy that changes `consumptionMode` (or removes it from a queue-mode event) therefore stops, and CloudFormation rolls the stack back with the existing mapping still in place (see [Troubleshooting Kafka events](#troubleshooting-kafka-events)). To switch modes:

1. Remove the `kafka` event from the function and deploy.
2. Add the event back with the new `consumptionMode` and deploy again.

Records written between the two deploys are read according to where the new mapping starts. A consumer group ID used in stream mode can't name a share group: give the queue-mode event a new `consumerGroupId`, or delete the old consumer group on the cluster before the second deploy.

## Starting position and consumer group

The `kafka` event's `startingPosition` sets where a new event source mapping starts reading:

- `TRIM_HORIZON` (the default): the oldest record in the topic.
- `LATEST`: just after the newest record. Lambda can miss records written while it creates or updates the mapping.
- `AT_TIMESTAMP`: the position at the time in `startingPositionTimestamp`, in Unix time seconds.

```yaml
functions:
  compute:
    handler: handler.compute
    events:
      - kafka:
          accessConfigurations:
            saslScram512Auth: arn:aws:secretsmanager:us-east-1:123456789012:secret:MyBrokerSecret
          bootstrapServers:
            - broker1.example.com:9092
          topic: orders
          consumerGroupId: orders-processor
          startingPosition: AT_TIMESTAMP
          startingPositionTimestamp: 1767225600
```

The `kafka` event's `consumerGroupId` sets the Kafka consumer group that Lambda joins:

- It must be unique among your Kafka event sources, and it can't be changed after the event source mapping is created.
- If the group already exists in the cluster, Lambda starts from the group's committed offsets and ignores `startingPosition`.
- Other active consumers in the group receive part of the topic's records, and Lambda receives the rest.

See [Customizable consumer group ID](https://docs.aws.amazon.com/lambda/latest/dg/kafka-consumer-group-id.html) and [Starting positions](https://docs.aws.amazon.com/lambda/latest/dg/kafka-starting-positions.html).

## Batch size and batching window

The `kafka` event's `batchSize` sets the largest number of records in one invocation, and `maximumBatchingWindow` sets how many seconds Lambda gathers records before it invokes the function:

```yaml
functions:
  compute:
    handler: handler.compute
    events:
      - kafka:
          accessConfigurations:
            saslScram512Auth: arn:aws:secretsmanager:us-east-1:123456789012:secret:MyBrokerSecret
          bootstrapServers:
            - broker1.example.com:9092
          topic: orders
          batchSize: 1000
          maximumBatchingWindow: 30
```

- `batchSize`: `1` to `10000`; AWS uses `100` when it isn't set.
- `maximumBatchingWindow`: `1` to `300` seconds. When it isn't set, AWS uses a 500 ms window. The Framework doesn't pass `0`, so `0` also leaves the 500 ms default in place on a new event source mapping. AWS can't return an existing mapping to 500 ms once its window has been 1 second or more: removing `maximumBatchingWindow` or setting `0` doesn't restore it. To restore the 500 ms default, remove the event and deploy, then add the event back without `maximumBatchingWindow` and deploy again, which creates a new mapping. The new mapping starts reading as described in [Starting position and consumer group](#starting-position-and-consumer-group).

Lambda invokes the function when the batch is full, when the window ends, or when the batch reaches the 6 MB payload limit, whichever comes first. See [Batching behavior](https://docs.aws.amazon.com/lambda/latest/dg/invocation-eventsourcemapping.html#invocation-eventsourcemapping-batching).

## Filter patterns

The `kafka` event's `filterPatterns` passes only the records that match at least one pattern. Kafka event source mappings filter on the `value` key, which holds the message; a pattern on message fields matches only messages that are valid JSON. This example passes only messages whose `eventName` is `INSERT`:

```yaml
functions:
  compute:
    handler: handler.compute
    events:
      - kafka:
          accessConfigurations:
            saslScram512Auth: arn:aws:secretsmanager:us-east-1:123456789012:secret:MyBrokerSecret
          bootstrapServers:
            - broker1.example.com:9092
          topic: orders
          filterPatterns:
            - value:
                eventName:
                  - INSERT
```

- Lambda drops records that match no pattern and commits their offsets, so the function never receives them.
- AWS allows 5 patterns per event source mapping by default, and up to 10 with a quota increase; the Framework accepts up to 10.

For the pattern syntax, see [Event filtering with Kafka event sources](https://docs.aws.amazon.com/lambda/latest/dg/kafka-filtering.html).

## Provisioned mode

Provisioned mode gives the event source mapping a dedicated pool of event pollers between a minimum and a maximum, for consistent low-latency processing. To use it, set the `kafka` event's `provisionedPollers`:

```yaml
functions:
  compute:
    handler: handler.compute
    events:
      - kafka:
          accessConfigurations:
            saslScram512Auth: arn:aws:secretsmanager:us-east-1:123456789012:secret:MyBrokerSecret
          bootstrapServers:
            - broker1.example.com:9092
          topic: orders
          provisionedPollers:
            min: 1
            max: 100
            group: shared-capacity
```

- `min`: integer, `1` to `200`; AWS uses `1` when it isn't set.
- `max`: integer, `1` to `2000`, at least `min`; AWS uses `200` when it isn't set. In stream mode, Lambda caps it at the topic's partition count.
- `group`: up to 128 letters, digits, hyphens and underscores. Up to 100 event source mappings in the same VPC that share a group name share event poller capacity, which lowers cost; the `max` values in a group add up to at most 2,000. Removing `group` takes the mapping out of its group on the next deploy and keeps its `min` and `max`.

Provisioned mode adds a charge per event poller, and `min` pollers run all the time; see [AWS Lambda pricing](https://aws.amazon.com/lambda/pricing/).

**Important:** Removing `provisionedPollers` from `serverless.yml`, or running `serverless rollback` to a deployment without it, leaves provisioned mode on for the deployed mapping, and its pollers keep running. To turn provisioned mode off, deploy once with `provisionedPollers: false`. Use `false` only for a mapping that already exists; for a new mapping, omit the key. When the mapping has partial batch responses on, set `functionResponseType: false` in the same deploy (see [Partial batch failures](#partial-batch-failures)).

See [Provisioned mode for Kafka event source mappings](https://docs.aws.amazon.com/lambda/latest/dg/kafka-scaling-modes.html#kafka-provisioned-mode).

## Partial batch failures

By default, when the function returns an error, Lambda treats the whole batch as failed and processes every record in it again. To let the function report which records failed, so that Lambda delivers only part of the batch again, set the `kafka` event's `functionResponseType` to `ReportBatchItemFailures`:

```yaml
functions:
  compute:
    handler: handler.compute
    events:
      - kafka:
          accessConfigurations:
            saslScram512Auth: arn:aws:secretsmanager:us-east-1:123456789012:secret:MyBrokerSecret
          bootstrapServers:
            - broker1.example.com:9092
          topic: orders
          functionResponseType: ReportBatchItemFailures
          provisionedPollers:
            min: 1
```

Lambda accepts partial batch responses only in provisioned mode, so the example sets `provisionedPollers`; a `provisionedPollers` with only `max` works too, because AWS then uses a `min` of `1`. The Framework stops before deploying when the `kafka` event sets `functionResponseType: ReportBatchItemFailures` and `provisionedPollers` is missing or `false`. Provisioned mode adds a charge per event poller (see [Provisioned mode](#provisioned-mode)).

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

Which records Lambda delivers again depends on the `kafka` event's `consumptionMode`:

- Stream mode, the default: Lambda reads the partition again from the failed record's offset. The function receives that record and the records after it in the same partition again, including records it already processed, so make the handler idempotent. Records before the failed record are not delivered again.
- Queue mode (`consumptionMode: queue`): Lambda delivers again only the records the function reported as failed. Queue mode needs `provisionedPollers` for partial batch responses, like stream mode.

Returning `null` or an empty `batchItemFailures` list tells Lambda the whole batch succeeded, and a `partition` or `offset` that isn't in the invoked event counts as a failure of the whole batch. See [Configuring error handling controls for Kafka event sources](https://docs.aws.amazon.com/lambda/latest/dg/kafka-retry-configurations.html).

**Important:** Removing `functionResponseType` from `serverless.yml` leaves partial batch responses on for the deployed mapping. To turn them off, deploy with `functionResponseType: false`. To turn provisioned mode off as well, set `functionResponseType: false` and `provisionedPollers: false` in the same deploy: with `provisionedPollers: false` alone, Lambda refuses the update and CloudFormation rolls the stack back.

## On-failure destination

The `kafka` event's `destinations.onFailure` names where Lambda sends a record of each batch it stops retrying: an SQS queue, an SNS topic, an S3 bucket, or a topic in the same cluster. A queue or topic in SQS or SNS receives the topic, partition and offsets of the batch, not the record values; an S3 bucket or a Kafka topic also receives the records. The Framework doesn't create the destination. For a queue, an SNS topic or a bucket, set `onFailure` to its ARN:

```yaml
functions:
  compute:
    handler: handler.compute
    events:
      - kafka:
          accessConfigurations:
            saslScram512Auth: arn:aws:secretsmanager:us-east-1:123456789012:secret:MyBrokerSecret
          bootstrapServers:
            - broker1.example.com:9092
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

The Framework adds `sqs:ListQueues` and `sqs:SendMessage` on a queue, or `sns:Publish` on an SNS topic, to the execution role it generates. See [Retaining records of Kafka invocations](https://docs.aws.amazon.com/lambda/latest/dg/kafka-on-failure.html).

### Send failed records to an S3 bucket

To keep the failed records themselves, set the `kafka` event's `destinations.onFailure` to an S3 bucket ARN, or to an object with `arn` and `type: s3` for a bucket in the same `serverless.yml`:

```yaml
functions:
  compute:
    handler: handler.compute
    events:
      - kafka:
          accessConfigurations:
            saslScram512Auth: arn:aws:secretsmanager:us-east-1:123456789012:secret:MyBrokerSecret
          bootstrapServers:
            - broker1.example.com:9092
          topic: orders
          destinations:
            onFailure:
              arn:
                Fn::GetAtt: [FailedRecordsBucket, Arn]
              type: s3
```

Lambda writes one JSON object to the bucket for each failed batch. The object holds `requestContext` (with the `condition`, such as `RetryAttemptsExhausted`, and `approximateInvokeCount`), `responseContext`, the batch's topic, partition and offsets, and, under `payload`, the invocation event with the batch's records.

The Framework adds `s3:PutObject` and `s3:ListBucket` on the bucket and on `<bucket ARN>/*` to the execution role it generates. When the bucket is encrypted with a customer managed AWS KMS key (SSE-KMS), the role also needs `kms:GenerateDataKey` on that key. The Framework doesn't add this permission. Add it in `provider.iam.role.statements`. If the service still uses `provider.iamRoleStatements`, or a function uses `iamRoleStatements`, move those statements to the matching `iam.role.statements` key first: the Framework reads only one of the two, so a grant added next to them can replace them. A service that loads the `serverless-iam-roles-per-function` plugin is the exception for functions: the plugin builds function roles from `iamRoleStatements`, so add the grant there instead. A function with a role of its own gets provider statements only when it inherits them (in the default `shared` mode, only when inheritance is turned on, as with `iam.inheritStatements: true`), so otherwise add it in that function's `iam.role.statements`. When the function uses an existing role, set in `provider.iam.role` as an ARN, in `provider.role`, in the function's `role` or in its `iam.role`, add it to that role:

```yaml
provider:
  name: aws
  iam:
    role:
      statements:
        - Effect: Allow
          Action: kms:GenerateDataKey
          Resource: arn:aws:kms:us-east-1:123456789012:key/1234abcd-12ab-34cd-56ef-1234567890ab
```

Lambda checks that the role can list the bucket and write to it, including the use of the key, when it creates the event source mapping. Without `kms:GenerateDataKey`, the deploy stops with a Lambda error that names `s3:PutObject`. If the permission is removed after the deploy, Lambda drops the record of each failed batch; see [Event source mapping metrics](https://docs.aws.amazon.com/lambda/latest/dg/monitoring-metrics-types.html#event-source-mapping-metrics) for the error metrics that count failed deliveries.

An S3 bucket ARN doesn't name the account that owns the bucket, and bucket names are global. If a bucket named by ARN is deleted, another AWS account can create a bucket with the same name, and the records go there. To keep the records in your account, add a statement that denies writing to the bucket unless your account owns it, in the same place as the KMS permission above:

```yaml
provider:
  name: aws
  iam:
    role:
      statements:
        - Effect: Deny
          Action:
            - s3:PutObject
            - s3:ListBucket
          Resource:
            - arn:aws:s3:::my-failed-records
            - arn:aws:s3:::my-failed-records/*
          Condition:
            StringNotEquals:
              s3:ResourceAccount: '123456789012'
```

With this statement, a deploy against a bucket in another account stops with a Lambda error that the role can't call `ListBucket`. A bucket defined in the same `serverless.yml` stays in your account as long as the stack keeps it.

### Send failed records to a Kafka topic

To send failed records to a topic in the same cluster, set the `kafka` event's `destinations.onFailure` to `kafka://` followed by the topic name. The event must use [provisioned mode](#provisioned-mode):

```yaml
functions:
  compute:
    handler: handler.compute
    events:
      - kafka:
          accessConfigurations:
            saslScram512Auth: arn:aws:secretsmanager:us-east-1:123456789012:secret:MyBrokerSecret
          bootstrapServers:
            - broker1.example.com:9092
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

Lambda writes to the topic with the event's own authentication, the credentials in `accessConfigurations`, so the Framework adds no IAM statement for it; the Kafka user needs write access to the topic. Each record's value is the same JSON as the S3 object, and its key is a path such as `aws/lambda/<mapping ID>/<date>/...`.

To go back to on-demand mode, remove the `kafka://` destination in the same deploy that sets `provisionedPollers: false`: Lambda refuses a mapping that keeps a Kafka topic destination without provisioned mode.

## Disable the event source mapping

To stop Lambda from polling the topic without removing the mapping, set the `kafka` event's `enabled: false`. Setting it back to `true` resumes from the committed offsets:

```yaml
functions:
  compute:
    handler: handler.compute
    events:
      - kafka:
          accessConfigurations:
            saslScram512Auth: arn:aws:secretsmanager:us-east-1:123456789012:secret:MyBrokerSecret
          bootstrapServers:
            - broker1.example.com:9092
          topic: orders
          enabled: false
```

## IAM permissions for Kafka events

For `kafka` events, the Framework adds these permissions to the execution role it generates (the service's shared role, or each function's role with `provider.iam.role.mode: perFunction`). When the function uses a role of your own, set in `provider.iam.role` as an ARN, in `provider.role` or in the function's `role`, add them to that role:

- `secretsmanager:GetSecretValue` on each secret in `accessConfigurations`.
- With `vpcSubnet` and `vpcSecurityGroup`: `ec2:CreateNetworkInterface`, `ec2:DescribeNetworkInterfaces`, `ec2:DescribeVpcs`, `ec2:DeleteNetworkInterface`, `ec2:DescribeSubnets` and `ec2:DescribeSecurityGroups`.
- With `destinations.onFailure`: `sqs:ListQueues` and `sqs:SendMessage` on an SQS queue, `sns:Publish` on an SNS topic, or `s3:PutObject` and `s3:ListBucket` on an S3 bucket and on `<bucket ARN>/*`. A `kafka://` destination adds no statement.

For an S3 destination bucket encrypted with a customer managed KMS key, add `kms:GenerateDataKey` on that key yourself (see [Send failed records to an S3 bucket](#send-failed-records-to-an-s3-bucket)). When a secret is encrypted with a customer managed KMS key, add `kms:Decrypt` on that key yourself:

```yaml
provider:
  name: aws
  runtime: nodejs24.x
  iam:
    role:
      statements:
        - Effect: Allow
          Action: kms:Decrypt
          Resource: arn:aws:kms:us-east-1:123456789012:key/1234abcd-12ab-34cd-56ef-1234567890ab
```

See [Lambda execution role permissions for Kafka](https://docs.aws.amazon.com/lambda/latest/dg/with-kafka-permissions.html) and [IAM permissions for functions](../guide/iam.md).

## Troubleshooting Kafka events

### `You must specify at least one "vpcSecurityGroup" accessConfiguration for function: ...`

This happens when `accessConfigurations` has `vpcSubnet` without `vpcSecurityGroup`; the message names `vpcSubnet` for the opposite case. Set both keys.

### `You must specify startingPositionTimestamp for function: ... when startingPosition is AT_TIMESTAMP.`

This happens when `startingPosition` is `AT_TIMESTAMP` without `startingPositionTimestamp`. Add the start time in Unix time seconds.

### `The "kafka" event of function "..." has "provisionedPollers.min" (...) greater than "max" (...).`

This happens when `provisionedPollers.min` is larger than `provisionedPollers.max`. Lower `min` or raise `max`.

### `The "kafka" event of function "..." sets functionResponseType "ReportBatchItemFailures" without provisionedPollers. ...`

This happens when the `kafka` event sets `functionResponseType: ReportBatchItemFailures` and `provisionedPollers` is missing or `false`. Lambda accepts partial batch responses only in provisioned mode. Add `provisionedPollers` (for example `min: 1`), or, to turn partial batch responses off on a mapping that has them, set `functionResponseType: false`.

### `The "kafka" event of function "..." sets consumptionMode "queue" with "startingPosition". ...`

This happens when a queue-mode event also sets `startingPosition`, `startingPositionTimestamp` or `maximumBatchingWindow`; the message names the keys it found. Remove them: a share group reads from its own position, without a batching window.

### `The "kafka" event of function "..." has consumptionMode "...". Use "stream" or "queue".`

This happens when `consumptionMode` is a value other than `stream` or `queue`. Set one of the two values; any case works.

### `The "kafka" events of functions "..." and "..." share provisionedPollers.group "..." but use different consumption modes. ...`

This happens when queue-mode and stream-mode events in the service use the same `provisionedPollers.group`. Lambda keeps each poller group to one mode: give each mode its own group name. An event without `consumptionMode` counts as stream mode.

### `The "kafka" event of function "..." sends failed batches to "...", which is not an SQS queue, SNS topic, S3 bucket or Kafka topic. ...`

This happens when `destinations.onFailure` is an ARN of another service, such as a Lambda function. Set it to an SQS queue, SNS topic or S3 bucket ARN, to an object with `arn` and `type` (`sqs`, `sns` or `s3`) for a CloudFormation reference, or to `kafka://<topic>`.

### `The "kafka" event of function "..." sends failed batches to "kafka://..." without provisioned pollers. Lambda writes to a Kafka topic only in provisioned mode: add provisionedPollers with min or max.`

This happens when `destinations.onFailure` is a `kafka://` topic and the event has no `provisionedPollers` with `min` or `max` (error code `EVENT_ON_FAILURE_KAFKA_DESTINATION_NEEDS_PROVISIONED_POLLERS`). Add `provisionedPollers` with `min` or `max`, or use an SQS queue, SNS topic or S3 bucket ARN.

### `The "kafka" event of function "..." sends failed batches to "kafka://...", the topic it reads. Set a different topic in the same cluster.`

This happens when the `kafka://` destination names the event's own `topic` (error code `EVENT_ON_FAILURE_KAFKA_DESTINATION_IS_SOURCE`). Set a different topic in the same cluster.

### `The "kafka" event of function "..." sets destinations.onFailure to "kafka://...". A Kafka topic destination is "kafka://" followed by a topic name of 4 to 249 letters, digits, ".", "_" or "-" that doesn't start with ".".`

This happens when the topic name after `kafka://` is shorter than 4 characters, longer than 249, starts with `.` or contains another character (error code `EVENT_ON_FAILURE_DESTINATION_INVALID`). Correct the topic name.

### The deploy stops with a Lambda error that names `s3:PutObject` although the role allows it

This happens when the S3 destination bucket is encrypted with a customer managed KMS key and the execution role lacks `kms:GenerateDataKey` on that key. Add the permission in `provider.iam.role.statements` (see [Send failed records to an S3 bucket](#send-failed-records-to-an-s3-bucket)).

### `An event source mapping with event source (...), function (...), topics (...) already exists. ...`

This happens when a deploy changes a setting that Lambda fixes when it creates the mapping: `consumptionMode`, `startingPosition`, `startingPositionTimestamp` or `bootstrapServers`. CloudFormation creates the new mapping before it deletes the old one, and Lambda keeps one mapping per function, brokers and topic, and one per `consumerGroupId`, so the deploy stops and the stack rolls back. Remove the event and deploy, then add it back with the new setting and deploy again (see [Switch an existing event between stream and queue mode](#switch-an-existing-event-between-stream-and-queue-mode)). When the event sets `consumerGroupId`, the message names `selfManagedKafkaEventSourceConfig.consumerGroupId` instead of the topic; if the deploy changed none of those settings, another mapping on these brokers uses that `consumerGroupId`: choose a different one. If the deploy changed none of them and the message names the topic, a mapping created outside this service already reads the topic for this function: delete it or remove this event.

### A queue-mode mapping deploys but processes no records

When a queue-mode mapping is `Enabled` but the function never runs, check the mapping's last processing result in the Lambda console, or with `aws lambda get-event-source-mapping --uuid UUID --query LastProcessingResult` (`UUID` is the mapping's ID). Two results point at the cluster:

- `PROBLEM: The Kafka broker does not support the required API version for this event source mapping configuration. Verify that your Kafka broker version is compatible.` The cluster runs a Kafka version older than 4.2, or share groups are off. Upgrade the cluster or enable the `share.version` feature.
- `PROBLEM: The specified consumer group ID already exists on the Kafka broker as an incompatible group type. Verify the consumer group ID, or use a different one.` The `consumerGroupId` names an existing consumer group, often one a stream-mode mapping used. Set a new `consumerGroupId`, or delete the old group on the cluster; the mapping recovers without a redeploy.

## Related

- [Amazon MSK events](./msk.md)
- [Kafka settings in the serverless.yml reference](../guide/serverless.yml.md#kafka)
- [Using Lambda with self-managed Apache Kafka](https://docs.aws.amazon.com/lambda/latest/dg/with-kafka.html)
- [Polling Kafka topics in Queue mode](https://docs.aws.amazon.com/lambda/latest/dg/polling-kafka-queue.html)
