import { jest } from '@jest/globals'
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import AwsDeployFunction from '../../../../../lib/plugins/aws/deploy-function.js'
import Serverless from '../../../../../lib/serverless.js'
import { fileURLToPath } from 'url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

describe('AwsDeployFunction', () => {
  let awsDeployFunction
  let serverless
  let options
  let pluginUtils
  let cryptoStub

  beforeEach(() => {
    serverless = new Serverless({
      commands: ['print'],
      options: {},
      serviceDir: null,
    })
    serverless.serviceDir = 'serviceDir'
    serverless.service = {
      package: {
        path: 'packagePath',
      },
      environment: {
        vars: {},
        stages: {
          dev: {
            vars: {},
            regions: {
              'us-east-1': {
                vars: {},
              },
            },
          },
        },
      },
      serviceObject: {},
      functions: {
        first: {
          handler: true,
        },
      },
      getFunction: jest.fn(),
      provider: {
        name: 'aws',
        stage: 'dev',
        region: 'us-east-1',
        remoteFunctionData: {},
      },
    }

    serverless.getProvider = jest.fn().mockReturnValue({
      getStage: jest.fn().mockReturnValue('dev'),
      getRegion: jest.fn().mockReturnValue('us-east-1'),
      request: jest.fn(),
      naming: {
        getFunctionArtifactName: jest.fn().mockReturnValue('first.zip'),
        getStackName: jest.fn().mockReturnValue('svc-dev'),
        getLambdaLogicalId: jest.fn(
          (name) => `${name[0].toUpperCase()}${name.slice(1)}LambdaFunction`,
        ),
      },
      resolveImageUriAndSha: jest.fn(),
      getCustomExecutionRole: jest.fn((functionObject) => {
        if (functionObject.role) return functionObject.role
        if (
          serverless.service.provider.iam &&
          serverless.service.provider.iam.role
        ) {
          return serverless.service.provider.iam.role
        }
        return null
      }),
      getAccountInfo: jest.fn(),
      isReferenceCodeStorageMode: jest.fn().mockReturnValue(false),
      getServerlessDeploymentBucketName: jest.fn(),
      getDeploymentPrefix: jest.fn(),
    })

    options = {
      stage: 'dev',
      region: 'us-east-1',
      function: 'first',
    }

    pluginUtils = {
      log: {
        notice: jest.fn(),
        debug: jest.fn(),
        success: jest.fn(),
        aside: jest.fn(),
        info: jest.fn(),
        warning: jest.fn(),
      },
      style: {
        aside: jest.fn((text) => text),
      },
      progress: {
        notice: jest.fn(),
      },
    }

    awsDeployFunction = new AwsDeployFunction(serverless, options, pluginUtils)
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  describe('#constructor()', () => {
    it('should have hooks', () => {
      expect(awsDeployFunction.hooks).not.toEqual({})
    })

    it('should set the provider variable', () => {
      expect(awsDeployFunction.provider).toBeDefined()
    })

    it('should set an empty options object if no options are given', () => {
      const awsDeployFunctionWithEmptyOptions = new AwsDeployFunction(
        serverless,
        undefined,
        pluginUtils,
      )
      expect(awsDeployFunctionWithEmptyOptions.options).toEqual({})
    })
  })

  describe('#checkIfFunctionExists()', () => {
    let getFunctionStub

    beforeEach(() => {
      awsDeployFunction.options.functionObj = { name: 'first' }
      serverless.service.getFunction.mockReturnValue({ name: 'first' })
      getFunctionStub = awsDeployFunction.provider.request.mockResolvedValue({
        func: { name: 'first' },
      })
    })

    it('should check if the function is deployed and save the result', async () => {
      await awsDeployFunction.checkIfFunctionExists()

      expect(getFunctionStub).toHaveBeenCalledTimes(1)
      expect(getFunctionStub).toHaveBeenCalledWith(
        'Lambda',
        'getFunction',
        { FunctionName: 'first' },
        { sdkVersion: 3 },
      )
      expect(serverless.service.provider.remoteFunctionData).toEqual({
        func: {
          name: 'first',
        },
      })
    })
  })

  describe('#checkCustomerManagedRuntimeSwitch()', () => {
    const aliasArn =
      'arn:aws:lambda:us-east-1:123456789012:runtime/companyphp8/alias/prod'
    const prepare = (remoteRuntime, value) => {
      awsDeployFunction.options.function = 'first'
      awsDeployFunction.options.functionObj = {
        name: 'first',
        runtime: 'custom',
      }
      awsDeployFunction.provider.getRuntime = jest.fn((r) => r)
      serverless.service.provider.remoteFunctionData = {
        Configuration: { Runtime: remoteRuntime },
      }
      serverless.service.getCustomerManagedRuntime = jest.fn(() => value)
    }

    it('refuses moving onto a runtime given as an intrinsic', () => {
      prepare('nodejs24.x', { Ref: 'RuntimeStable' })
      expect(() =>
        awsDeployFunction.checkCustomerManagedRuntimeSwitch(),
      ).toThrow(
        expect.objectContaining({
          code: 'DEPLOY_FUNCTION_CUSTOMER_MANAGED_RUNTIME_SWITCH',
        }),
      )
    })

    it.each([
      ['an alias ARN', 'nodejs24.x', aliasArn],
      [
        'a function already on a customer-managed runtime',
        'custom',
        { Ref: 'RuntimeStable' },
      ],
    ])('allows %s', (_, remoteRuntime, value) => {
      prepare(remoteRuntime, value)
      expect(() =>
        awsDeployFunction.checkCustomerManagedRuntimeSwitch(),
      ).not.toThrow()
    })

    it('runs in the initialize step, before any code is uploaded', async () => {
      awsDeployFunction.validate = jest.fn()
      awsDeployFunction.checkIfFunctionExists = jest.fn()
      awsDeployFunction.checkIfFunctionChangesBetweenImageAndHandler = jest.fn()
      awsDeployFunction.checkCustomerManagedRuntimeSwitch = jest.fn(() => {
        throw new Error('refused')
      })
      awsDeployFunction.deployFunction = jest.fn()

      await expect(
        awsDeployFunction.hooks['deploy:function:initialize'](),
      ).rejects.toThrow('refused')
      expect(awsDeployFunction.deployFunction).not.toHaveBeenCalled()
    })
  })

  describe('elasticIp placement', () => {
    beforeEach(() => {
      awsDeployFunction.validate = jest.fn()
      awsDeployFunction.checkIfFunctionExists = jest.fn()
      awsDeployFunction.deployFunction = jest.fn()
      awsDeployFunction.options.function = 'first'
      serverless.service.getFunction.mockImplementation(
        (name) => serverless.service.functions[name],
      )
    })

    it('refuses functions.<name>.vpc.elasticIp before anything is deployed', async () => {
      serverless.service.functions.first.vpc = {
        subnetIds: ['subnet-1'],
        securityGroupIds: ['sg-1'],
        elasticIp: true,
      }
      await expect(
        awsDeployFunction.hooks['deploy:function:initialize'](),
      ).rejects.toMatchObject({ code: 'ELASTIC_IP_NOT_FOR_FUNCTIONS' })
      expect(awsDeployFunction.checkIfFunctionExists).not.toHaveBeenCalled()
      expect(awsDeployFunction.deployFunction).not.toHaveBeenCalled()
    })

    it('refuses provider.vpc.elasticIp', async () => {
      serverless.service.provider.vpc = { elasticIp: false }
      await expect(
        awsDeployFunction.hooks['deploy:function:initialize'](),
      ).rejects.toMatchObject({ code: 'ELASTIC_IP_NOT_ON_PROVIDER_VPC' })
    })
  })

  describe('#checkFunctionTimeout()', () => {
    const prepare = (functionObj, providerTimeout) => {
      awsDeployFunction.options.function = 'first'
      awsDeployFunction.options.functionObj = { name: 'first', ...functionObj }
      serverless.service.provider.timeout = providerTimeout
    }

    it('refuses a timeout above 1800 seconds without a capacity provider', () => {
      prepare({ timeout: 3600 })
      expect(() => awsDeployFunction.checkFunctionTimeout()).toThrow(
        expect.objectContaining({ code: 'LAMBDA_INVALID_TIMEOUT' }),
      )
    })

    it('refuses an inherited provider.timeout above 1800 seconds', () => {
      prepare({}, 1801)
      expect(() => awsDeployFunction.checkFunctionTimeout()).toThrow(
        expect.objectContaining({
          code: 'LAMBDA_INVALID_TIMEOUT',
          message: expect.stringContaining('(from provider.timeout)'),
        }),
      )
    })

    it('allows 5400 seconds on a function deployed with a capacity provider', () => {
      prepare({ timeout: 5400, capacityProvider: 'default' })
      serverless.service.provider.remoteFunctionData = {
        Configuration: {
          CapacityProviderConfig: {
            LambdaManagedInstancesCapacityProviderConfig: {
              CapacityProviderArn: 'arn',
            },
          },
        },
      }
      expect(() => awsDeployFunction.checkFunctionTimeout()).not.toThrow()
    })

    it('refuses 5400 seconds when the deployed function has no capacity provider yet', () => {
      prepare({ timeout: 5400, capacityProvider: 'default' })
      serverless.service.provider.remoteFunctionData = { Configuration: {} }
      expect(() => awsDeployFunction.checkFunctionTimeout()).toThrow(
        expect.objectContaining({
          code: 'LAMBDA_INVALID_TIMEOUT',
          message:
            'Function "first" is deployed without a capacity provider, so its timeout of 5400 seconds exceeds the limit of 1800 seconds. Run "serverless deploy" to move it onto its capacity provider.',
        }),
      )
    })

    it('runs in the initialize step, before any code is uploaded', async () => {
      awsDeployFunction.validate = jest.fn()
      awsDeployFunction.checkIfFunctionExists = jest.fn()
      awsDeployFunction.checkIfFunctionChangesBetweenImageAndHandler = jest.fn()
      awsDeployFunction.checkCustomerManagedRuntimeSwitch = jest.fn()
      prepare({ timeout: 3600 })
      awsDeployFunction.deployFunction = jest.fn()

      await expect(
        awsDeployFunction.hooks['deploy:function:initialize'](),
      ).rejects.toMatchObject({ code: 'LAMBDA_INVALID_TIMEOUT' })
      expect(awsDeployFunction.deployFunction).not.toHaveBeenCalled()
    })
  })

  describe('#normalizeArnRole', () => {
    let getAccountInfoStub
    let getRoleStub

    beforeEach(() => {
      getAccountInfoStub =
        awsDeployFunction.provider.getAccountInfo.mockResolvedValue({
          accountId: '123456789012',
          partition: 'aws',
        })
      getRoleStub = awsDeployFunction.provider.request.mockResolvedValue({
        Arn: 'arn:aws:iam::123456789012:role/role_2',
      })

      serverless.service.resources = {
        Resources: {
          MyCustomRole: {
            Type: 'AWS::IAM::Role',
            Properties: {
              RoleName: 'role_123',
            },
          },
        },
      }
    })

    it('should return unmodified ARN if ARN was provided', async () => {
      const arn = 'arn:aws:iam::123456789012:role/role'
      const result = await awsDeployFunction.normalizeArnRole(arn)

      expect(getAccountInfoStub).not.toHaveBeenCalled()
      expect(result).toEqual(arn)
    })

    it('should return compiled ARN if role name was provided', async () => {
      const roleName = 'MyCustomRole'
      const result = await awsDeployFunction.normalizeArnRole(roleName)

      expect(getAccountInfoStub).toHaveBeenCalled()
      expect(result).toEqual('arn:aws:iam::123456789012:role/role_123')
    })

    it('should resolve Fn::ImportValue role ARN via CloudFormation exports', async () => {
      awsDeployFunction.provider.request.mockResolvedValueOnce({
        Exports: [
          {
            Name: 'unrelatedExport',
            Value: 'arn:aws:iam::123456789012:role/other',
          },
          {
            Name: 'myRoleArnReference',
            Value: 'arn:aws:iam::123456789012:role/role_imported',
          },
        ],
      })

      const result = await awsDeployFunction.normalizeArnRole({
        'Fn::ImportValue': 'myRoleArnReference',
      })

      expect(awsDeployFunction.provider.request).toHaveBeenCalledWith(
        'CloudFormation',
        'listExports',
        {},
      )
      expect(getAccountInfoStub).not.toHaveBeenCalled()
      expect(result).toEqual('arn:aws:iam::123456789012:role/role_imported')
    })

    it('should resolve Fn::GetAtt role ARN via IAM getRole', async () => {
      const result = await awsDeployFunction.normalizeArnRole({
        'Fn::GetAtt': ['MyCustomRole', 'Arn'],
      })

      expect(awsDeployFunction.provider.request).toHaveBeenCalledWith(
        'IAM',
        'getRole',
        { RoleName: 'MyCustomRole' },
      )
      expect(result).toEqual('arn:aws:iam::123456789012:role/role_2')
    })

    it('should throw a clear error for an unsupported role reference', async () => {
      await expect(
        awsDeployFunction.normalizeArnRole({ Ref: 'MyCustomRole' }),
      ).rejects.toMatchObject({ code: 'UNSUPPORTED_ROLE_REFERENCE' })
    })
  })

  describe('#deployFunction()', () => {
    let artifactFilePath
    let updateFunctionCodeStub
    let statSyncStub
    let readFileSyncStub

    beforeEach(() => {
      awsDeployFunction.packagePath = '/tmp/package'
      artifactFilePath = path.join(awsDeployFunction.packagePath, 'first.zip')

      awsDeployFunction.options.functionObj = { name: 'first' }

      updateFunctionCodeStub =
        awsDeployFunction.provider.request.mockResolvedValue()

      statSyncStub = jest.spyOn(fs, 'statSync').mockReturnValue({ size: 1024 })
      readFileSyncStub = jest
        .spyOn(fs, 'readFileSync')
        .mockReturnValue(Buffer.from('zip file content'))

      // Mock crypto using spyOn if possible, otherwise rely on logic or Mock crypto module
      // crypto.createHash().update().digest()
      const mockHash = {
        update: jest.fn().mockReturnThis(),
        digest: jest.fn().mockReturnValue('local-hash-zip-file'),
      }
      jest.spyOn(crypto, 'createHash').mockReturnValue(mockHash)

      serverless.service.provider.remoteFunctionData = {
        Configuration: {
          CodeSha256: 'remote-hash-zip-file',
        },
      }

      serverless.service.getFunction.mockReturnValue({
        name: 'first',
      })
    })

    // Helper to control hash output
    const setLocalHash = (hash) => {
      crypto.createHash.mockReturnValue({
        update: jest.fn().mockReturnThis(),
        digest: jest.fn().mockReturnValue(hash),
      })
    }

    it('should deploy the function if the hashes are different', async () => {
      setLocalHash('local-hash-zip-file')

      await awsDeployFunction.deployFunction()

      expect(updateFunctionCodeStub).toHaveBeenCalledTimes(1)
      expect(readFileSyncStub).toHaveBeenCalled()
      expect(updateFunctionCodeStub).toHaveBeenCalledWith(
        'Lambda',
        'updateFunctionCode',
        {
          FunctionName: 'first',
          ZipFile: Buffer.from('zip file content'),
        },
      )
      // Copy mode keeps the default v2 SDK path: no 4th options argument.
      expect(updateFunctionCodeStub.mock.calls[0]).toHaveLength(3)
    })

    it('should deploy the function if the hashes are same but the "force" option is used', async () => {
      awsDeployFunction.options.force = true
      setLocalHash('remote-hash-zip-file')

      await awsDeployFunction.deployFunction()

      expect(updateFunctionCodeStub).toHaveBeenCalledTimes(1)
      expect(readFileSyncStub).toHaveBeenCalled()
    })

    it('should resolve if the hashes are the same', async () => {
      setLocalHash('remote-hash-zip-file')

      await awsDeployFunction.deployFunction()

      expect(updateFunctionCodeStub).toHaveBeenCalledTimes(0)
      expect(readFileSyncStub).toHaveBeenCalledTimes(1)
    })

    describe('reference code storage mode', () => {
      beforeEach(() => {
        serverless.service.service = 'my-service'
        awsDeployFunction.provider.isReferenceCodeStorageMode = jest
          .fn()
          .mockReturnValue(true)
      })

      it('updates the function inline like copy mode, without an S3 upload', async () => {
        setLocalHash('local-hash-zip-file')

        const requestSpy = awsDeployFunction.provider.request

        await awsDeployFunction.deployFunction()

        const uploadCall = requestSpy.mock.calls.find(
          ([svc, m]) => svc === 'S3' && m === 'upload',
        )
        expect(uploadCall).toBeUndefined()

        const updateCall = requestSpy.mock.calls.find(
          ([svc, m]) => svc === 'Lambda' && m === 'updateFunctionCode',
        )
        expect(updateCall).toBeDefined()
        expect(updateCall[2]).toEqual({
          FunctionName: 'first',
          ZipFile: Buffer.from('zip file content'),
        })
        expect(updateCall[2].S3ObjectStorageMode).toBeUndefined()
        // No 4th options argument: the update stays on the default SDK path.
        expect(updateCall).toHaveLength(3)
      })
    })
  })

  describe('#updateFunctionConfiguration()', () => {
    let updateFunctionConfigurationStub
    // Environment.Variables of FirstLambdaFunction in the deployed template;
    // undefined = the template cannot be read (getTemplate rejects).
    let deployedTemplateVariables

    beforeEach(() => {
      // Mock the request method to capture updateFunctionConfiguration calls
      updateFunctionConfigurationStub = jest.fn()
      deployedTemplateVariables = undefined
      awsDeployFunction.provider.request = jest.fn(
        (service, method, params) => {
          if (method === 'updateFunctionConfiguration') {
            return (
              updateFunctionConfigurationStub(params) || Promise.resolve({})
            )
          }
          if (method === 'getFunction') {
            return Promise.resolve({
              Configuration: {
                State: 'Active',
                LastUpdateStatus: 'Successful',
              },
            })
          }
          if (method === 'getTemplate') {
            if (deployedTemplateVariables === undefined) {
              return Promise.reject(new Error('Stack svc-dev does not exist'))
            }
            return Promise.resolve({
              TemplateBody: JSON.stringify({
                Resources: {
                  FirstLambdaFunction: {
                    Type: 'AWS::Lambda::Function',
                    Properties: {
                      Environment: { Variables: deployedTemplateVariables },
                    },
                  },
                },
              }),
            })
          }
          // Default resolve for check changes
          if (method === 'updateFunctionCode') return Promise.resolve()
          if (method === 'getAccountInfo')
            return Promise.resolve({ partition: 'aws', accountId: '123' })
          return Promise.resolve({})
        },
      )
      awsDeployFunction.provider.getRuntime = jest.fn((r) => r)
      // Helper to set remote state
      awsDeployFunction.setRemoteConfig = (config) => {
        serverless.service.provider.remoteFunctionData.Configuration = config
      }
      // Initialize default remote config
      serverless.service.provider.remoteFunctionData = { Configuration: {} }
    })

    it('should update basic configuration (Memory, Timeout, Description, Handler, Role)', async () => {
      // "Before" state (Remote)
      awsDeployFunction.setRemoteConfig({
        MemorySize: 1024,
        Timeout: 6,
        Description: 'Old Description',
        Handler: 'old.handler',
        Role: 'arn:aws:iam::123:role/old-role',
      })

      // "After" state (Local)
      awsDeployFunction.options.functionObj = {
        name: 'first',
        memorySize: 2048,
        timeout: 10,
        description: 'New Description',
        handler: 'new.handler',
        role: 'arn:aws:iam::123:role/new-role',
      }

      await awsDeployFunction.updateFunctionConfiguration()

      expect(updateFunctionConfigurationStub).toHaveBeenCalledWith(
        expect.objectContaining({
          FunctionName: 'first',
          MemorySize: 2048,
          Timeout: 10,
          Description: 'New Description',
          Handler: 'new.handler',
          Role: 'arn:aws:iam::123:role/new-role',
        }),
      )
    })

    describe('customer-managed runtimes', () => {
      const aliasArn =
        'arn:aws:lambda:us-east-1:123456789012:runtime/companyphp8/alias/prod'
      const runtimeConfig = {
        RuntimeArn: 'arn:aws:lambda:us-east-1:123456789012:runtime/companyphp8',
        RuntimeAlias: 'prod',
      }
      // After Service.convertCustomerManagedRuntimes(), `runtime` reads
      // `custom` and the value is kept on the service
      const useValue = (value) => {
        awsDeployFunction.options.function = 'first'
        awsDeployFunction.options.functionObj = {
          name: 'first',
          runtime: 'custom',
          memorySize: 2048,
        }
        serverless.service.getCustomerManagedRuntime = jest.fn((name) =>
          name === 'first' ? value : undefined,
        )
      }
      const sentParams = () => updateFunctionConfigurationStub.mock.calls[0][0]
      // RuntimeConfig as AWS SDK v3 reads it; the v2 configuration drops it
      let deployedRuntimeConfig
      const updateOptions = () =>
        awsDeployFunction.provider.request.mock.calls.find(
          ([, method]) => method === 'updateFunctionConfiguration',
        )[3]

      beforeEach(() => {
        deployedRuntimeConfig = undefined
        const request = awsDeployFunction.provider.request
        awsDeployFunction.provider.request = jest.fn(
          (service, method, params, options) =>
            method === 'getFunctionConfiguration' && options?.sdkVersion === 3
              ? Promise.resolve({ RuntimeConfig: deployedRuntimeConfig })
              : request(service, method, params, options),
        )
      })

      it('sends nothing for the runtime when the function already uses the alias', async () => {
        awsDeployFunction.setRemoteConfig({
          Runtime: 'custom',
          MemorySize: 1024,
        })
        deployedRuntimeConfig = runtimeConfig
        useValue(aliasArn)

        await awsDeployFunction.updateFunctionConfiguration()

        expect(sentParams().MemorySize).toBe(2048)
        expect(updateOptions()).toBeUndefined()
        expect(sentParams()).not.toHaveProperty('Runtime')
        expect(sentParams()).not.toHaveProperty('RuntimeConfig')
      })

      it('sends RuntimeConfig when the alias changes', async () => {
        awsDeployFunction.setRemoteConfig({ Runtime: 'custom' })
        deployedRuntimeConfig = { ...runtimeConfig, RuntimeAlias: 'beta' }
        useValue(aliasArn)

        await awsDeployFunction.updateFunctionConfiguration()

        expect(sentParams()).not.toHaveProperty('Runtime')
        expect(sentParams().RuntimeConfig).toEqual(runtimeConfig)
        expect(updateOptions()).toEqual({ sdkVersion: 3 })
      })

      it('moves a function onto a customer-managed runtime', async () => {
        awsDeployFunction.setRemoteConfig({ Runtime: 'nodejs24.x' })
        useValue(aliasArn)

        await awsDeployFunction.updateFunctionConfiguration()

        expect(sentParams().Runtime).toBe('custom')
        expect(sentParams().RuntimeConfig).toEqual(runtimeConfig)
        expect(updateOptions()).toEqual({ sdkVersion: 3 })
      })

      it('moves a function off a customer-managed runtime with Runtime alone', async () => {
        awsDeployFunction.setRemoteConfig({ Runtime: 'custom' })
        awsDeployFunction.options.functionObj = {
          name: 'first',
          runtime: 'nodejs24.x',
        }

        await awsDeployFunction.updateFunctionConfiguration()

        expect(sentParams().Runtime).toBe('nodejs24.x')
        expect(sentParams()).not.toHaveProperty('RuntimeConfig')
        expect(updateOptions()).toBeUndefined()
      })

      it('keeps the deployed runtime for an intrinsic value', async () => {
        awsDeployFunction.setRemoteConfig({
          Runtime: 'custom',
          MemorySize: 1024,
        })
        useValue({ Ref: 'RuntimeStable' })

        await awsDeployFunction.updateFunctionConfiguration()

        expect(sentParams()).not.toHaveProperty('Runtime')
        expect(sentParams()).not.toHaveProperty('RuntimeConfig')
      })

      it.each([
        ['an intrinsic', { Ref: 'RuntimeStable' }],
        ['runtime custom set in resources', undefined],
      ])(
        'asks for a full deploy to move a function onto %s',
        async (_, value) => {
          awsDeployFunction.setRemoteConfig({ Runtime: 'nodejs24.x' })
          useValue(value)

          await expect(
            awsDeployFunction.updateFunctionConfiguration(),
          ).rejects.toMatchObject({
            code: 'DEPLOY_FUNCTION_CUSTOMER_MANAGED_RUNTIME_SWITCH',
            message:
              'Function "first" is deployed with runtime nodejs24.x and now uses a customer-managed runtime set with a CloudFormation intrinsic or in resources, which "deploy function" cannot resolve. Run "serverless deploy" instead.',
          })
          expect(updateFunctionConfigurationStub).not.toHaveBeenCalled()
        },
      )
    })

    it('should update VPC configuration', async () => {
      // Remote: No VPC
      awsDeployFunction.setRemoteConfig({
        VpcConfig: {
          SecurityGroupIds: [],
          SubnetIds: [],
        },
      })

      // Local: VPC with explicit IDs
      awsDeployFunction.options.functionObj = {
        name: 'first',
        vpc: {
          securityGroupIds: ['sg-1'],
          subnetIds: ['subnet-1'],
        },
      }

      await awsDeployFunction.updateFunctionConfiguration()

      expect(updateFunctionConfigurationStub).toHaveBeenCalledWith(
        expect.objectContaining({
          VpcConfig: {
            SecurityGroupIds: ['sg-1'],
            SubnetIds: ['subnet-1'],
          },
        }),
      )
    })

    it('should NOT update VPC if configuration matches remote', async () => {
      // Remote: VPC set
      awsDeployFunction.setRemoteConfig({
        VpcConfig: {
          SecurityGroupIds: ['sg-1'],
          SubnetIds: ['subnet-1'],
        },
      })
      // Local: Same VPC
      awsDeployFunction.options.functionObj = {
        name: 'first',
        vpc: {
          securityGroupIds: ['sg-1'],
          subnetIds: ['subnet-1'],
        },
      }
      await awsDeployFunction.updateFunctionConfiguration()
      expect(updateFunctionConfigurationStub).not.toHaveBeenCalled()
    })

    it('should remove VPC if local config is null/empty', async () => {
      // Remote: VPC set
      awsDeployFunction.setRemoteConfig({
        VpcConfig: {
          SecurityGroupIds: ['sg-1'],
          SubnetIds: ['subnet-1'],
        },
      })
      // Local: No VPC (provider.vpc is undefined too)
      awsDeployFunction.options.functionObj = {
        name: 'first',
        // vpc: null/undefined
      }

      await awsDeployFunction.updateFunctionConfiguration()

      expect(updateFunctionConfigurationStub).not.toHaveBeenCalled()
    })

    it('should NOT update configuration if values are unchanged', async () => {
      // "Before" state (Remote)
      awsDeployFunction.setRemoteConfig({
        MemorySize: 1024,
        Timeout: 6,
        Description: 'Desc',
        Handler: 'handler',
        Role: 'arn:aws:iam::123:role/role',
      })

      // "After" state (Local) - same values
      awsDeployFunction.options.functionObj = {
        name: 'first',
        memorySize: 1024,
        timeout: 6,
        description: 'Desc',
        handler: 'handler',
        role: 'arn:aws:iam::123:role/role',
      }

      await awsDeployFunction.updateFunctionConfiguration()

      expect(updateFunctionConfigurationStub).not.toHaveBeenCalled()
    })

    it('should update Environment Variables', async () => {
      awsDeployFunction.setRemoteConfig({
        Environment: {
          Variables: { EXISTING: 'val' },
        },
      })
      awsDeployFunction.options.functionObj = {
        name: 'first',
        environment: {
          EXISTING: 'new-val',
          NEW: 'added',
        },
      }

      await awsDeployFunction.updateFunctionConfiguration()

      expect(updateFunctionConfigurationStub).toHaveBeenCalledWith(
        expect.objectContaining({
          Environment: {
            Variables: {
              EXISTING: 'new-val',
              NEW: 'added',
            },
          },
        }),
      )
    })

    it('skips the environment update and warns when a value is a CloudFormation reference', async () => {
      awsDeployFunction.setRemoteConfig({
        Environment: { Variables: { EXISTING: 'val' } },
      })
      awsDeployFunction.options.function = 'first'
      awsDeployFunction.options.functionObj = {
        name: 'first',
        environment: { EXISTING: 'new-val', TABLE: { Ref: 'Table' } },
      }
      const warning = awsDeployFunction.logger.warning

      await awsDeployFunction.updateFunctionConfiguration()

      const call = updateFunctionConfigurationStub.mock.calls.at(-1)?.[0]
      expect(call === undefined || call.Environment === undefined).toBe(true)
      expect(warning).toHaveBeenCalledTimes(1)
      expect(warning.mock.calls[0][0]).toMatch(
        /Environment variables of function "first" were not updated by "deploy function"/,
      )
    })

    it('stays quiet when the CloudFormation reference matches the deployed template and literals match remote', async () => {
      // The Lambda configuration holds the reference's resolved value, so it is
      // compared as an expression against the deployed template instead.
      awsDeployFunction.setRemoteConfig({
        Environment: { Variables: { EXISTING: 'val', TABLE: 'my-table' } },
      })
      deployedTemplateVariables = { EXISTING: 'val', TABLE: { Ref: 'Table' } }
      awsDeployFunction.options.function = 'first'
      awsDeployFunction.options.functionObj = {
        name: 'first',
        environment: { EXISTING: 'val', TABLE: { Ref: 'Table' } },
      }
      const warning = awsDeployFunction.logger.warning

      await awsDeployFunction.updateFunctionConfiguration()

      const call = updateFunctionConfigurationStub.mock.calls.at(-1)?.[0]
      expect(call === undefined || call.Environment === undefined).toBe(true)
      expect(warning).not.toHaveBeenCalled()
    })

    it('warns when a CloudFormation-referenced key is not deployed yet', async () => {
      awsDeployFunction.setRemoteConfig({
        Environment: { Variables: { EXISTING: 'val' } },
      })
      deployedTemplateVariables = { EXISTING: 'val' }
      awsDeployFunction.options.function = 'first'
      awsDeployFunction.options.functionObj = {
        name: 'first',
        environment: { EXISTING: 'val', TABLE: { Ref: 'Table' } },
      }
      const warning = awsDeployFunction.logger.warning

      await awsDeployFunction.updateFunctionConfiguration()

      expect(warning).toHaveBeenCalledTimes(1)
      expect(warning.mock.calls[0][0]).toMatch(
        /Environment variables of function "first" were not updated by "deploy function"/,
      )
    })

    it('warns when a deployed key was removed locally and a CloudFormation reference is present', async () => {
      awsDeployFunction.setRemoteConfig({
        Environment: {
          Variables: { EXISTING: 'val', REMOVED: 'gone', TABLE: 'my-table' },
        },
      })
      deployedTemplateVariables = {
        EXISTING: 'val',
        REMOVED: 'gone',
        TABLE: { Ref: 'Table' },
      }
      awsDeployFunction.options.function = 'first'
      awsDeployFunction.options.functionObj = {
        name: 'first',
        environment: { EXISTING: 'val', TABLE: { Ref: 'Table' } },
      }
      const warning = awsDeployFunction.logger.warning

      await awsDeployFunction.updateFunctionConfiguration()

      expect(warning).toHaveBeenCalledTimes(1)
    })

    it('ignores Serverless Console variables when deciding whether to warn about a CloudFormation reference', async () => {
      awsDeployFunction.setRemoteConfig({
        Layers: [
          { Arn: 'arn:aws:lambda:us-east-1:177335420605:layer:sls-sdk-node:1' },
        ],
        Environment: {
          Variables: {
            AWS_LAMBDA_EXEC_WRAPPER: '/opt/serverless_wrapper',
            SLS_ORG_ID: 'org-123',
            USER_VAR: 'val',
            TABLE: 'my-table',
          },
        },
      })
      deployedTemplateVariables = { USER_VAR: 'val', TABLE: { Ref: 'Table' } }
      awsDeployFunction.options.function = 'first'
      awsDeployFunction.options.functionObj = {
        name: 'first',
        environment: { USER_VAR: 'val', TABLE: { Ref: 'Table' } },
      }
      const warning = awsDeployFunction.logger.warning

      await awsDeployFunction.updateFunctionConfiguration()

      expect(warning).not.toHaveBeenCalled()
    })

    it('warns when a CloudFormation reference points at a different resource than the deployed template', async () => {
      awsDeployFunction.setRemoteConfig({
        Environment: { Variables: { EXISTING: 'val', TABLE: 'old-table' } },
      })
      deployedTemplateVariables = {
        EXISTING: 'val',
        TABLE: { Ref: 'OldTable' },
      }
      awsDeployFunction.options.function = 'first'
      awsDeployFunction.options.functionObj = {
        name: 'first',
        environment: { EXISTING: 'val', TABLE: { Ref: 'NewTable' } },
      }
      const warning = awsDeployFunction.logger.warning

      await awsDeployFunction.updateFunctionConfiguration()

      const call = updateFunctionConfigurationStub.mock.calls.at(-1)?.[0]
      expect(call === undefined || call.Environment === undefined).toBe(true)
      expect(warning).toHaveBeenCalledTimes(1)
      expect(warning.mock.calls[0][0]).toMatch(
        /Environment variables of function "first" were not updated by "deploy function"/,
      )
    })

    it('warns conservatively when the deployed template cannot be read', async () => {
      awsDeployFunction.setRemoteConfig({
        Environment: { Variables: { EXISTING: 'val', TABLE: 'my-table' } },
      })
      deployedTemplateVariables = undefined
      awsDeployFunction.options.function = 'first'
      awsDeployFunction.options.functionObj = {
        name: 'first',
        environment: { EXISTING: 'val', TABLE: { Ref: 'Table' } },
      }
      const warning = awsDeployFunction.logger.warning

      await awsDeployFunction.updateFunctionConfiguration()

      expect(warning).toHaveBeenCalledTimes(1)
      expect(awsDeployFunction.logger.debug).toHaveBeenCalledWith(
        expect.stringMatching(
          /deployed template.*Stack svc-dev does not exist/,
        ),
      )
    })

    it('should preserve Serverless Console environment variables if layers are present', async () => {
      // Remote: Console envs present
      awsDeployFunction.setRemoteConfig({
        Layers: [
          { Arn: 'arn:aws:lambda:us-east-1:177335420605:layer:sls-sdk-node:1' },
        ],
        Environment: {
          Variables: {
            AWS_LAMBDA_EXEC_WRAPPER: '/opt/serverless_wrapper',
            SLS_ORG_ID: 'org-123',
            USER_VAR: 'val',
          },
        },
      })
      // Local: User var changed, Console vars not in local config
      awsDeployFunction.options.functionObj = {
        name: 'first',
        environment: {
          USER_VAR: 'new-val',
        },
      }

      await awsDeployFunction.updateFunctionConfiguration()

      expect(updateFunctionConfigurationStub).toHaveBeenCalledWith(
        expect.objectContaining({
          Environment: {
            Variables: {
              USER_VAR: 'new-val',
              AWS_LAMBDA_EXEC_WRAPPER: '/opt/serverless_wrapper',
              SLS_ORG_ID: 'org-123',
            },
          },
        }),
      )
    })

    it('should throw error if invalid environment variable name', async () => {
      awsDeployFunction.setRemoteConfig({})
      awsDeployFunction.options.functionObj = {
        name: 'first',
        environment: {
          'INVALID-NAME': 'val',
        },
      }
      await expect(
        awsDeployFunction.updateFunctionConfiguration(),
      ).rejects.toThrow(/Invalid characters in environment variable/)
    })

    it('should update Layers', async () => {
      // Remote: Old layer
      awsDeployFunction.setRemoteConfig({
        Layers: [{ Arn: 'arn:aws:lambda:us-east-1:123:layer:old:1' }],
      })
      // Local: New layer
      awsDeployFunction.options.functionObj = {
        name: 'first',
        layers: ['arn:aws:lambda:us-east-1:123:layer:new:1'],
      }

      await awsDeployFunction.updateFunctionConfiguration()

      expect(updateFunctionConfigurationStub).toHaveBeenCalledWith(
        expect.objectContaining({
          Layers: ['arn:aws:lambda:us-east-1:123:layer:new:1'],
        }),
      )
    })

    it('should preserve Console Layers when updating layers', async () => {
      // Remote: User layer + Console layer
      const consoleLayer =
        'arn:aws:lambda:us-east-1:177335420605:layer:sls-sdk-node:1'
      awsDeployFunction.setRemoteConfig({
        Layers: [
          { Arn: 'arn:aws:lambda:us-east-1:123:layer:old:1' },
          { Arn: consoleLayer },
        ],
      })
      // Local: New User layer (console layer not in yml)
      awsDeployFunction.options.functionObj = {
        name: 'first',
        layers: ['arn:aws:lambda:us-east-1:123:layer:new:1'],
      }

      await awsDeployFunction.updateFunctionConfiguration()

      expect(updateFunctionConfigurationStub).toHaveBeenCalledWith(
        expect.objectContaining({
          Layers: ['arn:aws:lambda:us-east-1:123:layer:new:1', consoleLayer],
        }),
      )
    })

    it('should update Image Configuration', async () => {
      // Remote: Old config
      awsDeployFunction.setRemoteConfig({
        PackageType: 'Image',
        ImageConfigResponse: {
          ImageConfig: {
            Command: ['old.cmd'],
            EntryPoint: ['old.entry'],
            WorkingDirectory: '/old',
          },
        },
      })
      // Local: New config
      awsDeployFunction.options.functionObj = {
        name: 'first',
        image: {
          command: ['new.cmd'],
          entryPoint: ['new.entry'],
          workingDirectory: '/new',
        },
      }

      await awsDeployFunction.updateFunctionConfiguration()

      expect(updateFunctionConfigurationStub).toHaveBeenCalledWith(
        expect.objectContaining({
          ImageConfig: {
            Command: ['new.cmd'],
            EntryPoint: ['new.entry'],
            WorkingDirectory: '/new',
          },
        }),
      )
    })

    it('should retry on ResourceConflictException', async () => {
      awsDeployFunction.setRemoteConfig({})
      awsDeployFunction.options.functionObj = {
        name: 'first',
        description: 'new desc',
      }

      // Mock implementation to throw conflict once then succeed
      const conflictError = new Error('Conflict')
      conflictError.providerError = { code: 'ResourceConflictException' }

      updateFunctionConfigurationStub.mockRejectedValueOnce(conflictError)

      // Mock wait to avoid delay in test
      // Note: wait is imported as default from 'timers-ext/promise/sleep.js'.
      // Jest ESM mocking of default exports is tricky.
      // However, we can mock the request loop in deploy-function.js?
      // "await wait(1000)" is called.
      // If we don't mock it, test takes 1s. Acceptable.

      await awsDeployFunction.updateFunctionConfiguration()

      expect(updateFunctionConfigurationStub).toHaveBeenCalledTimes(2)
    })
  })
})
