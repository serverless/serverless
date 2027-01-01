import _ from 'lodash'
import crypto from 'crypto'
import path from 'path'
import fs from 'fs'
import wait from 'timers-ext/promise/sleep.js'
import validate from './lib/validate.js'
import {
  assertStandardFunctionTimeout,
  STANDARD_MAX_TIMEOUT,
} from './package/lib/function-timeout.js'
import { assertElasticIpPlacement } from './package/lib/elastic-ip-placement.js'
import filesize from '../../utils/filesize.js'
import ServerlessError from '../../serverless-error.js'
import resolveCfImportValue from './utils/resolve-cf-import-value.js'
import {
  CUSTOMER_MANAGED_RUNTIME,
  parseRuntimeAliasArn,
  toRuntimeConfig,
} from './lib/customer-managed-runtime.js'

class AwsDeployFunction {
  constructor(serverless, options, pluginUtils) {
    this.serverless = serverless
    this.logger = pluginUtils.log
    this.loggerStyle = pluginUtils.style
    this.progress = pluginUtils.progress
    this.options = options || {}
    this.packagePath =
      this.options.package ||
      this.serverless.service.package.path ||
      path.join(this.serverless.serviceDir || '.', '.serverless')
    this.provider = this.serverless.getProvider('aws')

    this.shouldEnsureFunctionState = false

    Object.assign(this, validate)

    this.hooks = {
      initialize: () => {
        const commandName = this.serverless.processedInput.commands.join(' ')
        if (commandName !== 'deploy function') return
        this.logger.notice(
          `Deploying function "${
            this.options.function
          }" to stage "${this.serverless
            .getProvider('aws')
            .getStage()}" ${this.loggerStyle.aside(
            `(${this.serverless.getProvider('aws').getRegion()})`,
          )}`,
        )
      },
      'before:deploy:function:initialize': () =>
        this.progress.notice('Validating', { isMainEvent: true }),
      'deploy:function:initialize': async () => {
        this.logger.debug('validating')
        await this.validate()
        // The schema accepts elasticIp here only so that this error is the one
        // message shown; a full deploy raises it when compiling functions
        assertElasticIpPlacement({
          provider: this.serverless.service.provider,
          functions: {
            [this.options.function]: this.serverless.service.getFunction(
              this.options.function,
            ),
          },
        })
        this.logger.debug('checking if function exists')
        await this.checkIfFunctionExists()
        this.logger.debug('checking if function changed')
        this.checkIfFunctionChangesBetweenImageAndHandler()
        // Before any code is uploaded, so a refused switch changes nothing
        this.checkCustomerManagedRuntimeSwitch()
        // Before any code is uploaded: Lambda would refuse the timeout only
        // after the new code is live
        this.checkFunctionTimeout()
      },

      'before:deploy:function:packageFunction': () =>
        this.progress.notice('Retrieving function info'),
      'deploy:function:packageFunction': async () =>
        this.serverless.pluginManager.spawn('package:function'),

      'before:deploy:function:deploy': () =>
        this.progress.notice('Packaging', { isMainEvent: true }),
      'deploy:function:deploy': async () => {
        if (!this.options['update-config']) {
          this.logger.debug('deploying function code')
          await this.deployFunction()
        }
        await this.updateFunctionConfiguration()
        if (this.shouldEnsureFunctionState) {
          await this.ensureFunctionState()
        }
        await this.serverless.pluginManager.spawn('aws:common:cleanupTempDir')
      },
    }
  }

  checkFunctionTimeout() {
    const functionObject = this.options.functionObj
    const provider = this.serverless.service.provider
    const timeout = assertStandardFunctionTimeout({
      functionName: this.options.function,
      functionObject,
      provider,
    })
    // deploy function doesn't move a function onto a capacity provider, so a
    // timeout above 1800 also needs the deployed function to have one
    const deployedOnCapacityProvider = Boolean(
      provider.remoteFunctionData?.Configuration?.CapacityProviderConfig,
    )
    if (
      functionObject.capacityProvider &&
      !deployedOnCapacityProvider &&
      typeof timeout === 'number' &&
      timeout > STANDARD_MAX_TIMEOUT
    ) {
      throw new ServerlessError(
        `Function "${this.options.function}" is deployed without a capacity provider, so its timeout of ${timeout} seconds exceeds the limit of ${STANDARD_MAX_TIMEOUT} seconds. Run "serverless deploy" to move it onto its capacity provider.`,
        'LAMBDA_INVALID_TIMEOUT',
      )
    }
  }

