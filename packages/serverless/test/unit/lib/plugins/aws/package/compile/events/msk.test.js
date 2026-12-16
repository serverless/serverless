import {
  jest,
  describe,
  beforeEach,
  beforeAll,
  afterAll,
  it,
  expect,
} from '@jest/globals'
import fs from 'fs'
import os from 'os'
import path from 'path'

// Mock @serverless/util
jest.unstable_mockModule('@serverless/util', () => ({
  getOrCreateGlobalDeploymentBucket: jest.fn(),
  log: {
    debug: jest.fn(),
    get: jest.fn(() => ({ debug: jest.fn(), warning: jest.fn() })),
    warning: jest.fn(),
  },
  progress: { get: jest.fn() },
  style: { aside: jest.fn() },
  writeText: jest.fn(),
  ServerlessError: class ServerlessError extends Error {
    constructor(message, code) {
      super(message)
      this.code = code
    }
  },
  ServerlessErrorCodes: { INVALID_CONFIG: 'INVALID_CONFIG' },
  addProxyToAwsClient: jest.fn((client) => client),
  stringToSafeColor: jest.fn((str) => str),
  getPluginWriters: jest.fn(() => ({})),
  getPluginConstructors: jest.fn(() => ({})),
  write: jest.fn(),
}))

// Import after mocking
const { default: AwsCompileMSKEvents } =
  await import('../../../../../../../../lib/plugins/aws/package/compile/events/msk/index.js')
const { buildMskStatements } =
  await import('../../../../../../../../lib/plugins/aws/package/compile/events/msk/permissions.js')
const { default: AwsProvider } =
  await import('../../../../../../../../lib/plugins/aws/provider.js')
const { default: Serverless } =
  await import('../../../../../../../../lib/serverless.js')

