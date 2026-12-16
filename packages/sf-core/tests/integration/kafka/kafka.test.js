import fs from 'fs'
import path from 'path'
import url from 'url'
import { setGlobalRendererSettings } from '@serverless/util'
import {
  CloudFormationClient,
  CreateStackCommand,
  DeleteStackCommand,
  DescribeStacksCommand,
  waitUntilStackCreateComplete,
  waitUntilStackDeleteComplete,
} from '@aws-sdk/client-cloudformation'
import {
  CloudWatchLogsClient,
  FilterLogEventsCommand,
} from '@aws-sdk/client-cloudwatch-logs'
import {
  LambdaClient,
  ListEventSourceMappingsCommand,
} from '@aws-sdk/client-lambda'
import {
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  S3Client,
} from '@aws-sdk/client-s3'
import { ReceiveMessageCommand, SQSClient } from '@aws-sdk/client-sqs'
import {
  DescribeInstanceInformationCommand,
  GetCommandInvocationCommand,
  SendCommandCommand,
  SSMClient,
} from '@aws-sdk/client-ssm'
import { jest } from '@jest/globals'
import { getTestStageName, runSfCore } from '../../utils/runSfCore.js'
import { TEST_REGION } from '../../utils/testRegion.js'

const __dirname = url.fileURLToPath(new URL('.', import.meta.url))

const SERVICE = 'sfc-kafka'
const TOPIC = 'orders'
const SHARE_GROUP_ID = 'sfc-kafka-queue'
const FAILED_TOPIC = 'orders-failed'
const KAFKA_BIN = '/opt/kafka_2.13-4.2.2/bin'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Calls fn until it returns a truthy value or the time runs out. */
const pollUntil = async (fn, { timeoutMs, intervalMs = 10000, what }) => {
  const deadline = Date.now() + timeoutMs
  while (true) {
    const result = await fn()
    if (result) return result
    if (Date.now() >= deadline) {
      throw new Error(
        `Timed out after ${timeoutMs / 1000} s waiting for ${what}`,
      )
    }
    await sleep(intervalMs)
  }
}