  async checkIfFunctionExists() {
    this.progress.notice('Checking for changes')

    // check if the function exists in the service
    this.options.functionObj = this.serverless.service.getFunction(
      this.options.function,
    )

    // check if function exists on AWS
    const params = {
      FunctionName: this.options.functionObj.name,
    }

    const result = await (async () => {
      try {
        // The v3 SDK keeps Configuration.CapacityProviderConfig, which the
        // frozen v2 Lambda model drops; checkFunctionTimeout reads it
        return await this.provider.request('Lambda', 'getFunction', params, {
          sdkVersion: 3,
        })
      } catch (error) {
        if (
          _.get(error, 'providerError.code') === 'ResourceNotFoundException'
        ) {
          const errorMessage = [
            `The function "${this.options.function}" you want to update is not yet deployed.`,
            ' Please run "serverless deploy" to deploy your service.',
            ' After that you can redeploy your services functions with the',
            ' "serverless deploy function" command.',
          ].join('')
          throw new ServerlessError(errorMessage, 'FUNCTION_NOT_YET_DEPLOYED')
        }
        throw error
      }
    })()

    if (result) this.serverless.service.provider.remoteFunctionData = result
  }

  checkIfFunctionChangesBetweenImageAndHandler() {
    const functionObject = this.serverless.service.getFunction(
      this.options.function,
    )
    const remoteFunctionPackageType =
      this.serverless.service.provider.remoteFunctionData.Configuration
        .PackageType

    if (functionObject.handler && remoteFunctionPackageType === 'Image') {
      throw new ServerlessError(
        `The function "${this.options.function}" you want to update with handler was previously packaged as an image. Please run "serverless deploy" to ensure consistent deploy.`,
        'DEPLOY_FUNCTION_CHANGE_BETWEEN_HANDLER_AND_IMAGE_ERROR',
      )
    }

    if (functionObject.image && remoteFunctionPackageType === 'Zip') {
      throw new ServerlessError(
        `The function "${this.options.function}" you want to update with image was previously packaged as zip file. Please run "serverless deploy" to ensure consistent deploy.`,
        'DEPLOY_FUNCTION_CHANGE_BETWEEN_HANDLER_AND_IMAGE_ERROR',
      )
    }
  }

  async normalizeArnRole(role) {
    if (typeof role === 'string') {
      if (role.indexOf(':') !== -1) {
        return role
      }

      const roleResource = this.serverless.service.resources.Resources[role]

      if (roleResource.Type !== 'AWS::IAM::Role') {
        throw new ServerlessError(
          'Provided resource is not IAM Role',
          'ROLE_REFERENCES_NON_AWS_IAM_ROLE',
        )
      }
      const roleProperties = roleResource.Properties
      if (!roleProperties.RoleName) {
        throw new ServerlessError(
          'Role resource missing RoleName property',
          'MISSING_ROLENAME_FOR_ROLE',
        )
      }
      const compiledFullRoleName = `${roleProperties.Path || '/'}${
        roleProperties.RoleName
      }`

      const result = await this.provider.getAccountInfo()
      return `arn:${result.partition}:iam::${result.accountId}:role${compiledFullRoleName}`
    }

    if (role['Fn::ImportValue']) {
      return resolveCfImportValue(this.provider, role['Fn::ImportValue'])
    }

    if (Array.isArray(role['Fn::GetAtt'])) {
      const data = await this.provider.request('IAM', 'getRole', {
        RoleName: role['Fn::GetAtt'][0],
      })
      return data.Arn
    }

    throw new ServerlessError(
      `Unable to resolve role ARN from role reference: ${JSON.stringify(role)}`,
      'UNSUPPORTED_ROLE_REFERENCE',
    )
  }