describe('AwsCompileMSKEvents', () => {
  let serverless
  let awsCompileMSKEvents
  let options

  const mskArn =
    'arn:aws:kafka:us-east-1:111111111111:cluster/ClusterName/a1a1a1a1a1a1a1a1a'
  const topic = 'TestingTopic'
  const saslScram512Arn =
    'arn:aws:secretsmanager:us-east-1:111111111111:secret:AmazonMSK_a1a1a1a1a1a1a1a1'

  beforeEach(() => {
    options = {
      stage: 'dev',
      region: 'us-east-1',
    }
    serverless = new Serverless({ commands: [], options: {} })
    serverless.credentialProviders = {
      aws: { getCredentials: jest.fn() },
    }
    serverless.service.provider.compiledCloudFormationTemplate = {
      Resources: {
        IamRoleLambdaExecution: {
          Properties: {
            Policies: [
              {
                PolicyDocument: {
                  Statement: [],
                },
              },
            ],
          },
        },
      },
    }
    serverless.setProvider('aws', new AwsProvider(serverless, options))
    awsCompileMSKEvents = new AwsCompileMSKEvents(serverless)
  })

  describe('#constructor()', () => {
    it('should set the provider variable to an instance of AwsProvider', () => {
      expect(awsCompileMSKEvents.provider).toBeInstanceOf(AwsProvider)
    })
  })

  describe('#compileMSKEvents()', () => {
    it('should create EventSourceMapping resource with minimal configuration', () => {
      awsCompileMSKEvents.serverless.service.functions = {
        first: {
          name: 'first',
          events: [
            {
              msk: {
                arn: mskArn,
                topic: topic,
              },
            },
          ],
        },
      }

      awsCompileMSKEvents.compileMSKEvents()

      const resources =
        awsCompileMSKEvents.serverless.service.provider
          .compiledCloudFormationTemplate.Resources

      const eventSourceMappings = Object.entries(resources).filter(
        ([, r]) => r.Type === 'AWS::Lambda::EventSourceMapping',
      )

      expect(eventSourceMappings.length).toBe(1)
      const [, esm] = eventSourceMappings[0]
      expect(esm.Properties.EventSourceArn).toBe(mskArn)
      expect(esm.Properties.Topics).toEqual([topic])
      expect(esm.Properties.StartingPosition).toBe('TRIM_HORIZON')
    })

    it('should create EventSourceMapping resource with all parameters', () => {
      awsCompileMSKEvents.serverless.service.functions = {
        first: {
          name: 'first',
          events: [
            {
              msk: {
                arn: mskArn,
                topic: topic,
                batchSize: 5000,
                maximumBatchingWindow: 10,
                enabled: false,
                startingPosition: 'LATEST',
                saslScram512: saslScram512Arn,
                consumerGroupId: 'TestConsumerGroupId',
                filterPatterns: [{ value: { a: [1, 2] } }],
              },
            },
          ],
        },
      }

      awsCompileMSKEvents.compileMSKEvents()

      const resources =
        awsCompileMSKEvents.serverless.service.provider
          .compiledCloudFormationTemplate.Resources

      const eventSourceMappings = Object.entries(resources).filter(
        ([, r]) => r.Type === 'AWS::Lambda::EventSourceMapping',
      )

      expect(eventSourceMappings.length).toBe(1)
      const [, esm] = eventSourceMappings[0]
      expect(esm.Properties.BatchSize).toBe(5000)
      expect(esm.Properties.MaximumBatchingWindowInSeconds).toBe(10)
      expect(esm.Properties.Enabled).toBe(false)
      expect(esm.Properties.StartingPosition).toBe('LATEST')
      expect(esm.Properties.SourceAccessConfigurations).toEqual([
        { Type: 'SASL_SCRAM_512_AUTH', URI: saslScram512Arn },
      ])
      expect(
        esm.Properties.AmazonManagedKafkaEventSourceConfig.ConsumerGroupId,
      ).toBe('TestConsumerGroupId')
      expect(esm.Properties.FilterCriteria).toBeDefined()
    })

    it('should add MSK IAM statement to default role', () => {
      awsCompileMSKEvents.serverless.service.functions = {
        first: {
          name: 'first',
          events: [
            {
              msk: {
                arn: mskArn,
                topic: topic,
              },
            },
          ],
        },
      }

      awsCompileMSKEvents.compileMSKEvents()

      const iamRole =
        awsCompileMSKEvents.serverless.service.provider
          .compiledCloudFormationTemplate.Resources.IamRoleLambdaExecution

      const statements = iamRole.Properties.Policies[0].PolicyDocument.Statement

      const mskStatement = statements.find(
        (s) =>
          s.Action &&
          s.Action.includes('kafka:DescribeCluster') &&
          s.Action.includes('kafka:GetBootstrapBrokers'),
      )
      expect(mskStatement).toBeDefined()
      expect(mskStatement.Resource).toContain(mskArn)
    })

    it('merges the msk statements of all functions on the shared role', () => {
      awsCompileMSKEvents.serverless.service.functions = {
        first: { events: [{ msk: { arn: mskArn, topic: 'a' } }] },
        second: { events: [{ msk: { arn: mskArn, topic: 'b' } }] },
      }

      awsCompileMSKEvents.compileMSKEvents()

      const statements =
        awsCompileMSKEvents.serverless.service.provider
          .compiledCloudFormationTemplate.Resources.IamRoleLambdaExecution
          .Properties.Policies[0].PolicyDocument.Statement
      const describe = statements.filter((s) =>
        s.Action.includes('kafka:DescribeCluster'),
      )
      expect(describe).toHaveLength(1)
      expect(describe[0].Resource).toEqual([mskArn])
      const read = statements.find((s) =>
        s.Action.includes('kafka-cluster:ReadData'),
      )
      expect(read.Resource).toHaveLength(2)
      expect(
        statements.filter((s) => s.Action.includes('ec2:DescribeVpcs')),
      ).toHaveLength(1)
    })

    it('keeps only discovery grants on the shared role for a function with its own role', () => {
      awsCompileMSKEvents.serverless.service.functions = {
        first: {
          role: 'arn:aws:iam::111111111111:role/custom',
          events: [
            { msk: { arn: mskArn, topic, saslScram512: saslScram512Arn } },
          ],
        },
        second: {
          role: 'arn:aws:iam::111111111111:role/custom',
          events: [{ msk: { arn: mskArn, topic } }],
        },
      }

      awsCompileMSKEvents.compileMSKEvents()

      const statements =
        awsCompileMSKEvents.serverless.service.provider
          .compiledCloudFormationTemplate.Resources.IamRoleLambdaExecution
          .Properties.Policies[0].PolicyDocument.Statement
      expect(statements).toEqual([
        {
          Effect: 'Allow',
          Action: ['kafka:DescribeCluster', 'kafka:GetBootstrapBrokers'],
          Resource: [mskArn],
        },
        expect.objectContaining({
          Action: expect.arrayContaining(['ec2:CreateNetworkInterface']),
        }),
      ])
    })

    it.each([
      ['logical ID', 'IamRoleLambdaExecution'],
      ['Fn::GetAtt', { 'Fn::GetAtt': ['IamRoleLambdaExecution', 'Arn'] }],
      ['Fn::Sub', { 'Fn::Sub': '${IamRoleLambdaExecution.Arn}' }],
      ['Fn::Sub list', { 'Fn::Sub': ['${IamRoleLambdaExecution.Arn}', {}] }],
    ])(
      'gives a function whose role names the shared role by %s the full grants',
      (_label, role) => {
        awsCompileMSKEvents.serverless.service.functions = {
          first: {
            role,
            events: [
              { msk: { arn: mskArn, topic, saslScram512: saslScram512Arn } },
            ],
          },
        }

        awsCompileMSKEvents.compileMSKEvents()

        expect(
          awsCompileMSKEvents.serverless.service.provider
            .compiledCloudFormationTemplate.Resources.IamRoleLambdaExecution
            .Properties.Policies[0].PolicyDocument.Statement,
        ).toContainEqual({
          Effect: 'Allow',
          Action: ['secretsmanager:GetSecretValue'],
          Resource: [saslScram512Arn],
        })
      },
    )

    it('should add EC2 IAM statement to default role', () => {
      awsCompileMSKEvents.serverless.service.functions = {
        first: {
          name: 'first',
          events: [
            {
              msk: {
                arn: mskArn,
                topic: topic,
              },
            },
          ],
        },
      }

      awsCompileMSKEvents.compileMSKEvents()

      const iamRole =
        awsCompileMSKEvents.serverless.service.provider
          .compiledCloudFormationTemplate.Resources.IamRoleLambdaExecution

      const statements = iamRole.Properties.Policies[0].PolicyDocument.Statement

      const ec2Statement = statements.find(
        (s) =>
          s.Action &&
          s.Action.includes('ec2:CreateNetworkInterface') &&
          s.Action.includes('ec2:DescribeVpcs'),
      )
      expect(ec2Statement).toBeDefined()
      expect(ec2Statement.Resource).toBe('*')
    })

    it('should set DependsOn to IamRoleLambdaExecution', () => {
      awsCompileMSKEvents.serverless.service.functions = {
        first: {
          name: 'first',
          events: [
            {
              msk: {
                arn: mskArn,
                topic: topic,
              },
            },
          ],
        },
      }

      awsCompileMSKEvents.compileMSKEvents()

      const resources =
        awsCompileMSKEvents.serverless.service.provider
          .compiledCloudFormationTemplate.Resources

      const eventSourceMappings = Object.entries(resources).filter(
        ([, r]) => r.Type === 'AWS::Lambda::EventSourceMapping',
      )

      expect(eventSourceMappings.length).toBe(1)
      const [, esm] = eventSourceMappings[0]
      expect(esm.DependsOn).toContain('IamRoleLambdaExecution')
    })

    it('should support startingPositionTimestamp with AT_TIMESTAMP', () => {
      awsCompileMSKEvents.serverless.service.functions = {
        first: {
          name: 'first',
          events: [
            {
              msk: {
                arn: mskArn,
                topic: topic,
                startingPosition: 'AT_TIMESTAMP',
                startingPositionTimestamp: 123456789,
              },
            },
          ],
        },
      }

      awsCompileMSKEvents.compileMSKEvents()

      const resources =
        awsCompileMSKEvents.serverless.service.provider
          .compiledCloudFormationTemplate.Resources

      const eventSourceMappings = Object.entries(resources).filter(
        ([, r]) => r.Type === 'AWS::Lambda::EventSourceMapping',
      )

      expect(eventSourceMappings.length).toBe(1)
      const [, esm] = eventSourceMappings[0]
      expect(esm.Properties.StartingPosition).toBe('AT_TIMESTAMP')
      expect(esm.Properties.StartingPositionTimestamp).toBe(123456789)
    })

    it('should throw error when AT_TIMESTAMP without startingPositionTimestamp', () => {
      awsCompileMSKEvents.serverless.service.functions = {
        first: {
          name: 'first',
          events: [
            {
              msk: {
                arn: mskArn,
                topic: topic,
                startingPosition: 'AT_TIMESTAMP',
              },
            },
          ],
        },
      }

      expect(() => awsCompileMSKEvents.compileMSKEvents()).toThrow(
        /startingPositionTimestamp/,
      )
    })

    it('should not create resources when no msk events are given', () => {
      awsCompileMSKEvents.serverless.service.functions = {
        first: {
          name: 'first',
          events: [{ http: { method: 'get', path: '/' } }],
        },
      }

      awsCompileMSKEvents.compileMSKEvents()

      const resources =
        awsCompileMSKEvents.serverless.service.provider
          .compiledCloudFormationTemplate.Resources

      const eventSourceMappings = Object.entries(resources).filter(
        ([, r]) => r.Type === 'AWS::Lambda::EventSourceMapping',
      )

      expect(eventSourceMappings.length).toBe(0)
    })

    it('should not throw when other events are present', () => {
      awsCompileMSKEvents.serverless.service.functions = {
        first: {
          name: 'first',
          events: [{ schedule: 'rate(1 minute)' }],
        },
      }

      expect(() => awsCompileMSKEvents.compileMSKEvents()).not.toThrow()
    })

    it('should not modify IAM role when no msk events', () => {
      awsCompileMSKEvents.serverless.service.functions = {
        first: {
          name: 'first',
          events: [{ schedule: 'rate(1 minute)' }],
        },
      }

      awsCompileMSKEvents.compileMSKEvents()

      const iamRole =
        awsCompileMSKEvents.serverless.service.provider
          .compiledCloudFormationTemplate.Resources.IamRoleLambdaExecution

      const statements = iamRole.Properties.Policies[0].PolicyDocument.Statement

      expect(statements.length).toBe(0)
    })

    it('should not add MSK statements to the global role for functions with per-function IAM config', () => {
      const dedicatedArn =
        'arn:aws:kafka:us-east-1:111111111111:cluster/DedicatedCluster/b2b2b2b2b2b2b2b2b'

      awsCompileMSKEvents.serverless.service.functions = {
        first: {
          name: 'first',
          iam: { role: { statements: [] } },
          events: [
            {
              msk: {
                arn: dedicatedArn,
                topic,
              },
            },
          ],
        },
        second: {
          name: 'second',
          events: [
            {
              msk: {
                arn: mskArn,
                topic,
              },
            },
          ],
        },
      }

      awsCompileMSKEvents.compileMSKEvents()

      const resources =
        awsCompileMSKEvents.serverless.service.provider
          .compiledCloudFormationTemplate.Resources

      const eventSourceMappings = Object.entries(resources).filter(
        ([, r]) => r.Type === 'AWS::Lambda::EventSourceMapping',
      )
      // both functions still get their EventSourceMapping resources
      expect(eventSourceMappings.length).toBe(2)

      const iamRole = resources.IamRoleLambdaExecution
      const statements = iamRole.Properties.Policies[0].PolicyDocument.Statement
      const allResources = statements.flatMap((s) => s.Resource || [])

      // 'first' uses a dedicated per-function role: its MSK cluster ARN must
      // not leak into the shared role's policy
      expect(allResources).not.toContain(dedicatedArn)
      // 'second' has no per-function IAM config: it still shares the global role
      expect(allResources).toContain(mskArn)
    })
  })

  describe('provisionedPollers', () => {
    const baseMskEvent = {
      arn: 'arn:aws:kafka:us-east-1:111111111111:cluster/my-cluster/abc-123',
      topic: 'my-topic',
    }

    const compileWithMskEvent = (extra) => {
      awsCompileMSKEvents.serverless.service.functions = {
        first: { events: [{ msk: { ...baseMskEvent, ...extra } }] },
      }
      awsCompileMSKEvents.compileMSKEvents()
      const resources =
        awsCompileMSKEvents.serverless.service.provider
          .compiledCloudFormationTemplate.Resources
      return Object.values(resources).find(
        (r) => r.Type === 'AWS::Lambda::EventSourceMapping',
      )
    }

    it('maps min/max/group to ProvisionedPollerConfig', () => {
      const esm = compileWithMskEvent({
        provisionedPollers: { min: 1, max: 100, group: 'shared-epu' },
      })
      expect(esm.Properties.ProvisionedPollerConfig).toEqual({
        MinimumPollers: 1,
        MaximumPollers: 100,
        PollerGroupName: 'shared-epu',
      })
    })

    it('compiles false to an empty ProvisionedPollerConfig', () => {
      const esm = compileWithMskEvent({ provisionedPollers: false })
      expect(esm.Properties.ProvisionedPollerConfig).toEqual({})
    })

    it('emits nothing when the key is absent', () => {
      const esm = compileWithMskEvent({})
      expect(esm.Properties.ProvisionedPollerConfig).toBeUndefined()
    })

    it('never emits an empty poller group name', () => {
      const esm = compileWithMskEvent({
        provisionedPollers: { min: 1, max: 100, group: '' },
      })
      expect(esm.Properties.ProvisionedPollerConfig).toEqual({
        MinimumPollers: 1,
        MaximumPollers: 100,
      })
    })

    it('throws when min > max', () => {
      expect(() =>
        compileWithMskEvent({ provisionedPollers: { min: 100, max: 5 } }),
      ).toThrow(/greater than "max"/)
    })
  })

  describe('functionResponseType', () => {
    const compileWithMskEvent = (extra) => {
      awsCompileMSKEvents.serverless.service.functions = {
        first: {
          events: [
            {
              msk: {
                arn: 'arn:aws:kafka:us-east-1:111111111111:cluster/my-cluster/abc-123',
                topic: 'my-topic',
                ...extra,
              },
            },
          ],
        },
      }
      awsCompileMSKEvents.compileMSKEvents()
      const resources =
        awsCompileMSKEvents.serverless.service.provider
          .compiledCloudFormationTemplate.Resources
      return Object.values(resources).find(
        (r) => r.Type === 'AWS::Lambda::EventSourceMapping',
      )
    }

    it('maps functionResponseType to FunctionResponseTypes in provisioned mode', () => {
      const esm = compileWithMskEvent({
        functionResponseType: 'ReportBatchItemFailures',
        provisionedPollers: { min: 1 },
      })
      expect(esm.Properties.FunctionResponseTypes).toEqual([
        'ReportBatchItemFailures',
      ])
    })

    it('accepts provisionedPollers with only max', () => {
      const esm = compileWithMskEvent({
        functionResponseType: 'ReportBatchItemFailures',
        provisionedPollers: { max: 10 },
      })
      expect(esm.Properties.FunctionResponseTypes).toEqual([
        'ReportBatchItemFailures',
      ])
    })

    it.each([
      ['unset', {}],
      ['false', { provisionedPollers: false }],
    ])(
      'rejects functionResponseType when provisionedPollers is %s',
      (_label, extra) => {
        expect(() =>
          compileWithMskEvent({
            functionResponseType: 'ReportBatchItemFailures',
            ...extra,
          }),
        ).toThrow(
          'The "msk" event of function "first" sets functionResponseType "ReportBatchItemFailures" without provisionedPollers.',
        )
      },
    )

    it('compiles false to an empty list, which turns the setting off', () => {
      const esm = compileWithMskEvent({ functionResponseType: false })
      expect(esm.Properties.FunctionResponseTypes).toEqual([])
    })

    it('compiles false next to provisionedPollers: false', () => {
      const esm = compileWithMskEvent({
        functionResponseType: false,
        provisionedPollers: false,
      })
      expect(esm.Properties.FunctionResponseTypes).toEqual([])
      expect(esm.Properties.ProvisionedPollerConfig).toEqual({})
    })

    it('emits nothing when the key is absent', () => {
      const esm = compileWithMskEvent({})
      expect(esm.Properties).not.toHaveProperty('FunctionResponseTypes')
    })

    it('combines with provisionedPollers', () => {
      const esm = compileWithMskEvent({
        functionResponseType: 'ReportBatchItemFailures',
        provisionedPollers: { min: 1, max: 100 },
      })
      expect(esm.Properties.FunctionResponseTypes).toEqual([
        'ReportBatchItemFailures',
      ])
      expect(esm.Properties.ProvisionedPollerConfig).toEqual({
        MinimumPollers: 1,
        MaximumPollers: 100,
      })
    })
  })

  describe('destinations', () => {
    const compileWithMskEvent = (extra) => {
      awsCompileMSKEvents.serverless.service.functions = {
        first: {
          events: [
            {
              msk: {
                arn: 'arn:aws:kafka:us-east-1:111111111111:cluster/my-cluster/abc-123',
                topic: 'my-topic',
                ...extra,
              },
            },
          ],
        },
      }
      awsCompileMSKEvents.compileMSKEvents()
      const resources =
        awsCompileMSKEvents.serverless.service.provider
          .compiledCloudFormationTemplate.Resources
      return {
        esm: Object.values(resources).find(
          (r) => r.Type === 'AWS::Lambda::EventSourceMapping',
        ),
        statements:
          resources.IamRoleLambdaExecution.Properties.Policies[0].PolicyDocument
            .Statement,
      }
    }

    it.each([
      ['SQS', 'arn:aws:sqs:us-east-1:111111111111:failed'],
      ['SNS', 'arn:aws:sns:us-east-1:111111111111:failed'],
      ['S3', 'arn:aws:s3:::failed-records'],
    ])(
      'sets an %s destination without provisioned pollers',
      (_name, onFailure) => {
        const { esm } = compileWithMskEvent({ destinations: { onFailure } })
        expect(esm.Properties.DestinationConfig).toEqual({
          OnFailure: { Destination: onFailure },
        })
      },
    )

    it('takes the object form with an intrinsic and a type', () => {
      const arn = { 'Fn::GetAtt': ['FailedQueue', 'Arn'] }
      const { esm, statements } = compileWithMskEvent({
        destinations: { onFailure: { arn, type: 'SQS' } },
      })
      expect(esm.Properties.DestinationConfig).toEqual({
        OnFailure: { Destination: arn },
      })
      expect(statements).toContainEqual({
        Effect: 'Allow',
        Action: ['sqs:ListQueues', 'sqs:SendMessage'],
        Resource: [arn],
      })
    })

    it('sets a kafka:// destination in provisioned mode', () => {
      const { esm } = compileWithMskEvent({
        provisionedPollers: { min: 1 },
        destinations: { onFailure: 'kafka://my-topic-dlt' },
      })
      expect(esm.Properties.DestinationConfig).toEqual({
        OnFailure: { Destination: 'kafka://my-topic-dlt' },
      })
    })

    it('refuses a kafka:// destination without provisioned pollers', () => {
      expect(() =>
        compileWithMskEvent({
          destinations: { onFailure: 'kafka://my-topic-dlt' },
        }),
      ).toThrow(
        expect.objectContaining({
          code: 'EVENT_ON_FAILURE_KAFKA_DESTINATION_NEEDS_PROVISIONED_POLLERS',
        }),
      )
      expect(() =>
        compileWithMskEvent({
          provisionedPollers: false,
          destinations: { onFailure: 'kafka://my-topic-dlt' },
        }),
      ).toThrow(
        expect.objectContaining({
          code: 'EVENT_ON_FAILURE_KAFKA_DESTINATION_NEEDS_PROVISIONED_POLLERS',
        }),
      )
    })

    it('refuses the source topic as a kafka:// destination', () => {
      expect(() =>
        compileWithMskEvent({
          provisionedPollers: { min: 1 },
          destinations: { onFailure: 'kafka://my-topic' },
        }),
      ).toThrow(
        expect.objectContaining({
          code: 'EVENT_ON_FAILURE_KAFKA_DESTINATION_IS_SOURCE',
        }),
      )
    })

    it('refuses a destination that is not a queue, topic or bucket', () => {
      expect(() =>
        compileWithMskEvent({
          destinations: {
            onFailure: 'arn:aws:lambda:us-east-1:111111111111:function:x',
          },
        }),
      ).toThrow(
        expect.objectContaining({
          code: 'FUNCTION_MSK_DESTINATION_TYPE_UNSUPPORTED',
        }),
      )
    })

    it('emits nothing when the key is absent', () => {
      const { esm } = compileWithMskEvent({})
      expect(esm.Properties.DestinationConfig).toBeUndefined()
    })

    it.each([
      ['SASL/SCRAM', { saslScram512: saslScram512Arn }],
      ['IAM authentication', {}],
    ])('adds the %s statements to the shared role', (_name, extra) => {
      const event = {
        arn: 'arn:aws:kafka:us-east-1:111111111111:cluster/my-cluster/abc-123',
        topic: 'my-topic',
        ...extra,
      }
      const { statements } = compileWithMskEvent(extra)
      expect(statements).toEqual(
        buildMskStatements({
          functionName: 'first',
          functionObject: { events: [{ msk: event }] },
        }),
      )
    })
  })
})