// Budgets: setup (17 min), the tests (1 + 1 + 5 + 5 + 5 + 7 min) and
// teardown (10 min) add up to 51 minutes. The job's 60-minute timeout also
// covers checkout and npm ci, and a job killed by it skips this teardown, so
// the budgets keep minutes in hand. The CI role's one-hour session starts
// after npm ci.
describe('Kafka event in queue mode against a Kafka 4.2 broker', () => {
  const fixtureDir = path.join(__dirname, 'fixture')
  const configFilePath = path.join(fixtureDir, 'serverless.yml')
  const stage = getTestStageName()
  const serviceStackName = `${SERVICE}-${stage}`
  const brokerStackName = `${SERVICE}-broker-${stage}`
  const functionName = `${SERVICE}-${stage}-worker`
  const toTopicFunctionName = `${SERVICE}-${stage}-toTopic`
  const toBucketFunctionName = `${SERVICE}-${stage}-toBucket`
  const runId = `${Date.now()}`
  const originalEnv = process.env

  const cfnClient = new CloudFormationClient({ region: TEST_REGION })
  const lambdaClient = new LambdaClient({ region: TEST_REGION })
  const logsClient = new CloudWatchLogsClient({ region: TEST_REGION })
  const s3Client = new S3Client({ region: TEST_REGION })
  const sqsClient = new SQSClient({ region: TEST_REGION })
  const ssmClient = new SSMClient({ region: TEST_REGION })

  let broker = {}

  const run = (command, options = {}, params = {}) =>
    runSfCore({
      coreParams: {
        options: { stage, c: configFilePath, ...options },
        command,
      },
      jest,
      ...params,
    })

  const stackOutputs = async (stackName) => {
    const { Stacks } = await cfnClient.send(
      new DescribeStacksCommand({ StackName: stackName }),
    )
    return Object.fromEntries(
      (Stacks[0].Outputs ?? []).map((o) => [o.OutputKey, o.OutputValue]),
    )
  }

  const stackExists = async (stackName) => {
    try {
      const { Stacks } = await cfnClient.send(
        new DescribeStacksCommand({ StackName: stackName }),
      )
      return Stacks?.[0]?.StackStatus !== 'DELETE_COMPLETE'
    } catch (error) {
      if (/does not exist/.test(error?.message ?? '')) return false
      throw error
    }
  }

  let brokerOnline = false

  // The broker registers with SSM while it boots, well before the first
  // command, so only the first command waits for it, and briefly
  const waitForBrokerOnline = async () => {
    if (brokerOnline) return
    await pollUntil(
      async () => {
        const { InstanceInformationList } = await ssmClient.send(
          new DescribeInstanceInformationCommand({
            Filters: [{ Key: 'InstanceIds', Values: [broker.InstanceId] }],
          }),
        )
        return InstanceInformationList?.[0]?.PingStatus === 'Online'
      },
      { timeoutMs: 120000, what: 'the broker to register with SSM' },
    )
    brokerOnline = true
  }

  /** Runs a shell command on the broker through SSM and returns its output. */
  const onBroker = async (command) => {
    await waitForBrokerOnline()
    const { Command } = await ssmClient.send(
      new SendCommandCommand({
        InstanceIds: [broker.InstanceId],
        DocumentName: 'AWS-RunShellScript',
        Parameters: { commands: [command] },
      }),
    )
    return pollUntil(
      async () => {
        try {
          const invocation = await ssmClient.send(
            new GetCommandInvocationCommand({
              CommandId: Command.CommandId,
              InstanceId: broker.InstanceId,
            }),
          )
          if (
            ['Pending', 'InProgress', 'Delayed'].includes(invocation.Status)
          ) {
            return undefined
          }
          if (invocation.Status !== 'Success') {
            throw new Error(
              `Command on the broker ended ${invocation.Status}: ${invocation.StandardErrorContent}`,
            )
          }
          // An object, so an empty output still ends the poll
          return { output: invocation.StandardOutputContent ?? '' }
        } catch (error) {
          if (error?.name === 'InvocationDoesNotExist') return undefined
          throw error
        }
      },
      { timeoutMs: 120000, intervalMs: 3000, what: 'a command on the broker' },
    )
  }

  /** Waits until the stack is in no *_IN_PROGRESS state, so it can be removed. */
  const waitForStableStack = (stackName) =>
    pollUntil(
      async () => {
        // A stack deleted while waiting is stable too
        const { Stacks } = await cfnClient
          .send(new DescribeStacksCommand({ StackName: stackName }))
          .catch((error) => {
            if (/does not exist/.test(error?.message ?? '')) return {}
            throw error
          })
        return !Stacks?.[0]?.StackStatus.endsWith('_IN_PROGRESS')
      },
      {
        timeoutMs: 240000,
        what: `${stackName} to leave its *_IN_PROGRESS state`,
      },
    )

  /** Writes each value as one record to the topic. */
  const produce = (values) =>
    onBroker(
      `printf '%s\\n' ${values.map((v) => `'${v}'`).join(' ')} | ${KAFKA_BIN}/kafka-console-producer.sh --bootstrap-server localhost:9092 --topic ${TOPIC}`,
    )

  /** The record values the function logged since `startTime`. */
  const loggedValues = async (startTime) => {
    const values = []
    let nextToken
    do {
      try {
        const page = await logsClient.send(
          new FilterLogEventsCommand({
            logGroupName: `/aws/lambda/${functionName}`,
            startTime,
            filterPattern: '"record-value"',
            nextToken,
          }),
        )
        for (const { message } of page.events ?? []) {
          const match = /record-value (\S+)/.exec(message)
          if (match) values.push(match[1])
        }
        nextToken = page.nextToken
      } catch (error) {
        if (error?.name === 'ResourceNotFoundException') return values
        throw error
      }
    } while (nextToken)
    return values
  }

  const eventSourceMapping = async (name = functionName) => {
    const { EventSourceMappings } = await lambdaClient.send(
      new ListEventSourceMappingsCommand({ FunctionName: name }),
    )
    return EventSourceMappings[0]
  }

  /** The keys of the objects in the bucket, or none when it is gone. */
  const bucketKeys = async (bucket) => {
    const keys = []
    let ContinuationToken
    do {
      try {
        const page = await s3Client.send(
          new ListObjectsV2Command({ Bucket: bucket, ContinuationToken }),
        )
        keys.push(...(page.Contents ?? []).map(({ Key }) => Key))
        ContinuationToken = page.NextContinuationToken
      } catch (error) {
        if (error?.name === 'NoSuchBucket') return keys
        throw error
      }
    } while (ContinuationToken)
    return keys
  }

  /** Deletes the bucket's objects, so the stack can remove the bucket. */
  const emptyBucket = async (bucket) => {
    const keys = await bucketKeys(bucket)
    for (let i = 0; i < keys.length; i += 1000) {
      const { Errors } = await s3Client.send(
        new DeleteObjectsCommand({
          Bucket: bucket,
          Delete: { Objects: keys.slice(i, i + 1000).map((Key) => ({ Key })) },
        }),
      )
      if (Errors?.length) {
        const failed = Errors.map(({ Key, Code }) => `${Key} (${Code})`)
        throw new Error(`Could not empty ${bucket}: ${failed.join(', ')}`)
      }
    }
  }

  beforeAll(async () => {
    setGlobalRendererSettings({ isInteractive: false, logLevel: 'error' })

    await cfnClient.send(
      new CreateStackCommand({
        StackName: brokerStackName,
        TemplateBody: fs.readFileSync(
          path.join(__dirname, 'broker.yml'),
          'utf8',
        ),
        Capabilities: ['CAPABILITY_IAM'],
        Parameters: [
          { ParameterKey: 'Topic', ParameterValue: TOPIC },
          { ParameterKey: 'ShareGroupId', ParameterValue: SHARE_GROUP_ID },
        ],
      }),
    )
    await waitUntilStackCreateComplete(
      // The broker's CreationPolicy allows it 12 minutes to signal
      { client: cfnClient, maxWaitTime: 780 },
      { StackName: brokerStackName },
    )
    broker = await stackOutputs(brokerStackName)

    process.env = {
      ...originalEnv,
      SERVERLESS_PLATFORM_STAGE: 'dev',
      SERVERLESS_LICENSE_KEY: process.env.SERVERLESS_LICENSE_KEY_DEV,
      SERVERLESS_ACCESS_KEY: undefined,
      KAFKA_BOOTSTRAP_SERVER: broker.BootstrapServer,
      KAFKA_SCRAM_SECRET_ARN: broker.ScramSecretArn,
      KAFKA_CA_SECRET_ARN: broker.CaSecretArn,
      KAFKA_TOPIC: TOPIC,
      KAFKA_SHARE_GROUP_ID: SHARE_GROUP_ID,
      KAFKA_FAILED_TOPIC: FAILED_TOPIC,
    }

    await onBroker(
      `${KAFKA_BIN}/kafka-topics.sh --bootstrap-server localhost:9092 --create --if-not-exists --topic ${FAILED_TOPIC} --partitions 1`,
    )
    await run(['deploy'])
  }, 1020000)

  afterEach(() => {
    jest.restoreAllMocks()
  })

  afterAll(async () => {
    // Remove both stacks whatever the tests did, and fail the run when one
    // can't be removed, so a leak never passes as green. The broker's
    // deletion starts first and runs while the service is removed: nothing
    // in the service's removal needs the broker.
    jest.restoreAllMocks()
    const removeBroker = (async () => {
      if (!(await stackExists(brokerStackName))) return
      await cfnClient.send(
        new DeleteStackCommand({ StackName: brokerStackName }),
      )
      await waitUntilStackDeleteComplete(
        { client: cfnClient, maxWaitTime: 480 },
        { StackName: brokerStackName },
      )
    })()
    const removeService = (async () => {
      if (!(await stackExists(serviceStackName))) return
      // A failed deploy returns while CloudFormation still rolls back
      await waitForStableStack(serviceStackName)
      const { FailedBatchesBucketName } = await stackOutputs(serviceStackName)
      if (FailedBatchesBucketName) await emptyBucket(FailedBatchesBucketName)
      // A failed removal rejects; the check below decides whether to retry
      await run(['remove'], {}, { expectError: true }).catch(() => {})
      // The mappings run until CloudFormation deletes them, after the bucket
      // was emptied, so a late failed batch can leave the bucket non-empty.
      // By now the mappings are gone: empty the bucket again and retry once.
      if (FailedBatchesBucketName && (await stackExists(serviceStackName))) {
        await waitForStableStack(serviceStackName)
        if (await stackExists(serviceStackName)) {
          await emptyBucket(FailedBatchesBucketName)
          await run(['remove'], {}, { expectError: true })
        }
      }
      if (await stackExists(serviceStackName)) {
        throw new Error('the stack still exists')
      }
    })()
    const [service, brokerResult] = await Promise.allSettled([
      removeService,
      removeBroker,
    ])
    const failures = [
      [serviceStackName, service],
      [brokerStackName, brokerResult],
    ]
      .filter(([, result]) => result.status === 'rejected')
      .map(([stackName, result]) => `${stackName}: ${result.reason?.message}`)
    process.env = originalEnv
    if (failures.length) {
      const message = `Teardown failed: ${failures.join('; ')}`
      process.stderr.write(`${message}\n`)
      throw new Error(message)
    }
  }, 600000)

  test('creates a queue-mode mapping without a starting position', async () => {
    const mapping = await eventSourceMapping()
    expect(mapping.SelfManagedKafkaEventSourceConfig).toEqual({
      ConsumerGroupId: SHARE_GROUP_ID,
      ConsumptionMode: 'Queue',
    })
    expect(mapping.StartingPosition).toBeUndefined()
    expect(mapping.DestinationConfig.OnFailure.Destination).toMatch(
      /^arn:aws:sqs:/,
    )
  }, 60000)

  test('creates mappings with a Kafka topic and an S3 bucket destination', async () => {
    const toTopic = await eventSourceMapping(toTopicFunctionName)
    expect(toTopic.DestinationConfig.OnFailure.Destination).toBe(
      `kafka://${FAILED_TOPIC}`,
    )
    expect(toTopic.ProvisionedPollerConfig.MinimumPollers).toBe(1)
    const toBucket = await eventSourceMapping(toBucketFunctionName)
    expect(toBucket.DestinationConfig.OnFailure.Destination).toMatch(
      /^arn:aws:s3:::/,
    )
  }, 60000)

  test('delivers every record written to the topic', async () => {
    const startTime = Date.now() - 60000
    const values = Array.from({ length: 30 }, (_, i) => `ok-${runId}-${i}`)
    await produce(values)
    await pollUntil(
      async () => {
        const logged = new Set(await loggedValues(startTime))
        return values.every((value) => logged.has(value))
      },
      {
        timeoutMs: 240000,
        what: `all ${values.length} records in the function's logs`,
      },
    )
  }, 300000)

  test('sends a batch that keeps failing to the on-failure destination', async () => {
    const { FailedBatchesQueueUrl } = await stackOutputs(serviceStackName)
    await produce([`FAIL-${runId}`])
    const message = await pollUntil(
      async () => {
        const { Messages } = await sqsClient.send(
          new ReceiveMessageCommand({
            QueueUrl: FailedBatchesQueueUrl,
            MaxNumberOfMessages: 1,
            WaitTimeSeconds: 10,
          }),
        )
        return Messages?.[0]
      },
      {
        timeoutMs: 240000,
        intervalMs: 1000,
        what: 'a message on the on-failure queue',
      },
    )
    const body = JSON.parse(message.Body)
    expect(body.requestContext.condition).toBe('RetryAttemptsExhausted')
    expect(Object.values(body.KafkaBatchInfo.recordsInfo)[0].topic).toBe(TOPIC)
  }, 300000)

  test('sends a record that keeps failing to the Kafka topic and S3 bucket destinations', async () => {
    const { FailedBatchesBucketName } = await stackOutputs(serviceStackName)
    const value = `FAIL-${runId}-destinations`
    // Lambda writes the record's value base64-encoded in the payload
    const encoded = Buffer.from(value).toString('base64')
    await produce([value])
    const inBucket = pollUntil(
      async () => {
        for (const Key of await bucketKeys(FailedBatchesBucketName)) {
          const { Body } = await s3Client.send(
            new GetObjectCommand({ Bucket: FailedBatchesBucketName, Key }),
          )
          const body = JSON.parse(await Body.transformToString())
          if (body.payload.includes(encoded)) return body
        }
        return undefined
      },
      { timeoutMs: 240000, what: 'an object in the on-failure bucket' },
    )
    const onTopic = pollUntil(
      async () => {
        const { output } = await onBroker(
          `${KAFKA_BIN}/kafka-console-consumer.sh --bootstrap-server localhost:9092 --topic ${FAILED_TOPIC} --from-beginning --timeout-ms 10000 2>/dev/null || true`,
        )
        const line = output.split('\n').find((l) => l.includes(encoded))
        return line && JSON.parse(line)
      },
      { timeoutMs: 240000, what: 'a record on the on-failure topic' },
    )
    const [object, record] = await Promise.all([inBucket, onTopic])
    expect(object.requestContext.condition).toBe('RetryAttemptsExhausted')
    expect(object.requestContext.functionArn).toMatch(/toBucket$/)
    expect(record.requestContext.condition).toBe('RetryAttemptsExhausted')
    expect(record.requestContext.functionArn).toMatch(/toTopic$/)
  }, 300000)

  test('stops a deploy that switches the mapping to stream mode and keeps the mapping', async () => {
    process.env.KAFKA_CONSUMPTION_MODE = 'stream'
    try {
      await expect(run(['deploy'], {}, { expectError: true })).rejects.toThrow(
        /remove the event and deploy, then add it back with the new setting and deploy again\./,
      )
    } finally {
      delete process.env.KAFKA_CONSUMPTION_MODE
    }
    const mapping = await eventSourceMapping()
    expect(mapping.SelfManagedKafkaEventSourceConfig.ConsumptionMode).toBe(
      'Queue',
    )
  }, 420000)
})