  async ensureFunctionState() {
    this.options.functionObj = this.serverless.service.getFunction(
      this.options.function,
    )
    const params = {
      FunctionName: this.options.functionObj.name,
    }
    const startTime = Date.now()

    const callWithRetry = async () => {
      const result = await this.provider.request(
        'Lambda',
        'getFunction',
        params,
      )
      if (
        result &&
        result.Configuration.State === 'Active' &&
        result.Configuration.LastUpdateStatus === 'Successful'
      ) {
        return
      }
      const didOneMinutePass = Date.now() - startTime > 60 * 1000
      if (didOneMinutePass) {
        throw new ServerlessError(
          'Ensuring function state timed out. Please try to deploy your function once again.',
          'DEPLOY_FUNCTION_ENSURE_STATE_TIMED_OUT',
        )
      }
      this.logger.info(
        `Retrying ensure function state for function: ${this.options.function}.`,
      )
      await wait(500)
      await callWithRetry()
    }

    await callWithRetry()
  }

  async callUpdateFunctionConfiguration(params) {
    this.logger.debug('deploying function configuration changes')

    const startTime = Date.now()

    const callWithRetry = async () => {
      try {
        // AWS SDK v2 does not know RuntimeConfig
        await this.provider.request(
          'Lambda',
          'updateFunctionConfiguration',
          params,
          params.RuntimeConfig ? { sdkVersion: 3 } : undefined,
        )
      } catch (err) {
        const didOneMinutePass = Date.now() - startTime > 60 * 1000

        if (
          err.providerError &&
          err.providerError.code === 'ResourceConflictException'
        ) {
          if (didOneMinutePass) {
            throw new ServerlessError(
              'Retry timed out. Please try to deploy your function once again.',
              'DEPLOY_FUNCTION_CONFIGURATION_UPDATE_TIMED_OUT',
            )
          }
          this.logger.info(
            `Retrying configuration update for function: ${this.options.function}. Reason: ${err.message}`,
          )
          await wait(1000)
          await callWithRetry()
        } else {
          throw err
        }
      }
    }
    await callWithRetry()
  }

  /**
   * Environment.Variables of this function in the deployed stack template, as
   * uploaded (intrinsics unresolved). Returns `{}` when the deployed function
   * has no environment, and `null` when the template cannot be read or does
   * not contain the function, so the caller can treat references as changed.
   */
  async getDeployedEnvironmentVariables() {
    const logicalId = this.provider.naming.getLambdaLogicalId(
      this.options.function,
    )
    try {
      const { TemplateBody } = await this.provider.request(
        'CloudFormation',
        'getTemplate',
        {
          StackName: this.provider.naming.getStackName(),
          TemplateStage: 'Original',
        },
      )
      const template =
        typeof TemplateBody === 'string'
          ? JSON.parse(TemplateBody)
          : TemplateBody
      const resource = template?.Resources?.[logicalId]
      if (!resource) {
        throw new Error(`${logicalId} is not in the deployed template`)
      }
      return resource.Properties?.Environment?.Variables || {}
    } catch (err) {
      this.logger.debug(
        `Could not read the environment of function "${this.options.function}" from the deployed template; treating its CloudFormation references as changed: ${err.message}`,
      )
      return null
    }
  }

  /**
   * Throws when the function moves onto a customer-managed runtime that this
   * command cannot resolve: one set with a CloudFormation intrinsic, or a
   * literal `custom` whose RuntimeConfig comes from resources.
   */
  checkCustomerManagedRuntimeSwitch() {
    const remoteFunctionConfiguration =
      this.serverless.service.provider.remoteFunctionData?.Configuration
    if (
      !remoteFunctionConfiguration ||
      remoteFunctionConfiguration.PackageType === 'Image' ||
      remoteFunctionConfiguration.Runtime === CUSTOMER_MANAGED_RUNTIME ||
      this.provider.getRuntime(this.options.functionObj?.runtime) !==
        CUSTOMER_MANAGED_RUNTIME ||
      parseRuntimeAliasArn(
        this.serverless.service.getCustomerManagedRuntime?.(
          this.options.function,
        ),
      )
    ) {
      return
    }
    throw new ServerlessError(
      `Function "${this.options.functionObj.name}" is deployed with runtime ${remoteFunctionConfiguration.Runtime} and now uses a customer-managed runtime set with a CloudFormation intrinsic or in resources, which "deploy function" cannot resolve. Run "serverless deploy" instead.`,
      'DEPLOY_FUNCTION_CUSTOMER_MANAGED_RUNTIME_SWITCH',
      { stack: false },
    )
  }