describe('msk config validation through configSchemaHandler', () => {
  // The first validation compiles the whole config schema into an empty cache
  // directory, which can take longer than Jest's 5 s default on slower runners.
  jest.setTimeout(30_000)

  let schemaCacheDir
  let previousSchemaCacheBaseDir

  beforeAll(() => {
    schemaCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sls-schema-cache-'))
    previousSchemaCacheBaseDir = process.env.SLS_SCHEMA_CACHE_BASE_DIR
    process.env.SLS_SCHEMA_CACHE_BASE_DIR = schemaCacheDir
  })

  afterAll(() => {
    if (previousSchemaCacheBaseDir === undefined) {
      delete process.env.SLS_SCHEMA_CACHE_BASE_DIR
    } else {
      process.env.SLS_SCHEMA_CACHE_BASE_DIR = previousSchemaCacheBaseDir
    }
    fs.rmSync(schemaCacheDir, { recursive: true, force: true })
  })

  // The messages the handler reports; [] when the config is valid.
  const validationMessages = async (extra) => {
    const configurationInput = {
      service: 'orders',
      configValidationMode: 'error',
      provider: { name: 'aws', region: 'us-east-1' },
      functions: {
        worker: {
          handler: 'index.handler',
          events: [
            {
              msk: {
                arn: 'arn:aws:kafka:us-east-1:111111111111:cluster/my-cluster/abc-123',
                topic: 'orders',
                ...extra,
              },
            },
          ],
        },
      },
    }
    const serverless = new Serverless({
      commands: [],
      options: {},
      servicePath: process.cwd(),
      serviceConfigFileName: 'serverless.yml',
      service: configurationInput,
    })
    serverless.credentialProviders = { aws: { getCredentials: jest.fn() } }
    serverless.service.loadServiceFileParam()
    serverless.setProvider(
      'aws',
      new AwsProvider(serverless, { stage: 'dev', region: 'us-east-1' }),
    )
    new AwsCompileMSKEvents(serverless)
    const handleErrorMessages = jest.spyOn(
      serverless.configSchemaHandler,
      'handleErrorMessages',
    )
    try {
      await serverless.configSchemaHandler.validateConfig(configurationInput)
    } catch (error) {
      if (error.code !== 'INVALID_NON_SCHEMA_COMPLIANT_CONFIGURATION') {
        throw error
      }
    }
    return handleErrorMessages.mock.calls.flatMap(([messages]) => messages)
  }

  it.each(['ReportBatchItemFailures', false])(
    'accepts functionResponseType %s',
    async (functionResponseType) => {
      expect(await validationMessages({ functionResponseType })).toEqual([])
    },
  )

  it.each(['arn:aws:sqs:us-east-1:111111111111:failed', 'kafka://orders-dlt'])(
    'accepts destinations.onFailure %s',
    async (onFailure) => {
      expect(
        await validationMessages({
          provisionedPollers: { min: 1 },
          destinations: { onFailure },
        }),
      ).toEqual([])
    },
  )

  it('rejects destinations without onFailure', async () => {
    expect(await validationMessages({ destinations: {} })).not.toEqual([])
  })

  it('rejects an unknown functionResponseType', async () => {
    expect(
      await validationMessages({ functionResponseType: 'ReportAll' }),
    ).toEqual([
      "at 'functions.worker.events.0.msk.functionResponseType': must be equal to one of the allowed values",
    ])
  })
})
