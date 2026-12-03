// AWS Systems Manager Cloud Extensions: attaches each function of
// `provider.cloudExtensions` and `functions.<name>.cloudExtensions` to its
// profile, and compiles the profiles, entries and roles.

import { ServerlessError } from '@serverless/util'
import {
  allowSharedRoleSync,
  approvalsKey,
  compileCloudExtensions,
  isExistingRole,
  PROFILE_VARIABLE,
  runtimeLayerArchitecture,
  wireFunctionConfig,
} from './compile.js'
import { createApprovalsResolver } from './approvals.js'
import { readCloudExtensionsInfo } from './info.js'
import { createLayerResolver } from './layer.js'
import { entryConfigPath, getResolvedCloudExtensions } from './resolve.js'
import { applyTrust } from './trust.js'

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

// An entry without approve needs the required capabilities of its version,
// read at package time: a version only CloudFormation resolves can't be read
const checkIntrinsicVersion = (extension, configPath) => {
  if (extension.approve != null || !isPlainObject(extension.version)) return
  throw new ServerlessError(
    `${configPath}.version is set with a CloudFormation intrinsic, so the Framework can't read at package time which capabilities that version requires. List them in ${configPath}.approve, or set the version as a string.`,
    'CLOUD_EXTENSIONS_INTRINSIC_VERSION',
    { stack: false },
  )
}

const profileNameOf = (attachment) =>
  attachment.mode === 'created'
    ? attachment.profile.name
    : attachment.profileName

const isResourceNotFound = (error) =>
  error?.providerError?.code === 'ResourceNotFoundException'

const PROFILE_TYPE = 'AWS::CloudExtensions::Profile'

// The architectures Lambda reports, and the runtime layer each one takes
const LAYER_ARCHITECTURES = new Set(['x86_64', 'arm64'])

// A function's configuration as a function of the given architecture: the
// layer read for it is the one `wireFunctionConfig` adds
const withArchitecture = (functionObject, architecture) =>
  architecture ? { ...functionObject, architecture } : functionObject

class AwsCloudExtensions {
  constructor(serverless, options) {
    this.serverless = serverless
    this.options = options
    this.provider = this.serverless.getProvider('aws')
    this.compiled = null

    this.hooks = {
      // Before the functions compile, so the layer and the variable count in
      // the hash that names each function's Lambda version
      'before:package:compileFunctions': async () => this.wireFunctions(),
      'after:package:compileFunctions': async () => this.compile(),
      // After resource overrides, so a function's FunctionName or Role set
      // in resources.extensions counts, and a trust policy set there is kept
      'after:aws:package:finalize:mergeCustomProviderResources': async () =>
        this.finalize(),
      // `deploy function` compiles no functions: wire the one it deploys
      // before it updates that function's configuration
      'before:deploy:function:deploy': async () => this.deployFunction(),
      'after:aws:info:gatherData': async () => this.gatherInfo(),
      'after:aws:info:displayLayers': () => this.displayInfo(),
    }
  }

  // Resolves once per package run: both hooks and the per-function roles
  // share one plan, resolved from the configuration as the user wrote it
  resolve({ refresh = false } = {}) {
    if (refresh || !this.compiled) {
      const { attachments, profiles } = getResolvedCloudExtensions(
        this.serverless,
        { refresh },
      )
      this.compiled = { plan: profiles, attachments, roles: [] }
    }
    return this.compiled
  }

  // Writes the runtime layer and AWS_CLOUDEXTENSIONS_PROFILE into the
  // configuration of each attached function, or of those of the given
  // functions that are attached. Layer counts are checked before the layer
  // is read, and the layer is read only for the wired functions. A function
  // in `architectures` gets the layer of that architecture, not of its
  // configuration's.
  async wireFunctions(functionNames, { architectures: deployed = {} } = {}) {
    // A new package or deploy function run starts a new plan
    const { attachments } = this.resolve({ refresh: true })
    const wired = [...attachments].filter(
      ([functionName]) =>
        !functionNames || functionNames.includes(functionName),
    )
    if (wired.length === 0) return

    const { service } = this.serverless
    const providerConfig = service.provider
    const architectures = new Set()
    for (const [functionName] of wired) {
      const architecture = runtimeLayerArchitecture({
        functionName,
        functionObject: withArchitecture(
          service.functions[functionName],
          deployed[functionName],
        ),
        providerConfig,
      })
      if (architecture) architectures.add(architecture)
    }
    const layerArns = await this.readLayerArns(architectures)

    for (const [functionName, attachment] of wired) {
      const functionObject = service.functions[functionName]
      const wiredObject = withArchitecture(
        functionObject,
        deployed[functionName],
      )
      wireFunctionConfig({
        functionName,
        functionObject: wiredObject,
        providerConfig,
        profileName: profileNameOf(attachment),
        layerArns,
      })
      if (wiredObject !== functionObject) {
        if (wiredObject.layers !== undefined) {
          functionObject.layers = wiredObject.layers
        }
        functionObject.environment = wiredObject.environment
      }
    }
  }