  /**
   * Runtime and RuntimeConfig to send for a function on a customer-managed
   * runtime: nothing when the deployed function already uses the alias.
   * An intrinsic value resolves only in CloudFormation, so a function
   * configured with one keeps its deployed runtime, and moving onto it takes a
   * full deploy.
   */
  async getCustomerManagedRuntimeUpdate(remoteFunctionConfiguration) {
    const functionName = this.options.function
    const functionObj = this.options.functionObj
    const value =
      this.serverless.service.getCustomerManagedRuntime?.(functionName)
    const isRemoteCustomerManaged =
      remoteFunctionConfiguration.Runtime === CUSTOMER_MANAGED_RUNTIME
    if (!parseRuntimeAliasArn(value)) {
      // checkCustomerManagedRuntimeSwitch refused a switch onto such a value
      // before the code upload
      if (isRemoteCustomerManaged) return {}
      this.checkCustomerManagedRuntimeSwitch()
      return {}
    }
    const runtimeConfig = toRuntimeConfig(value)
    // The remote configuration comes from AWS SDK v2, which drops RuntimeConfig
    const remoteRuntimeConfig = isRemoteCustomerManaged
      ? (
          await this.provider.request(
            'Lambda',
            'getFunctionConfiguration',
            { FunctionName: functionObj.name },
            { sdkVersion: 3 },
          )
        ).RuntimeConfig
      : undefined
    if (
      isRemoteCustomerManaged &&
      remoteRuntimeConfig?.RuntimeArn === runtimeConfig.RuntimeArn &&
      remoteRuntimeConfig?.RuntimeAlias === runtimeConfig.RuntimeAlias
    ) {
      return {}
    }
    return {
      ...(!isRemoteCustomerManaged && { Runtime: CUSTOMER_MANAGED_RUNTIME }),
      RuntimeConfig: runtimeConfig,
    }
  }

