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
  },
  progress: { get: jest.fn() },
  style: { aside: jest.fn() },
  writeText: jest.fn(),
  ServerlessError: class ServerlessError extends Error {},
  ServerlessErrorCodes: { INVALID_CONFIG: 'INVALID_CONFIG' },
  addProxyToAwsClient: jest.fn((client) => client),
  stringToSafeColor: jest.fn((str) => str),
  getPluginWriters: jest.fn(() => ({})),
  getPluginConstructors: jest.fn(() => ({})),
  write: jest.fn(),
}))

// Import after mocking
const { default: AwsCompileKafkaEvents } =
  await import('../../../../../../../../lib/plugins/aws/package/compile/events/kafka.js')
const { default: AwsProvider } =
  await import('../../../../../../../../lib/plugins/aws/provider.js')
const { default: Serverless } =
  await import('../../../../../../../../lib/serverless.js')

describe('AwsCompileKafkaEvents', () => {
  let serverless
  let awsCompileKafkaEvents

  const saslScram256AuthArn =
    'arn:aws:secretsmanager:us-east-1:01234567890:secret:SaslScram256Auth'
  const topic = 'TestingTopic'
  const bootstrapServers = ['abc.xyz:9092']

  beforeEach(() => {
    serverless = new Serverless({ commands: [], options: {} })
    serverless.credentialProviders = {
      aws: { getCredentials: jest.fn() },
    }
    const options = { region: 'us-east-1' }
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
    awsCompileKafkaEvents = new AwsCompileKafkaEvents(serverless)
  })

  describe('#constructor()', () => {
    it('should set the provider variable to an instance of AwsProvider', () => {
      expect(awsCompileKafkaEvents.provider).toBeInstanceOf(AwsProvider)
    })
  })

  describe('#compileKafkaEvents()', () => {
    it('should create EventSourceMapping resource with minimal configuration', () => {
      awsCompileKafkaEvents.serverless.service.functions = {
        first: {
          events: [
            {
              kafka: {
                topic,
                bootstrapServers,
                accessConfigurations: {
                  saslScram256Auth: [saslScram256AuthArn],
                },
              },
            },
          ],
        },
      }

      awsCompileKafkaEvents.compileKafkaEvents()

      const resources =
        awsCompileKafkaEvents.serverless.service.provider
          .compiledCloudFormationTemplate.Resources

      const eventSourceMappings = Object.entries(resources).filter(
        ([, r]) => r.Type === 'AWS::Lambda::EventSourceMapping',
      )

      expect(eventSourceMappings).toHaveLength(1)
      const [, mapping] = eventSourceMappings[0]
      expect(mapping.Properties.SelfManagedEventSource).toEqual({
        Endpoints: {
          KafkaBootstrapServers: bootstrapServers,
        },
      })
      expect(mapping.Properties.Topics).toEqual([topic])
      expect(mapping.Properties.SourceAccessConfigurations).toContainEqual({
        Type: 'SASL_SCRAM_256_AUTH',
        URI: saslScram256AuthArn,
      })
    })

    it('should create EventSourceMapping resource with all parameters', () => {
      awsCompileKafkaEvents.serverless.service.functions = {
        first: {
          events: [
            {
              kafka: {
                topic,
                bootstrapServers,
                accessConfigurations: {
                  saslScram256Auth: [saslScram256AuthArn],
                },
                batchSize: 5000,
                maximumBatchingWindow: 20,
                enabled: false,
                startingPosition: 'LATEST',
                filterPatterns: [{ eventName: 'INSERT' }],
              },
            },
          ],
        },
      }

      awsCompileKafkaEvents.compileKafkaEvents()

      const resources =
        awsCompileKafkaEvents.serverless.service.provider
          .compiledCloudFormationTemplate.Resources

      const eventSourceMappings = Object.entries(resources).filter(
        ([, r]) => r.Type === 'AWS::Lambda::EventSourceMapping',
      )

      expect(eventSourceMappings).toHaveLength(1)
      const [, mapping] = eventSourceMappings[0]
      expect(mapping.Properties.BatchSize).toBe(5000)
      expect(mapping.Properties.MaximumBatchingWindowInSeconds).toBe(20)
      expect(mapping.Properties.Enabled).toBe(false)
      expect(mapping.Properties.StartingPosition).toBe('LATEST')
      expect(mapping.Properties.FilterCriteria).toEqual({
        Filters: [{ Pattern: JSON.stringify({ eventName: 'INSERT' }) }],
      })
    })

    it('should support multiple access configuration types', () => {
      const clientCertificateTlsAuthArn =
        'arn:aws:secretsmanager:us-east-1:01234567890:secret:clientCertificateTlsAuth'

      awsCompileKafkaEvents.serverless.service.functions = {
        first: {
          events: [
            {
              kafka: {
                topic,
                bootstrapServers,
                accessConfigurations: {
                  saslScram256Auth: [saslScram256AuthArn],
                  clientCertificateTlsAuth: [clientCertificateTlsAuthArn],
                },
              },
            },
          ],
        },
      }

      awsCompileKafkaEvents.compileKafkaEvents()

      const resources =
        awsCompileKafkaEvents.serverless.service.provider
          .compiledCloudFormationTemplate.Resources

      const eventSourceMappings = Object.entries(resources).filter(
        ([, r]) => r.Type === 'AWS::Lambda::EventSourceMapping',
      )

      expect(eventSourceMappings).toHaveLength(1)
      const [, mapping] = eventSourceMappings[0]
      expect(mapping.Properties.SourceAccessConfigurations).toContainEqual({
        Type: 'SASL_SCRAM_256_AUTH',
        URI: saslScram256AuthArn,
      })
      expect(mapping.Properties.SourceAccessConfigurations).toContainEqual({
        Type: 'CLIENT_CERTIFICATE_TLS_AUTH',
        URI: clientCertificateTlsAuthArn,
      })
    })

    it('should add IAM statements for secretsmanager:GetSecretValue', () => {
      awsCompileKafkaEvents.serverless.service.functions = {
        first: {
          events: [
            {
              kafka: {
                topic,
                bootstrapServers,
                accessConfigurations: {
                  saslScram256Auth: [saslScram256AuthArn],
                },
              },
            },
          ],
        },
      }

      awsCompileKafkaEvents.compileKafkaEvents()

      const iamRole =
        awsCompileKafkaEvents.serverless.service.provider
          .compiledCloudFormationTemplate.Resources.IamRoleLambdaExecution

      const statements = iamRole.Properties.Policies[0].PolicyDocument.Statement
      const secretsStatement = statements.find((s) =>
        s.Action.includes('secretsmanager:GetSecretValue'),
      )

      expect(secretsStatement).toBeDefined()
      expect(secretsStatement.Resource).toContain(saslScram256AuthArn)
    })

    it('should add IAM statements for EC2 network interfaces when VPC configured', () => {
      awsCompileKafkaEvents.serverless.service.functions = {
        first: {
          events: [
            {
              kafka: {
                topic,
                bootstrapServers,
                accessConfigurations: {
                  saslScram256Auth: [saslScram256AuthArn],
                  vpcSubnet: ['subnet-1'],
                  vpcSecurityGroup: ['sg-1'],
                },
              },
            },
          ],
        },
      }

      awsCompileKafkaEvents.compileKafkaEvents()

      const iamRole =
        awsCompileKafkaEvents.serverless.service.provider
          .compiledCloudFormationTemplate.Resources.IamRoleLambdaExecution

      const statements = iamRole.Properties.Policies[0].PolicyDocument.Statement
      const ec2Statement = statements.find((s) =>
        s.Action.includes('ec2:CreateNetworkInterface'),
      )

      expect(ec2Statement).toBeDefined()
      expect(ec2Statement.Resource).toBe('*')
    })

    it('should support VPC configuration with subnets and security groups', () => {
      awsCompileKafkaEvents.serverless.service.functions = {
        first: {
          events: [
            {
              kafka: {
                topic,
                bootstrapServers,
                accessConfigurations: {
                  saslScram256Auth: [saslScram256AuthArn],
                  vpcSubnet: ['subnet-1', 'subnet-2'],
                  vpcSecurityGroup: ['sg-1'],
                },
              },
            },
          ],
        },
      }

      awsCompileKafkaEvents.compileKafkaEvents()

      const resources =
        awsCompileKafkaEvents.serverless.service.provider
          .compiledCloudFormationTemplate.Resources

      const eventSourceMappings = Object.entries(resources).filter(
        ([, r]) => r.Type === 'AWS::Lambda::EventSourceMapping',
      )

      expect(eventSourceMappings).toHaveLength(1)
      const [, mapping] = eventSourceMappings[0]
      expect(mapping.Properties.SourceAccessConfigurations).toContainEqual({
        Type: 'VPC_SUBNET',
        URI: 'subnet:subnet-1',
      })
      expect(mapping.Properties.SourceAccessConfigurations).toContainEqual({
        Type: 'VPC_SUBNET',
        URI: 'subnet:subnet-2',
      })
      expect(mapping.Properties.SourceAccessConfigurations).toContainEqual({
        Type: 'VPC_SECURITY_GROUP',
        URI: 'security_group:sg-1',
      })
    })

    it('should default startingPosition to TRIM_HORIZON', () => {
      awsCompileKafkaEvents.serverless.service.functions = {
        first: {
          events: [
            {
              kafka: {
                topic,
                bootstrapServers,
                accessConfigurations: {
                  saslScram256Auth: [saslScram256AuthArn],
                },
              },
            },
          ],
        },
      }

      awsCompileKafkaEvents.compileKafkaEvents()

      const resources =
        awsCompileKafkaEvents.serverless.service.provider
          .compiledCloudFormationTemplate.Resources

      const eventSourceMappings = Object.entries(resources).filter(
        ([, r]) => r.Type === 'AWS::Lambda::EventSourceMapping',
      )

      expect(eventSourceMappings).toHaveLength(1)
      const [, mapping] = eventSourceMappings[0]
      expect(mapping.Properties.StartingPosition).toBe('TRIM_HORIZON')
    })

    it('should not create resources when no kafka events are given', () => {
      awsCompileKafkaEvents.serverless.service.functions = {
        first: {
          events: [{ http: { method: 'get', path: '/' } }],
        },
      }

      awsCompileKafkaEvents.compileKafkaEvents()

      const resources =
        awsCompileKafkaEvents.serverless.service.provider
          .compiledCloudFormationTemplate.Resources

      const eventSourceMappings = Object.entries(resources).filter(
        ([, r]) => r.Type === 'AWS::Lambda::EventSourceMapping',
      )

      expect(eventSourceMappings).toHaveLength(0)
    })

    it('should not throw when other events are present', () => {
      awsCompileKafkaEvents.serverless.service.functions = {
        first: {
          events: [{ schedule: 'rate(1 minute)' }],
        },
      }

      expect(() => awsCompileKafkaEvents.compileKafkaEvents()).not.toThrow()
    })

    it('should add DependsOn for IamRoleLambdaExecution', () => {
      awsCompileKafkaEvents.serverless.service.functions = {
        first: {
          events: [
            {
              kafka: {
                topic,
                bootstrapServers,
                accessConfigurations: {
                  saslScram256Auth: [saslScram256AuthArn],
                },
              },
            },
          ],
        },
      }

      awsCompileKafkaEvents.compileKafkaEvents()

      const resources =
        awsCompileKafkaEvents.serverless.service.provider
          .compiledCloudFormationTemplate.Resources

      const eventSourceMappings = Object.entries(resources).filter(
        ([, r]) => r.Type === 'AWS::Lambda::EventSourceMapping',
      )

      expect(eventSourceMappings).toHaveLength(1)
      const [, mapping] = eventSourceMappings[0]
      expect(mapping.DependsOn).toContain('IamRoleLambdaExecution')
    })

    it('should throw error when VPC_SUBNET provided without VPC_SECURITY_GROUP', () => {
      awsCompileKafkaEvents.serverless.service.functions = {
        first: {
          events: [
            {
              kafka: {
                topic,
                bootstrapServers,
                accessConfigurations: {
                  saslScram256Auth: [saslScram256AuthArn],
                  vpcSubnet: ['subnet-1'],
                },
              },
            },
          ],
        },
      }

      expect(() => awsCompileKafkaEvents.compileKafkaEvents()).toThrow(
        /vpcSecurityGroup/,
      )
    })

    it('should throw error when VPC_SECURITY_GROUP provided without VPC_SUBNET', () => {
      awsCompileKafkaEvents.serverless.service.functions = {
        first: {
          events: [
            {
              kafka: {
                topic,
                bootstrapServers,
                accessConfigurations: {
                  saslScram256Auth: [saslScram256AuthArn],
                  vpcSecurityGroup: ['sg-1'],
                },
              },
            },
          ],
        },
      }

      expect(() => awsCompileKafkaEvents.compileKafkaEvents()).toThrow(
        /vpcSubnet/,
      )
    })

    it('should support SASL_SCRAM_512_AUTH access configuration', () => {
      const saslScram512AuthArn =
        'arn:aws:secretsmanager:us-east-1:01234567890:secret:SaslScram512Auth'

      awsCompileKafkaEvents.serverless.service.functions = {
        first: {
          events: [
            {
              kafka: {
                topic,
                bootstrapServers,
                accessConfigurations: {
                  saslScram512Auth: [saslScram512AuthArn],
                },
              },
            },
          ],
        },
      }

      awsCompileKafkaEvents.compileKafkaEvents()

      const resources =
        awsCompileKafkaEvents.serverless.service.provider
          .compiledCloudFormationTemplate.Resources

      const eventSourceMappings = Object.entries(resources).filter(
        ([, r]) => r.Type === 'AWS::Lambda::EventSourceMapping',
      )

      expect(eventSourceMappings).toHaveLength(1)
      const [, mapping] = eventSourceMappings[0]
      expect(mapping.Properties.SourceAccessConfigurations).toContainEqual({
        Type: 'SASL_SCRAM_512_AUTH',
        URI: saslScram512AuthArn,
      })
    })

    it('should support SERVER_ROOT_CA_CERTIFICATE access configuration', () => {
      const serverRootCaCertificateArn =
        'arn:aws:secretsmanager:us-east-1:01234567890:secret:ServerRootCaCert'

      awsCompileKafkaEvents.serverless.service.functions = {
        first: {
          events: [
            {
              kafka: {
                topic,
                bootstrapServers,
                accessConfigurations: {
                  saslScram256Auth: [saslScram256AuthArn],
                  serverRootCaCertificate: [serverRootCaCertificateArn],
                },
              },
            },
          ],
        },
      }

      awsCompileKafkaEvents.compileKafkaEvents()

      const resources =
        awsCompileKafkaEvents.serverless.service.provider
          .compiledCloudFormationTemplate.Resources

      const eventSourceMappings = Object.entries(resources).filter(
        ([, r]) => r.Type === 'AWS::Lambda::EventSourceMapping',
      )

      expect(eventSourceMappings).toHaveLength(1)
      const [, mapping] = eventSourceMappings[0]
      expect(mapping.Properties.SourceAccessConfigurations).toContainEqual({
        Type: 'SERVER_ROOT_CA_CERTIFICATE',
        URI: serverRootCaCertificateArn,
      })
    })

    it('should support consumerGroupId configuration', () => {
      awsCompileKafkaEvents.serverless.service.functions = {
        first: {
          events: [
            {
              kafka: {
                topic,
                bootstrapServers,
                accessConfigurations: {
                  saslScram256Auth: [saslScram256AuthArn],
                },
                consumerGroupId: 'my-consumer-group',
              },
            },
          ],
        },
      }

      awsCompileKafkaEvents.compileKafkaEvents()

      const resources =
        awsCompileKafkaEvents.serverless.service.provider
          .compiledCloudFormationTemplate.Resources

      const eventSourceMappings = Object.entries(resources).filter(
        ([, r]) => r.Type === 'AWS::Lambda::EventSourceMapping',
      )

      expect(eventSourceMappings).toHaveLength(1)
      const [, mapping] = eventSourceMappings[0]
      expect(
        mapping.Properties.SelfManagedKafkaEventSourceConfig.ConsumerGroupId,
      ).toBe('my-consumer-group')
    })

    it('should support multiple VPC subnets', () => {
      awsCompileKafkaEvents.serverless.service.functions = {
        first: {
          events: [
            {
              kafka: {
                topic,
                bootstrapServers,
                accessConfigurations: {
                  saslScram256Auth: [saslScram256AuthArn],
                  vpcSubnet: ['subnet-1', 'subnet-2', 'subnet-3'],
                  vpcSecurityGroup: ['sg-1'],
                },
              },
            },
          ],
        },
      }

      awsCompileKafkaEvents.compileKafkaEvents()

      const resources =
        awsCompileKafkaEvents.serverless.service.provider
          .compiledCloudFormationTemplate.Resources

      const eventSourceMappings = Object.entries(resources).filter(
        ([, r]) => r.Type === 'AWS::Lambda::EventSourceMapping',
      )

      expect(eventSourceMappings).toHaveLength(1)
      const [, mapping] = eventSourceMappings[0]
      expect(mapping.Properties.SourceAccessConfigurations).toContainEqual({
        Type: 'VPC_SUBNET',
        URI: 'subnet:subnet-1',
      })
      expect(mapping.Properties.SourceAccessConfigurations).toContainEqual({
        Type: 'VPC_SUBNET',
        URI: 'subnet:subnet-2',
      })
      expect(mapping.Properties.SourceAccessConfigurations).toContainEqual({
        Type: 'VPC_SUBNET',
        URI: 'subnet:subnet-3',
      })
    })

    it('should not add kafka statements to the global role for functions with per-function IAM config', () => {
      const dedicatedSecretArn =
        'arn:aws:secretsmanager:us-east-1:01234567890:secret:DedicatedSaslAuth'

      awsCompileKafkaEvents.serverless.service.functions = {
        first: {
          iam: { role: { statements: [] } },
          events: [
            {
              kafka: {
                topic,
                bootstrapServers,
                accessConfigurations: {
                  saslScram256Auth: [dedicatedSecretArn],
                },
              },
            },
          ],
        },
        second: {
          events: [
            {
              kafka: {
                topic,
                bootstrapServers,
                accessConfigurations: {
                  saslScram256Auth: [saslScram256AuthArn],
                },
              },
            },
          ],
        },
      }

      awsCompileKafkaEvents.compileKafkaEvents()

      const resources =
        awsCompileKafkaEvents.serverless.service.provider
          .compiledCloudFormationTemplate.Resources

      const eventSourceMappings = Object.entries(resources).filter(
        ([, r]) => r.Type === 'AWS::Lambda::EventSourceMapping',
      )
      // both functions still get their EventSourceMapping resources
      expect(eventSourceMappings).toHaveLength(2)

      const statements =
        resources.IamRoleLambdaExecution.Properties.Policies[0].PolicyDocument
          .Statement
      const allResources = statements.flatMap((s) => s.Resource || [])

      // 'first' uses a dedicated per-function role: its secret ARN must not
      // leak into the shared role's policy
      expect(allResources).not.toContain(dedicatedSecretArn)
      // 'second' has no per-function IAM config: it still shares the global role
      expect(allResources).toContain(saslScram256AuthArn)
    })
  })

  describe('provisionedPollers', () => {
    const baseKafkaEvent = {
      accessConfigurations: {
        saslScram512Auth: [
          'arn:aws:secretsmanager:us-east-1:111111111111:secret:name',
        ],
      },
      bootstrapServers: ['broker1.example.com:9092'],
      topic: 'my-topic',
    }

    const compileWithKafkaEvent = (extra) => {
      awsCompileKafkaEvents.serverless.service.functions = {
        first: { events: [{ kafka: { ...baseKafkaEvent, ...extra } }] },
      }
      awsCompileKafkaEvents.compileKafkaEvents()
      const resources =
        awsCompileKafkaEvents.serverless.service.provider
          .compiledCloudFormationTemplate.Resources
      return Object.values(resources).find(
        (r) => r.Type === 'AWS::Lambda::EventSourceMapping',
      )
    }

    it('maps min/max/group to ProvisionedPollerConfig', () => {
      const esm = compileWithKafkaEvent({
        provisionedPollers: { min: 1, max: 100, group: 'shared-epu' },
      })
      expect(esm.Properties.ProvisionedPollerConfig).toEqual({
        MinimumPollers: 1,
        MaximumPollers: 100,
        PollerGroupName: 'shared-epu',
      })
    })

    it('compiles false to an empty ProvisionedPollerConfig', () => {
      const esm = compileWithKafkaEvent({ provisionedPollers: false })
      expect(esm.Properties.ProvisionedPollerConfig).toEqual({})
    })

    it('emits nothing when the key is absent', () => {
      const esm = compileWithKafkaEvent({})
      expect(esm.Properties.ProvisionedPollerConfig).toBeUndefined()
    })

    it('never emits an empty poller group name', () => {
      const esm = compileWithKafkaEvent({
        provisionedPollers: { min: 1, max: 100, group: '' },
      })
      expect(esm.Properties.ProvisionedPollerConfig).toEqual({
        MinimumPollers: 1,
        MaximumPollers: 100,
      })
    })

    it('throws when min > max', () => {
      expect(() =>
        compileWithKafkaEvent({ provisionedPollers: { min: 100, max: 5 } }),
      ).toThrow(/greater than "max"/)
    })
  })

  describe('functionResponseType', () => {
    const compileWithKafkaEvent = (extra) => {
      awsCompileKafkaEvents.serverless.service.functions = {
        first: {
          events: [
            {
              kafka: {
                accessConfigurations: {
                  saslScram512Auth: [
                    'arn:aws:secretsmanager:us-east-1:111111111111:secret:name',
                  ],
                },
                bootstrapServers: ['broker1.example.com:9092'],
                topic: 'my-topic',
                ...extra,
              },
            },
          ],
        },
      }
      awsCompileKafkaEvents.compileKafkaEvents()
      const resources =
        awsCompileKafkaEvents.serverless.service.provider
          .compiledCloudFormationTemplate.Resources
      return Object.values(resources).find(
        (r) => r.Type === 'AWS::Lambda::EventSourceMapping',
      )
    }

    it('maps functionResponseType to FunctionResponseTypes in provisioned mode', () => {
      const esm = compileWithKafkaEvent({
        functionResponseType: 'ReportBatchItemFailures',
        provisionedPollers: { min: 1 },
      })
      expect(esm.Properties.FunctionResponseTypes).toEqual([
        'ReportBatchItemFailures',
      ])
    })

    it('accepts provisionedPollers with only max', () => {
      const esm = compileWithKafkaEvent({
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
          compileWithKafkaEvent({
            functionResponseType: 'ReportBatchItemFailures',
            ...extra,
          }),
        ).toThrow(
          'The "kafka" event of function "first" sets functionResponseType "ReportBatchItemFailures" without provisionedPollers.',
        )
      },
    )

    it('compiles false to an empty list, which turns the setting off', () => {
      const esm = compileWithKafkaEvent({ functionResponseType: false })
      expect(esm.Properties.FunctionResponseTypes).toEqual([])
    })

    it('compiles false next to provisionedPollers: false', () => {
      const esm = compileWithKafkaEvent({
        functionResponseType: false,
        provisionedPollers: false,
      })
      expect(esm.Properties.FunctionResponseTypes).toEqual([])
      expect(esm.Properties.ProvisionedPollerConfig).toEqual({})
    })

    it('emits nothing when the key is absent', () => {
      const esm = compileWithKafkaEvent({})
      expect(esm.Properties).not.toHaveProperty('FunctionResponseTypes')
    })

    it('combines with provisionedPollers', () => {
      const esm = compileWithKafkaEvent({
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

  describe('consumptionMode', () => {
    const baseKafkaEvent = {
      accessConfigurations: {
        saslScram512Auth: [
          'arn:aws:secretsmanager:us-east-1:111111111111:secret:name',
        ],
      },
      bootstrapServers: ['broker1.example.com:9092'],
      topic: 'orders',
    }

    const compileFunctions = (functions) => {
      awsCompileKafkaEvents.serverless.service.functions = functions
      awsCompileKafkaEvents.compileKafkaEvents()
      return Object.values(
        awsCompileKafkaEvents.serverless.service.provider
          .compiledCloudFormationTemplate.Resources,
      ).filter((r) => r.Type === 'AWS::Lambda::EventSourceMapping')
    }

    const compileWithKafkaEvent = (extra) =>
      compileFunctions({
        worker: { events: [{ kafka: { ...baseKafkaEvent, ...extra } }] },
      })[0]

    const compileError = (fn) => {
      try {
        fn()
      } catch (error) {
        return error
      }
      throw new Error('expected the compile to throw')
    }

    it('compiles queue to ConsumptionMode Queue without a starting position', () => {
      const esm = compileWithKafkaEvent({ consumptionMode: 'queue' })
      expect(esm.Properties.SelfManagedKafkaEventSourceConfig).toEqual({
        ConsumptionMode: 'Queue',
      })
      expect(esm.Properties).not.toHaveProperty('StartingPosition')
      expect(esm.Properties).not.toHaveProperty('StartingPositionTimestamp')
    })

    it.each(['QUEUE', 'Queue', 'qUeUe'])('accepts %s in any case', (value) => {
      const esm = compileWithKafkaEvent({ consumptionMode: value })
      expect(
        esm.Properties.SelfManagedKafkaEventSourceConfig.ConsumptionMode,
      ).toBe('Queue')
      expect(esm.Properties).not.toHaveProperty('StartingPosition')
    })

    it('compiles an explicit stream exactly like an unset mode', () => {
      // Stream is Lambda's default, so writing it out must not change a
      // deployed mapping, with or without a consumer group ID (Lambda refuses
      // updates that carry ConsumerGroupId)
      for (const extra of [{}, { consumerGroupId: 'orders-stream' }]) {
        const unset = compileWithKafkaEvent({
          startingPosition: 'LATEST',
          ...extra,
        })
        const stream = compileWithKafkaEvent({
          consumptionMode: 'Stream',
          startingPosition: 'LATEST',
          ...extra,
        })
        expect(stream).toEqual(unset)
      }
    })

    it('leaves the mapping unchanged when consumptionMode is not set', () => {
      const esm = compileWithKafkaEvent({})
      expect(esm.Properties).toEqual({
        FunctionName: { 'Fn::GetAtt': ['WorkerLambdaFunction', 'Arn'] },
        StartingPosition: 'TRIM_HORIZON',
        SelfManagedEventSource: {
          Endpoints: { KafkaBootstrapServers: ['broker1.example.com:9092'] },
        },
        Topics: ['orders'],
        SourceAccessConfigurations: [
          {
            Type: 'SASL_SCRAM_512_AUTH',
            URI: 'arn:aws:secretsmanager:us-east-1:111111111111:secret:name',
          },
        ],
      })
    })

    it('keeps consumerGroupId next to the mode, naming the share group', () => {
      const esm = compileWithKafkaEvent({
        consumptionMode: 'queue',
        consumerGroupId: 'orders-queue',
      })
      expect(esm.Properties.SelfManagedKafkaEventSourceConfig).toEqual({
        ConsumerGroupId: 'orders-queue',
        ConsumptionMode: 'Queue',
      })
    })

    it('does not change the logical ID', () => {
      compileWithKafkaEvent({ consumptionMode: 'queue' })
      expect(
        Object.keys(
          awsCompileKafkaEvents.serverless.service.provider
            .compiledCloudFormationTemplate.Resources,
        ),
      ).toContain('WorkerEventSourceMappingKafkaOrders')
    })

    it.each([
      [{ startingPosition: 'LATEST' }, '"startingPosition"', 'this key'],
      [
        { startingPosition: 'AT_TIMESTAMP', startingPositionTimestamp: 1 },
        '"startingPosition", "startingPositionTimestamp"',
        'these keys',
      ],
      [{ maximumBatchingWindow: 0 }, '"maximumBatchingWindow"', 'this key'],
      [{ maximumBatchingWindow: 5 }, '"maximumBatchingWindow"', 'this key'],
    ])('rejects queue mode with %j', (extra, keys, which) => {
      const error = compileError(() =>
        compileWithKafkaEvent({ consumptionMode: 'queue', ...extra }),
      )
      expect(error.code).toBe('FUNCTION_KAFKA_QUEUE_MODE_UNSUPPORTED_OPTION')
      expect(error.message).toBe(
        `The "kafka" event of function "worker" sets consumptionMode "queue" with ${keys}. Lambda reads a topic in queue mode from the share group's position, with no batching window, so remove ${which} from the event.`,
      )
    })

    it.each([
      ['queues', '"queues"'],
      [{ Ref: 'Mode' }, '{"Ref":"Mode"}'],
    ])('rejects consumptionMode %j', (value, shown) => {
      const error = compileError(() =>
        compileWithKafkaEvent({ consumptionMode: value }),
      )
      expect(error.code).toBe('FUNCTION_KAFKA_CONSUMPTION_MODE_INVALID')
      expect(error.message).toBe(
        `The "kafka" event of function "worker" has consumptionMode ${shown}. Use "stream" or "queue".`,
      )
    })

    it('rejects one poller group shared by queue and stream events', () => {
      const error = compileError(() =>
        compileFunctions({
          a: {
            events: [
              {
                kafka: {
                  ...baseKafkaEvent,
                  consumptionMode: 'queue',
                  provisionedPollers: { min: 1, group: 'orders' },
                },
              },
            ],
          },
          b: {
            events: [
              {
                kafka: {
                  ...baseKafkaEvent,
                  topic: 'payments',
                  provisionedPollers: { min: 1, group: 'orders' },
                },
              },
            ],
          },
        }),
      )
      expect(error.code).toBe('FUNCTION_KAFKA_POLLER_GROUP_MODE_MISMATCH')
      expect(error.message).toBe(
        'The "kafka" events of functions "a" and "b" share provisionedPollers.group "orders" but use different consumption modes. Lambda keeps queue-mode and stream-mode event source mappings in separate poller groups, so give each mode its own group name.',
      )
    })

    it('names one function once when its own events mix modes in a group', () => {
      const error = compileError(() =>
        compileFunctions({
          a: {
            events: [
              {
                kafka: {
                  ...baseKafkaEvent,
                  consumptionMode: 'queue',
                  provisionedPollers: { min: 1, group: 'orders' },
                },
              },
              {
                kafka: {
                  ...baseKafkaEvent,
                  topic: 'payments',
                  consumptionMode: 'stream',
                  provisionedPollers: { min: 1, group: 'orders' },
                },
              },
            ],
          },
        }),
      )
      expect(error.message).toMatch(
        /^The "kafka" events of function "a" share provisionedPollers.group "orders"/,
      )
    })

    it('reports an unknown mode before a poller group mismatch', () => {
      const error = compileError(() =>
        compileFunctions({
          a: {
            events: [
              {
                kafka: {
                  ...baseKafkaEvent,
                  consumptionMode: 'quue',
                  provisionedPollers: { min: 1, group: 'orders' },
                },
              },
              {
                kafka: {
                  ...baseKafkaEvent,
                  topic: 'payments',
                  consumptionMode: 'queue',
                  provisionedPollers: { min: 1, group: 'orders' },
                },
              },
            ],
          },
        }),
      )
      expect(error.code).toBe('FUNCTION_KAFKA_CONSUMPTION_MODE_INVALID')
    })

    it('accepts one poller group shared by events of the same mode', () => {
      const mappings = compileFunctions({
        a: {
          events: [
            {
              kafka: {
                ...baseKafkaEvent,
                consumptionMode: 'queue',
                provisionedPollers: { min: 1, group: 'orders' },
              },
            },
          ],
        },
        b: {
          events: [
            {
              kafka: {
                ...baseKafkaEvent,
                topic: 'payments',
                consumptionMode: 'QUEUE',
                provisionedPollers: { min: 1, group: 'orders' },
              },
            },
          ],
        },
      })
      expect(mappings).toHaveLength(2)
    })
  })

  describe('destinations', () => {
    const baseKafkaEvent = {
      accessConfigurations: {
        saslScram512Auth: [
          'arn:aws:secretsmanager:us-east-1:111111111111:secret:name',
        ],
      },
      bootstrapServers: ['broker1.example.com:9092'],
      topic: 'orders',
    }
    const queueArn = 'arn:aws:sqs:us-east-1:111111111111:orders-failed'

    const compile = (functionConfig) => {
      awsCompileKafkaEvents.serverless.service.functions = {
        worker: functionConfig,
      }
      awsCompileKafkaEvents.compileKafkaEvents()
      const { Resources } =
        awsCompileKafkaEvents.serverless.service.provider
          .compiledCloudFormationTemplate
      return {
        esm: Object.values(Resources).find(
          (r) => r.Type === 'AWS::Lambda::EventSourceMapping',
        ),
        statements:
          Resources.IamRoleLambdaExecution.Properties.Policies[0].PolicyDocument
            .Statement,
      }
    }

    it('compiles an SQS ARN to DestinationConfig and grants sqs:SendMessage', () => {
      const { esm, statements } = compile({
        events: [
          {
            kafka: {
              ...baseKafkaEvent,
              consumptionMode: 'queue',
              destinations: { onFailure: queueArn },
            },
          },
        ],
      })
      expect(esm.Properties.DestinationConfig).toEqual({
        OnFailure: { Destination: queueArn },
      })
      expect(statements).toContainEqual({
        Effect: 'Allow',
        Action: ['sqs:ListQueues', 'sqs:SendMessage'],
        Resource: [queueArn],
      })
    })

    it('compiles an intrinsic SNS destination and grants sns:Publish', () => {
      const arn = { Ref: 'FailuresTopic' }
      const { esm, statements } = compile({
        events: [
          {
            kafka: {
              ...baseKafkaEvent,
              destinations: { onFailure: { arn, type: 'sns' } },
            },
          },
        ],
      })
      expect(esm.Properties.DestinationConfig).toEqual({
        OnFailure: { Destination: arn },
      })
      expect(statements).toContainEqual({
        Effect: 'Allow',
        Action: ['sns:Publish'],
        Resource: [arn],
      })
    })

    it('compiles an S3 bucket ARN and grants s3:PutObject and s3:ListBucket', () => {
      const bucket = 'arn:aws:s3:::orders-failed'
      const { esm, statements } = compile({
        events: [
          { kafka: { ...baseKafkaEvent, destinations: { onFailure: bucket } } },
        ],
      })
      expect(esm.Properties.DestinationConfig).toEqual({
        OnFailure: { Destination: bucket },
      })
      expect(statements).toContainEqual({
        Effect: 'Allow',
        Action: ['s3:PutObject', 's3:ListBucket'],
        Resource: [bucket, `${bucket}/*`],
      })
    })

    it('compiles an intrinsic S3 destination with type s3', () => {
      const arn = { 'Fn::GetAtt': ['FailureBucket', 'Arn'] }
      const { statements } = compile({
        events: [
          {
            kafka: {
              ...baseKafkaEvent,
              destinations: { onFailure: { arn, type: 's3' } },
            },
          },
        ],
      })
      expect(statements).toContainEqual({
        Effect: 'Allow',
        Action: ['s3:PutObject', 's3:ListBucket'],
        Resource: [arn, { 'Fn::Join': ['', [arn, '/*']] }],
      })
    })

    it('compiles a Kafka topic destination in provisioned mode with no role statement', () => {
      const { esm, statements } = compile({
        events: [
          {
            kafka: {
              ...baseKafkaEvent,
              provisionedPollers: { max: 3 },
              destinations: { onFailure: 'kafka://orders-dlt' },
            },
          },
        ],
      })
      expect(esm.Properties.DestinationConfig).toEqual({
        OnFailure: { Destination: 'kafka://orders-dlt' },
      })
      expect(JSON.stringify(statements)).not.toMatch(/kafka-cluster|s3:|sqs:/)
    })

    it.each([
      [
        undefined,
        'EVENT_ON_FAILURE_KAFKA_DESTINATION_NEEDS_PROVISIONED_POLLERS',
      ],
      [false, 'EVENT_ON_FAILURE_KAFKA_DESTINATION_NEEDS_PROVISIONED_POLLERS'],
      [
        { group: 'g' },
        'EVENT_ON_FAILURE_KAFKA_DESTINATION_NEEDS_PROVISIONED_POLLERS',
      ],
    ])(
      'refuses a Kafka topic destination with provisionedPollers %j',
      (provisionedPollers, code) => {
        expect(() =>
          compile({
            events: [
              {
                kafka: {
                  ...baseKafkaEvent,
                  ...(provisionedPollers !== undefined && {
                    provisionedPollers,
                  }),
                  destinations: { onFailure: 'kafka://orders-dlt' },
                },
              },
            ],
          }),
        ).toThrow(expect.objectContaining({ code }))
      },
    )

    it('refuses the source topic as the Kafka topic destination', () => {
      expect(() =>
        compile({
          events: [
            {
              kafka: {
                ...baseKafkaEvent,
                provisionedPollers: { min: 1 },
                destinations: { onFailure: 'kafka://orders' },
              },
            },
          ],
        }),
      ).toThrow(
        expect.objectContaining({
          code: 'EVENT_ON_FAILURE_KAFKA_DESTINATION_IS_SOURCE',
        }),
      )
    })

    it.each(['kafka://dlt', 'kafka://.dlt', 'kafka://bad topic', 'kafka://'])(
      'refuses the malformed Kafka topic destination %s',
      (onFailure) => {
        expect(() =>
          compile({
            events: [
              {
                kafka: {
                  ...baseKafkaEvent,
                  provisionedPollers: { min: 1 },
                  destinations: { onFailure },
                },
              },
            ],
          }),
        ).toThrow(
          expect.objectContaining({
            code: 'EVENT_ON_FAILURE_DESTINATION_INVALID',
          }),
        )
      },
    )

    it('rejects a destination that is not an SQS queue, SNS topic, S3 bucket or Kafka topic', () => {
      expect(() =>
        compile({
          events: [
            {
              kafka: {
                ...baseKafkaEvent,
                destinations: {
                  onFailure: 'arn:aws:lambda:us-east-1:111111111111:function:f',
                },
              },
            },
          ],
        }),
      ).toThrow(
        expect.objectContaining({
          code: 'FUNCTION_KAFKA_DESTINATION_TYPE_UNSUPPORTED',
        }),
      )
    })

    it.each([
      [
        {},
        'The "kafka" event of function "worker" sets destinations without an onFailure destination. Set destinations.onFailure to an SQS queue, SNS topic or S3 bucket ARN.',
      ],
      [
        { onFailure: { arn: { 'Fn::GetAtt': ['Queue', 'Arn'] } } },
        'The "kafka" event of function "worker" sets destinations.onFailure.arn to a CloudFormation reference without a type. Add "type: sqs", "type: sns" or "type: s3".',
      ],
      [
        { onFailure: { type: 'sqs' } },
        'The "kafka" event of function "worker" sets destinations without an onFailure destination. Set destinations.onFailure to an SQS queue, SNS topic or S3 bucket ARN.',
      ],
      [
        { onFailure: { arn: 'kafka://failed-records', type: 's3' } },
        'The "kafka" event of function "worker" sets destinations.onFailure.arn to "kafka://failed-records". Write a Kafka topic destination as the string "kafka://<topic>"; the object form with arn and type takes ARNs only.',
      ],
      [
        { onFailure: { arn: 'kafka://failed-records' } },
        'The "kafka" event of function "worker" sets destinations.onFailure.arn to "kafka://failed-records". Write a Kafka topic destination as the string "kafka://<topic>"; the object form with arn and type takes ARNs only.',
      ],
    ])('explains a malformed destinations %j', (destinations, message) => {
      expect(() =>
        compile({ events: [{ kafka: { ...baseKafkaEvent, destinations } }] }),
      ).toThrow(
        expect.objectContaining({
          code: 'EVENT_ON_FAILURE_DESTINATION_INVALID',
          message,
        }),
      )
    })

    it('leaves the shared role alone for a function with a dedicated role', () => {
      const { esm, statements } = compile({
        iam: { role: { statements: [] } },
        events: [
          {
            kafka: { ...baseKafkaEvent, destinations: { onFailure: queueArn } },
          },
        ],
      })
      expect(esm.Properties.DestinationConfig).toBeDefined()
      expect(JSON.stringify(statements)).not.toContain('sqs:SendMessage')
    })
  })
})

describe('kafka config validation through configSchemaHandler', () => {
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
              kafka: {
                accessConfigurations: {
                  saslScram512Auth:
                    'arn:aws:secretsmanager:us-east-1:111111111111:secret:name',
                },
                bootstrapServers: ['broker1.example.com:9092'],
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
    new AwsCompileKafkaEvents(serverless)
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

  it.each(['queue', 'stream', 'QUEUE', 'Stream'])(
    'accepts consumptionMode %s',
    async (consumptionMode) => {
      expect(await validationMessages({ consumptionMode })).toEqual([])
    },
  )

  it('names the allowed modes for an unknown value', async () => {
    expect(await validationMessages({ consumptionMode: 'queues' })).toEqual([
      "at 'functions.worker.events.0.kafka.consumptionMode': must be equal to one of the allowed values [queue, stream]",
    ])
  })

  it('accepts functionResponseType ReportBatchItemFailures', async () => {
    expect(
      await validationMessages({
        functionResponseType: 'ReportBatchItemFailures',
      }),
    ).toEqual([])
  })

  it('accepts functionResponseType false', async () => {
    expect(await validationMessages({ functionResponseType: false })).toEqual(
      [],
    )
  })

  it('rejects an unknown functionResponseType', async () => {
    expect(
      await validationMessages({ functionResponseType: 'ReportAll' }),
    ).toEqual([
      "at 'functions.worker.events.0.kafka.functionResponseType': must be equal to one of the allowed values",
    ])
  })

  it('accepts an SQS on-failure destination', async () => {
    expect(
      await validationMessages({
        destinations: {
          onFailure: 'arn:aws:sqs:us-east-1:111111111111:orders-failed',
        },
      }),
    ).toEqual([])
  })

  it('rejects a destination type other than sns, sqs or s3', async () => {
    const messages = await validationMessages({
      destinations: {
        onFailure: {
          arn: 'arn:aws:events:us-east-1:111111111111:event-bus/b',
          type: 'eventBus',
        },
      },
    })
    expect(messages.join('\n')).toMatch(/destinations\.onFailure/)
  })
})