  // `deploy function` updates one function and creates no profile: it stops
  // before the function points at a profile that doesn't exist. It keeps the
  // deployed architecture, so the function gets the layer of that one.
  async deployFunction() {
    const functionName = this.options.function
    const deployedConfig =
      this.serverless.service.provider.remoteFunctionData?.Configuration
    const architecture = deployedConfig?.Architectures?.[0]
    await this.wireFunctions([functionName], {
      architectures: LAYER_ARCHITECTURES.has(architecture)
        ? { [functionName]: architecture }
        : {},
    })
    const attachment = this.compiled.attachments.get(functionName)
    if (!attachment) return
    await this.checkProfileExists(functionName, attachment)
    this.checkFirstAttachment(functionName, attachment, deployedConfig)
  }

  // A function that doesn't use Cloud Extensions yet needs what only
  // `serverless deploy` sets up: cloudextensions:SyncState on a role the
  // Framework manages, and the profile variable when the environment holds a
  // CloudFormation intrinsic, which `deploy function` doesn't apply
  checkFirstAttachment(functionName, attachment, deployedConfig) {
    if (!deployedConfig) return
    if (deployedConfig.Environment?.Variables?.[PROFILE_VARIABLE] != null) {
      return
    }
    const { service } = this.serverless
    const providerConfig = service.provider
    const functionObject = service.functions[functionName]
    const role =
      functionObject.role ?? providerConfig.iam?.role ?? providerConfig.role
    // `deploy function` sends the layers unless one is an intrinsic, and
    // skips the whole environment when a value is one
    const sendsLayers =
      !functionObject.image &&
      !(functionObject.layers ?? []).some(isPlainObject)
    const skipsEnvironment = Object.values({
      ...providerConfig.environment,
      ...functionObject.environment,
    }).some(isPlainObject)
    let reason
    if (role == null || !isExistingRole(role)) {
      reason = "the function's role gets cloudextensions:SyncState"
    } else if (sendsLayers && skipsEnvironment) {
      reason = `the function gets ${PROFILE_VARIABLE} along with the runtime layer: its environment holds a CloudFormation intrinsic, which "deploy function" doesn't apply`
    } else {
      return
    }
    const profile = profileNameOf(attachment)
    throw new ServerlessError(
      `functions.${functionName}.cloudExtensions attaches the function to ${typeof profile === 'string' ? `profile ${profile}` : 'its profile'} for the first time. Run "serverless deploy", with which ${reason}.`,
      'CLOUD_EXTENSIONS_FIRST_ATTACHMENT',
      { stack: false },
    )
  }

  // Reads one entry of the function's profile. Only AWS's answer that the
  // profile doesn't exist stops; any other error leaves the deploy as it was.
  // A profile set with a CloudFormation intrinsic isn't read.
  async checkProfileExists(functionName, attachment) {
    const profile = profileNameOf(attachment)
    if (typeof profile !== 'string') return
    try {
      await this.provider.request(
        'CloudExtensions',
        'listProfileEntries',
        { profileIdentifier: profile, maxResults: 1 },
        { sdkVersion: 3 },
      )
    } catch (error) {
      if (!isResourceNotFound(error)) return
      if (attachment.mode === 'created') {
        // The stack still lists a profile it created but that is gone, as
        // after a delete outside the stack. A deploy keeps that record, so
        // only a deploy without the profile, then one with it, creates it.
        if (await this.stackHoldsProfile(attachment.profile)) {
          throw new ServerlessError(
            `functions.${functionName}.cloudExtensions uses profile ${profile}, which the stack created but which no longer exists, perhaps deleted outside the stack. "serverless deploy" alone doesn't recreate it: remove the extensions that use it and run "serverless deploy", then restore them and run "serverless deploy" again.`,
            'CLOUD_EXTENSIONS_PROFILE_DELETED',
            { stack: false },
          )
        }
        throw new ServerlessError(
          `functions.${functionName}.cloudExtensions now uses profile ${profile}, which isn't deployed yet. Run "serverless deploy": "deploy function" doesn't create profiles.`,
          'CLOUD_EXTENSIONS_PROFILE_NOT_DEPLOYED',
          { stack: false },
        )
      }
      const ownProfile =
        this.serverless.service.functions[functionName]?.cloudExtensions
          ?.profile
      const path =
        ownProfile === profile
          ? `functions.${functionName}.cloudExtensions.profile`
          : 'provider.cloudExtensions.profile'
      throw new ServerlessError(
        `${path} names ${profile}, which doesn't exist in ${this.provider.getRegion()}. Create the profile first, or attach one that exists.`,
        'CLOUD_EXTENSIONS_ATTACHED_PROFILE_NOT_FOUND',
        { stack: false },
      )
    }
  }