  async updateFunctionConfiguration() {
    const functionObj = this.options.functionObj
    const providerObj = this.serverless.service.provider
    const remoteFunctionConfiguration =
      this.serverless.service.provider.remoteFunctionData.Configuration
    const params = {
      FunctionName: functionObj.name,
    }

    const kmsKeyArn = functionObj.kmsKeyArn || providerObj.kmsKeyArn

    if (kmsKeyArn) {
      params.KMSKeyArn = kmsKeyArn
    }

    if (
      params.KMSKeyArn &&
      params.KMSKeyArn === remoteFunctionConfiguration.KMSKeyArn
    ) {
      delete params.KMSKeyArn
    }

    if (functionObj.snapStart) {
      params.SnapStart = {
        ApplyOn: 'PublishedVersions',
      }
    }

    if (
      functionObj.description &&
      functionObj.description !== remoteFunctionConfiguration.Description
    ) {
      params.Description = functionObj.description
    }

    if (
      functionObj.handler &&
      functionObj.handler !== remoteFunctionConfiguration.Handler
    ) {
      params.Handler = functionObj.handler
    }

    if (functionObj.memorySize) {
      params.MemorySize = functionObj.memorySize
    } else if (providerObj.memorySize) {
      params.MemorySize = providerObj.memorySize
    }

    if (
      params.MemorySize &&
      params.MemorySize === remoteFunctionConfiguration.MemorySize
    ) {
      delete params.MemorySize
    }

    if (functionObj.timeout) {
      params.Timeout = functionObj.timeout
    } else if (providerObj.timeout) {
      params.Timeout = providerObj.timeout
    }

    if (
      params.Timeout &&
      params.Timeout === remoteFunctionConfiguration.Timeout
    ) {
      delete params.Timeout
    }

    // Do not set the runtime if the PackageType is Image
    // "Specifying a runtime results in an error if you're deploying a function using a container image."
    // https://docs.aws.amazon.com/lambda/latest/api/API_CreateFunction.html#lambda-CreateFunction-request-Runtime
    if (remoteFunctionConfiguration.PackageType !== 'Image') {
      const runtime = this.provider.getRuntime(functionObj.runtime)

      if (runtime === CUSTOMER_MANAGED_RUNTIME) {
        Object.assign(
          params,
          await this.getCustomerManagedRuntimeUpdate(
            remoteFunctionConfiguration,
          ),
        )
      } else if (runtime !== remoteFunctionConfiguration.Runtime) {
        // Lambda clears RuntimeConfig when a function leaves a
        // customer-managed runtime
        params.Runtime = runtime
      }
    }

    // Check if we have remotely managed layers and add them to the update call
    // if they exist in the remote function configuration.
    const isConsoleSdkLayerArn = RegExp.prototype.test.bind(
      /(?:177335420605|321667558080):layer:sls-/u,
    )
    const serverlessConsoleLayerArns = (
      remoteFunctionConfiguration.Layers || []
    )
      .filter(({ Arn: arn }) => isConsoleSdkLayerArn(arn))
      .map(({ Arn }) => Arn)
    const hasServerlessConsoleLayers = serverlessConsoleLayerArns.length > 0
    if (!functionObj.layers || !functionObj.layers.some(_.isObject)) {
      // We need to initialize to an empty array so if a layer is removed
      // we will send an empty Layers array in the update call to remove any layers.
      // If there are no layers in the remove config this property will be set to undefined anyway.
      params.Layers = functionObj.layers || providerObj.layers || []

      if (!remoteFunctionConfiguration.Layers) {
        remoteFunctionConfiguration.Layers = []
      }

      if (hasServerlessConsoleLayers) {
        for (const layer of serverlessConsoleLayerArns) {
          if (!params.Layers.includes(layer)) {
            params.Layers.push(layer)
          }
        }
      }

      // Do not attach layers to the update call if the layers did not change.
      if (
        params.Layers &&
        remoteFunctionConfiguration.Layers &&
        _.isEqual(
          new Set(params.Layers),
          new Set(remoteFunctionConfiguration.Layers.map((layer) => layer.Arn)),
        )
      ) {
        delete params.Layers
      }
    }

    if (
      functionObj.onError &&
      !_.isObject(functionObj.onError) &&
      _.get(remoteFunctionConfiguration, 'DeadLetterConfig.TargetArn', null) !==
        functionObj.onError
    ) {
      params.DeadLetterConfig = {
        TargetArn: functionObj.onError,
      }
    }

    // Add empty environment object if it does not exist
    // so when we do the comparison below it will be equal to an empty object
    params.Environment = {
      Variables: {},
    }
    if (!remoteFunctionConfiguration.Environment) {
      remoteFunctionConfiguration.Environment = {
        Variables: {},
      }
    }

    if (functionObj.environment || providerObj.environment) {
      params.Environment.Variables = Object.assign(
        {},
        providerObj.environment,
        functionObj.environment,
      )
    }
    // Environment variables the Serverless Console SDK layer manages on the
    // deployed function; they are never in serverless.yml, so they must not
    // count as a local change.
    const consoleEnvironmentVariableNames = [
      'AWS_LAMBDA_EXEC_WRAPPER',
      'SLS_ORG_ID',
      'SLS_DEV_MODE_ORG_ID',
      'SLS_DEV_TOKEN',
      'SERVERLESS_PLATFORM_STAGE',
    ]
    if (
      Object.values(params.Environment.Variables).some((value) =>
        _.isObject(value),
      )
    ) {
      // updateFunctionConfiguration takes literal strings only, so an
      // environment holding a CloudFormation reference cannot be applied here.
      // Warn only when a change would actually be lost. Literal keys are
      // compared against the Lambda configuration. A reference key's deployed
      // configuration value is its resolved form, so the reference expression
      // is compared against the deployed stack template instead — the same
      // unresolved object the last deploy uploaded. Keys that exist on only
      // one side count as a change too.
      const localVariables = params.Environment.Variables
      const remoteVariables = remoteFunctionConfiguration.Environment.Variables
      const remoteKeys = Object.keys(remoteVariables).filter(
        (key) =>
          !(
            hasServerlessConsoleLayers &&
            consoleEnvironmentVariableNames.includes(key)
          ),
      )
      const deployedTemplateVariables =
        await this.getDeployedEnvironmentVariables()
      const hasPendingEnvironmentChange =
        Object.entries(localVariables).some(([key, value]) =>
          _.isObject(value)
            ? deployedTemplateVariables === null ||
              !_.isEqual(value, deployedTemplateVariables[key])
            : String(value) !== remoteVariables[key],
        ) || remoteKeys.some((key) => !(key in localVariables))
      delete params.Environment
      if (hasPendingEnvironmentChange) {
        this.logger.warning(
          `Environment variables of function "${this.options.function}" were not updated by "deploy function": one of its environment values is a CloudFormation reference (such as !Ref or !GetAtt), and the Lambda configuration update skips the whole environment when it sees one. The deployed environment stays as it is; run a full "serverless deploy" to apply environment changes.`,
        )
      }
    } else {
      Object.keys(params.Environment.Variables).forEach((key) => {
        // taken from the bash man pages
        if (!key.match(/^[A-Za-z_][a-zA-Z0-9_]*$/)) {
          const errorMessage = 'Invalid characters in environment variable'
          throw new ServerlessError(
            errorMessage,
            'DEPLOY_FUNCTION_INVALID_ENV_VARIABLE',
          )
        }

        if (params.Environment.Variables[key] != null) {
          params.Environment.Variables[key] = String(
            params.Environment.Variables[key],
          )
        }
      })
    }
    // If we detected remotely managed layers, we need to add the environment variables
    // that are managed by the Serverless Console to the update call so they do not get removed.
    if (params.Environment && hasServerlessConsoleLayers) {
      const remoteVariables = remoteFunctionConfiguration.Environment.Variables
      const localVariables = params.Environment.Variables
      for (const variableName of consoleEnvironmentVariableNames) {
        if (remoteVariables[variableName] && !localVariables[variableName]) {
          localVariables[variableName] = remoteVariables[variableName]
        }
      }
    }

    if (
      params.Environment &&
      remoteFunctionConfiguration.Environment &&
      _.isEqual(
        params.Environment.Variables,
        remoteFunctionConfiguration.Environment.Variables,
      )
    ) {
      delete params.Environment
    }

    if (functionObj.vpc || providerObj.vpc) {
      const vpc = functionObj.vpc || providerObj.vpc
      params.VpcConfig = {}

      if (vpc.ipv6AllowedForDualStack !== undefined) {
        params.VpcConfig.Ipv6AllowedForDualStack = vpc.ipv6AllowedForDualStack
      }

      if (
        Array.isArray(vpc.securityGroupIds) &&
        !vpc.securityGroupIds.some(_.isObject)
      ) {
        params.VpcConfig.SecurityGroupIds = vpc.securityGroupIds
      }

      if (Array.isArray(vpc.subnetIds) && !vpc.subnetIds.some(_.isObject)) {
        params.VpcConfig.SubnetIds = vpc.subnetIds
      }

      const didVpcChange = () => {
        const remoteConfigToCompare = {
          Ipv6AllowedForDualStack: false,
          SecurityGroupIds: [],
          SubnetIds: [],
        }
        if (remoteFunctionConfiguration.VpcConfig) {
          remoteConfigToCompare.Ipv6AllowedForDualStack =
            remoteFunctionConfiguration.VpcConfig.Ipv6AllowedForDualStack ||
            false
          remoteConfigToCompare.SecurityGroupIds = new Set(
            remoteFunctionConfiguration.VpcConfig.SecurityGroupIds || [],
          )
          remoteConfigToCompare.SubnetIds = new Set(
            remoteFunctionConfiguration.VpcConfig.SubnetIds || [],
          )
        }
        const localConfigToCompare = {
          Ipv6AllowedForDualStack:
            params.VpcConfig.Ipv6AllowedForDualStack || false,
          SecurityGroupIds: new Set(params.VpcConfig.SecurityGroupIds || []),
          SubnetIds: new Set(params.VpcConfig.SubnetIds || []),
        }
        return _.isEqual(remoteConfigToCompare, localConfigToCompare)
      }

      if (!Object.keys(params.VpcConfig).length || didVpcChange()) {
        delete params.VpcConfig
      }
    }

    const executionRole = this.provider.getCustomExecutionRole(functionObj)
    if (executionRole) {
      params.Role = await this.normalizeArnRole(executionRole)
    }

    if (params.Role === remoteFunctionConfiguration.Role) {
      delete params.Role
    }

    if (functionObj.image) {
      const imageConfig = {}
      if (_.isObject(functionObj.image)) {
        if (functionObj.image.command) {
          imageConfig.Command = functionObj.image.command
        }
        if (functionObj.image.entryPoint) {
          imageConfig.EntryPoint = functionObj.image.entryPoint
        }
        if (functionObj.image.workingDirectory) {
          imageConfig.WorkingDirectory = functionObj.image.workingDirectory
        }
      }

      if (
        !_.isEqual(
          imageConfig,
          _.get(
            remoteFunctionConfiguration,
            'ImageConfigResponse.ImageConfig',
            {},
          ),
        )
      ) {
        params.ImageConfig = imageConfig
      }
    }

    if (!Object.keys(_.omit(params, 'FunctionName')).length) {
      const noticeMessage = [
        'Function configuration did not change, so the update was skipped.',
        ' If you made changes to the service configuration and expected them to be deployed,',
        ' this most likely means that they can only be applied with a full service deployment: "serverless deploy".',
      ].join('')
      this.logger.aside(
        `${noticeMessage} ${this.loggerStyle.aside(
          `(${Math.floor(
            (Date.now() - this.serverless.pluginManager.commandRunStartTime) /
              1000,
          )}s)`,
        )}`,
      )
      return
    }

    this.progress.notice('Updating function configuration', {
      isMainEvent: true,
    })

    await this.callUpdateFunctionConfiguration(params)
    this.shouldEnsureFunctionState = true
    if (this.options['update-config']) this.logger.notice()
    this.logger.success(
      `Function configuration updated ${this.loggerStyle.aside(
        `(${Math.floor(
          (Date.now() - this.serverless.pluginManager.commandRunStartTime) /
            1000,
        )}s)`,
      )}\n`,
    )
  }