  // Whether the deployed stack lists the profile's logical ID. A stack that
  // can't be read counts as one without it.
  async stackHoldsProfile(profile) {
    const logicalId = this.provider.naming.getCloudExtensionsProfileLogicalId(
      profile.ownerFunction,
    )
    try {
      let NextToken
      do {
        const page = await this.provider.request(
          'CloudFormation',
          'listStackResources',
          {
            StackName: this.provider.naming.getStackName(),
            ...(NextToken ? { NextToken } : {}),
          },
        )
        const found = (page?.StackResourceSummaries ?? []).some(
          (resource) =>
            resource.LogicalResourceId === logicalId &&
            resource.ResourceType === PROFILE_TYPE,
        )
        if (found) return true
        NextToken = page?.NextToken
      } while (NextToken)
    } catch {
      // The message for a profile not yet deployed applies
    }
    return false
  }

  async compile() {
    const { plan, attachments } = this.resolve()
    if (attachments.size === 0) return

    const { service } = this.serverless
    const providerConfig = service.provider
    const approvals = await this.readApprovals(
      plan,
      providerConfig,
      service.functions,
    )
    const { roles } = compileCloudExtensions({
      template: providerConfig.compiledCloudFormationTemplate,
      service: service.getServiceName(),
      stage: this.provider.getStage(),
      plan,
      attachments,
      naming: this.provider.naming,
      approvals,
    })
    this.compiled.roles = roles
  }

  // On the final template: the shared role's permission, then the trust
  // policies
  async finalize() {
    const attachments = this.compiled?.attachments
    if (!attachments || attachments.size === 0) return
    allowSharedRoleSync({
      template: this.template(),
      functionNames: attachments.keys(),
      naming: this.provider.naming,
    })
    await this.trust()
  }

  // Writes the trust policy of each extension role still holding its
  // placeholder, with the account and partition of the credentials
  async trust() {
    const roles = (this.compiled?.roles ?? []).filter(
      ({ logicalId, placeholder }) =>
        this.template().Resources[logicalId]?.Properties
          ?.AssumeRolePolicyDocument === placeholder,
    )
    if (roles.length === 0) return

    const { accountId, partition } = await this.provider.getAccountInfo()
    applyTrust(this.template(), roles, {
      partition,
      region: this.provider.getRegion(),
      accountId,
      service: this.serverless.service.service,
      stage: this.provider.getStage(),
      naming: this.provider.naming,
    })
  }

  // Reads the versions `serverless info` shows, only for a service that uses
  // Cloud Extensions: others make no request. Never throws: a configuration
  // that can't be resolved counts as one without Cloud Extensions.
  async gatherInfo() {
    let resolved
    try {
      resolved = this.resolve()
    } catch {
      // The package and deploy steps report configuration errors
      return
    }
    if (resolved.plan.length === 0 && resolved.attachments.size === 0) return
    try {
      this.infoLines = await readCloudExtensionsInfo({
        provider: this.provider,
        profiles: resolved.plan,
        attachments: resolved.attachments,
      })
    } catch {
      // The section is extra: a finished deploy stays finished without it
      this.infoLines = undefined
    }
  }

  displayInfo() {
    if (!this.infoLines?.length) return
    this.serverless.serviceOutputs.set('cloud extensions', this.infoLines)
  }

  template() {
    return this.serverless.service.provider.compiledCloudFormationTemplate
  }

  // The runtime layer for each of the given architectures
  async readLayerArns(architectures) {
    const { getLayerArn } = createLayerResolver(this.provider)
    const arns = await Promise.all(
      [...architectures].map(async (architecture) => [
        architecture,
        await getLayerArn(architecture),
      ]),
    )
    return Object.fromEntries(arns)
  }

  // The required approvals of each entry without `approve`, after checking
  // that a release matches the version of each entry with `approve`
  async readApprovals(profiles, providerConfig, functions) {
    const { getRequiredApprovals, checkVersion } = createApprovalsResolver(
      this.provider,
    )
    const entries = profiles.flatMap((profile) =>
      Object.entries(profile.extensions).map(([extensionId, extension]) => ({
        extensionId,
        extension,
        configPath: entryConfigPath({
          profile,
          extensionId,
          providerConfig,
          functions,
        }),
      })),
    )
    // Every entry is checked before the first request starts
    for (const { extension, configPath } of entries) {
      checkIntrinsicVersion(extension, configPath)
    }
    const reads = []
    for (const { extensionId, extension, configPath } of entries) {
      if (extension.approve != null) {
        // AWS refuses a version no release matches: stop before
        // CloudFormation does. An intrinsic is left to CloudFormation.
        if (typeof extension.version === 'string') {
          reads.push(checkVersion(extensionId, extension.version, configPath))
        }
        continue
      }
      reads.push(
        getRequiredApprovals(extensionId, extension.version, configPath).then(
          (approved) => [
            approvalsKey(extensionId, extension.version),
            approved,
          ],
        ),
      )
    }
    return new Map((await Promise.all(reads)).filter(Boolean))
  }
}

export default AwsCloudExtensions