  async deployFunction() {
    const functionObject = this.serverless.service.getFunction(
      this.options.function,
    )
    const params = {
      FunctionName: this.options.functionObj.name,
    }

    if (functionObject.image) {
      const { functionImageUri, functionImageSha } =
        await this.provider.resolveImageUriAndSha(this.options.function)
      const remoteImageSha =
        this.serverless.service.provider.remoteFunctionData.Configuration
          .CodeSha256
      if (remoteImageSha === functionImageSha && !this.options.force) {
        this.logger.notice(
          `Image did not change. Function deployment skipped. ${this.loggerStyle.aside(
            `(${Math.floor(
              (Date.now() - this.serverless.pluginManager.commandRunStartTime) /
                1000,
            )}s)`,
          )}`,
        )
        return
      }
      params.ImageUri = functionImageUri
    } else {
      const artifactFileName = this.provider.naming.getFunctionArtifactName(
        this.options.function,
      )
      let artifactFilePath = this.serverless.service.package.artifact
        ? path.resolve(
            this.serverless.serviceDir,
            this.serverless.service.package.artifact,
          )
        : path.join(this.packagePath, artifactFileName)
      // check if an artifact is used in function package level
      if (_.get(functionObject, 'package.artifact')) {
        artifactFilePath = functionObject.package.artifact
      }

      const data = fs.readFileSync(artifactFilePath)

      const remoteHash =
        this.serverless.service.provider.remoteFunctionData.Configuration
          .CodeSha256
      const localHash = crypto
        .createHash('sha256')
        .update(data)
        .digest('base64')

      if (remoteHash === localHash && !this.options.force) {
        this.logger.aside(
          `Code did not change. Function deployment skipped. ${this.loggerStyle.aside(
            `(${Math.floor(
              (Date.now() - this.serverless.pluginManager.commandRunStartTime) /
                1000,
            )}s)`,
          )}`,
        )
        return
      }

      params.ZipFile = data

      const stats = fs.statSync(artifactFilePath)
      this.progress.notice(`Uploading (${filesize(stats.size)})`, {
        isMainEvent: true,
      })
    }

    await this.provider.request('Lambda', 'updateFunctionCode', params)
    this.shouldEnsureFunctionState = true
    this.logger.success(
      `Function code deployed ${this.loggerStyle.aside(
        `(${Math.floor(
          (Date.now() - this.serverless.pluginManager.commandRunStartTime) /
            1000,
        )}s)`,
      )}`,
    )
  }
}

export default AwsDeployFunction
