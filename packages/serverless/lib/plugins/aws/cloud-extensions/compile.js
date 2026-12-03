// Wires each attached function to its profile and writes the Cloud Extensions
// resources into the compiled template:
//
// - Before the functions compile, each attached function's configuration
//   gets the runtime layer for its architecture (not on images, which bring
//   the runtime themselves) and the profile name in
//   AWS_CLOUDEXTENSIONS_PROFILE. Written there, both count in the hash that
//   names the function's Lambda version, so a change to them publishes a new
//   version.
// - After, one AWS::CloudExtensions::Profile per profile the Framework
//   creates, one AWS::CloudExtensions::ProfileEntry per extension in it, and
//   one AWS::IAM::Role per entry whose iam.role is an object. The role's trust
//   is written later, once function names and roles are final: until then it
//   holds a placeholder. Each function depends on its profile's entries, so
//   it never starts on a profile that doesn't exist yet.
// - The shared function role may sync profiles, when an attached function
//   runs with it and gets no role of its own later. Functions never get
//   sts:AssumeRole: the runtime assumes entry roles for them.

import _ from 'lodash'
import { ServerlessError } from '@serverless/util'
import { resolveExecutionRoleRef } from '../lib/execution-role.js'
import { profileDescription } from './names.js'

export const PROFILE_VARIABLE = 'AWS_CLOUDEXTENSIONS_PROFILE'
export const RUNTIME_LAYER_PATTERN = /:layer:CloudExtensions-(x86_64|arm64):/
export const SYNC_STATE_STATEMENT = {
  Effect: 'Allow',
  Action: ['cloudextensions:SyncState'],
  Resource: ['*'],
}

const LAYER_LIMIT = 5
const SHARED_ROLE_LOGICAL_ID = 'IamRoleLambdaExecution'
const EXACT_VERSION = /^\d+\.\d+\.\d+$/

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const isSet = (value) => value !== undefined && value !== null

/**
 * The key of an extension's required approvals in the `approvals` map.
 *
 * @param {string} extensionId
 * @param {string} [version]
 * @returns {string} `<id>@<version>`, `<id>@` without a version
 */
export const approvalsKey = (extensionId, version) =>
  `${extensionId}@${version ?? ''}`

/**
 * An exact version (three numbers) pins it, any other selector follows new
 * releases. AWS takes both fields together.
 *
 * @param {string} [version]
 * @returns {{ UpdateStrategy: 'AUTOMATIC' | 'MANUAL', VersionSelector: string } | undefined}
 */
export const versionPolicy = (version) =>
  isSet(version)
    ? {
        UpdateStrategy: EXACT_VERSION.test(version) ? 'MANUAL' : 'AUTOMATIC',
        VersionSelector: version,
      }
    : undefined

// The architectures of the runtime layers `layers` lists
const runtimeLayersIn = (layers) =>
  layers.flatMap((layer) => {
    const match =
      typeof layer === 'string' ? RUNTIME_LAYER_PATTERN.exec(layer) : null
    return match ? [match[1]] : []
  })

const hasRuntimeLayer = (layers) => runtimeLayersIn(layers).length > 0

const checkLayerRoom = (layers, functionName) => {
  if (layers.length >= LAYER_LIMIT) {
    throw new ServerlessError(
      `functions.${functionName} has 5 layers, the Lambda limit, and Cloud Extensions adds its runtime as a layer. Remove a layer or set functions.${functionName}.cloudExtensions: false.`,
      'CLOUD_EXTENSIONS_TOO_MANY_LAYERS',
      { stack: false },
    )
  }
}

/**
 * Adds the runtime layer to a function's layers.
 *
 * @param {Array|undefined} layers - the function's layers
 * @param {string} arn - the runtime layer for its architecture
 * @param {string} functionName - as in serverless.yml, for the error
 * @returns {Array} `layers` itself when it already lists a runtime layer of
 *   either architecture, else a new list ending with `arn`
 */
export const attachLayer = (layers, arn, functionName) => {
  const current = layers ?? []
  if (hasRuntimeLayer(current)) return current
  checkLayerRoom(current, functionName)
  return [...current, arn]
}

// The layers a function's configuration runs with: its own, else the
// provider's, as compile/functions.js reads them
const configuredLayers = (functionObject, providerConfig) =>
  functionObject.layers ?? providerConfig.layers ?? []

const layersPath = (functionObject, functionName) =>
  isSet(functionObject.layers)
    ? `functions.${functionName}.layers`
    : 'provider.layers'

/**
 * The runtime layer a function's configuration needs, checked before the
 * layer is read.
 *
 * @param {object} options
 * @param {string} options.functionName
 * @param {object} options.functionObject - `functions.<name>`
 * @param {object} options.providerConfig - `provider`
 * @returns {'x86_64' | 'arm64' | null} its architecture, x86_64 unless
 *   arm64; null for an image function or one that lists the runtime layer
 *   for its architecture only
 * @throws at five layers, and when the layers list the runtime layer for the
 *   other architecture, also next to the one for its own
 */
export const runtimeLayerArchitecture = ({
  functionName,
  functionObject,
  providerConfig,
}) => {
  if (isSet(functionObject.image)) return null
  const layers = configuredLayers(functionObject, providerConfig)
  const architecture =
    (functionObject.architecture ?? providerConfig.architecture) === 'arm64'
      ? 'arm64'
      : 'x86_64'
  const listed = runtimeLayersIn(layers)
  const other = listed.find(
    (listedArchitecture) => listedArchitecture !== architecture,
  )
  if (other) {
    throw new ServerlessError(
      `functions.${functionName} runs on ${architecture}, but ${layersPath(functionObject, functionName)} lists the Cloud Extensions runtime layer for ${other}. List the ${architecture} runtime layer in functions.${functionName}.layers, or remove the ${other} one to have the Framework add the layer for ${architecture}.`,
      'CLOUD_EXTENSIONS_RUNTIME_LAYER_ARCHITECTURE',
      { stack: false },
    )
  }
  if (listed.length > 0) return null
  checkLayerRoom(layers, functionName)
  return architecture
}

/**
 * Writes the runtime layer and AWS_CLOUDEXTENSIONS_PROFILE into a function's
 * configuration, as new values: the provider's layers and environment, and
 * lists other functions share, stay as they are.
 *
 * @param {object} options
 * @param {string} options.functionName
 * @param {object} options.functionObject - `functions.<name>`, changed
 * @param {object} options.providerConfig - `provider`
 * @param {string|object} options.profileName
 * @param {{ x86_64?: string, arm64?: string }} options.layerArns
 */
export const wireFunctionConfig = ({
  functionName,
  functionObject,
  providerConfig,
  profileName,
  layerArns,
}) => {
  const architecture = runtimeLayerArchitecture({
    functionName,
    functionObject,
    providerConfig,
  })
  if (architecture) {
    const arn = layerArns[architecture]
    if (!arn) {
      throw new ServerlessError(
        `No Cloud Extensions layer was read for ${architecture}.`,
        'CLOUD_EXTENSIONS_INTERNAL_ERROR',
        { stack: false },
      )
    }
    functionObject.layers = attachLayer(
      configuredLayers(functionObject, providerConfig),
      arn,
      functionName,
    )
  }
  functionObject.environment = {
    ...functionObject.environment,
    [PROFILE_VARIABLE]: profileName,
  }
}

// An existing role: an ARN or logical name, or Fn::GetAtt, Fn::ImportValue
// or Fn::Sub. Any other object describes a role for the Framework to create.
export const isExistingRole = (role) =>
  typeof role === 'string' ||
  (isPlainObject(role) &&
    Object.keys(role).some((key) => key === 'Ref' || key.startsWith('Fn::')))

const roleResource = ({ role, profile, extensionId, placeholder }) => {
  const properties = {
    Path: role.path ?? '/',
    ...(isSet(role.name) ? { RoleName: role.name } : {}),
    AssumeRolePolicyDocument: placeholder,
    ...(isSet(role.managedPolicies)
      ? { ManagedPolicyArns: role.managedPolicies }
      : {}),
    ...(isSet(role.permissionsBoundary)
      ? { PermissionsBoundary: role.permissionsBoundary }
      : {}),
    ...(isPlainObject(role.tags)
      ? {
          Tags: Object.entries(role.tags).map(([Key, Value]) => ({
            Key,
            Value,
          })),
        }
      : {}),
  }
  if (Array.isArray(role.statements) && role.statements.length > 0) {
    properties.Policies = [
      {
        PolicyName: `${profile.name}-${extensionId.split(':')[1]}`,
        PolicyDocument: { Version: '2012-10-17', Statement: role.statements },
      },
    ]
  }
  return { Type: 'AWS::IAM::Role', Properties: properties }
}

const requiredApprovals = (approvals, extensionId, version) => {
  const key = approvalsKey(extensionId, version)
  if (!approvals.has(key)) {
    throw new ServerlessError(
      `No required approvals were read for ${key}.`,
      'CLOUD_EXTENSIONS_INTERNAL_ERROR',
      { stack: false },
    )
  }
  return approvals.get(key)
}

// Logical IDs join the owner function's name and the extension ID without
// punctuation, so two extensions, in one profile or in two, can map to the
// same entry and role. The role's logical ID differs from the entry's only
// in its suffix, so checking entries covers both.
const claimLogicalId = (claimed, logicalId, { extensionId, profile }) => {
  const other = claimed.get(logicalId)
  claimed.set(logicalId, { extensionId, profile })
  if (other === undefined) return
  if (other.profile === profile) {
    throw new ServerlessError(
      `Extensions ${other.extensionId} and ${extensionId} of profile ${profile.name} both get the CloudFormation logical ID ${logicalId}, so one would replace the other. Use only one of them in the same profile.`,
      'CLOUD_EXTENSIONS_DUPLICATE_LOGICAL_ID',
      { stack: false },
    )
  }
  const owner = profile.ownerFunction ?? other.profile.ownerFunction
  throw new ServerlessError(
    `Extension ${other.extensionId} of profile ${other.profile.name} and extension ${extensionId} of profile ${profile.name} both get the CloudFormation logical ID ${logicalId}, so one would replace the other. Rename function ${owner}, or use only one of the two extensions.`,
    'CLOUD_EXTENSIONS_DUPLICATE_LOGICAL_ID',
    { stack: false },
  )
}

/**
 * Writes one profile, its entries and their roles.
 *
 * @returns {{ entryLogicalIds: string[], roles: object[] }}
 */
const compileProfile = ({
  resources,
  service,
  stage,
  profile,
  naming,
  approvals,
  claimed,
}) => {
  const profileLogicalId = naming.getCloudExtensionsProfileLogicalId(
    profile.ownerFunction,
  )
  resources[profileLogicalId] = {
    Type: 'AWS::CloudExtensions::Profile',
    Properties: {
      Name: profile.name,
      Description: profileDescription(service, stage, profile.functions),
    },
  }

  const entryLogicalIds = []
  const roles = []
  for (const [extensionId, extension] of Object.entries(profile.extensions)) {
    const entryLogicalId = naming.getCloudExtensionsEntryLogicalId(
      extensionId,
      profile.ownerFunction,
    )
    claimLogicalId(claimed, entryLogicalId, { extensionId, profile })
    const policy = versionPolicy(extension.version)
    const properties = {
      ProfileId: { 'Fn::GetAtt': [profileLogicalId, 'Id'] },
      ExtensionId: extensionId,
      ...(policy ? { VersionPolicy: policy } : {}),
      Approve: isSet(extension.approve)
        ? extension.approve
        : requiredApprovals(approvals, extensionId, extension.version),
      ...(isSet(extension.settings) ? { Settings: extension.settings } : {}),
    }

    const role = extension.iam?.role
    if (isExistingRole(role)) {
      properties.ExecutionRole = resolveExecutionRoleRef(role).arn
    } else if (isPlainObject(role)) {
      const roleLogicalId = naming.getCloudExtensionsRoleLogicalId(
        extensionId,
        profile.ownerFunction,
      )
      // Replaced with the real trust policy once functions are final
      const placeholder = { Version: '2012-10-17', Statement: [] }
      resources[roleLogicalId] = roleResource({
        role,
        profile,
        extensionId,
        placeholder,
      })
      properties.ExecutionRole = { 'Fn::GetAtt': [roleLogicalId, 'Arn'] }
      roles.push({
        logicalId: roleLogicalId,
        profile,
        extensionId,
        placeholder,
      })
    }

    resources[entryLogicalId] = {
      Type: 'AWS::CloudExtensions::ProfileEntry',
      Properties: properties,
    }
    entryLogicalIds.push(entryLogicalId)
  }
  return { entryLogicalIds, roles }
}

const dependOnEntries = (resource, entryLogicalIds) => {
  const dependsOn = isSet(resource.DependsOn)
    ? [].concat(resource.DependsOn)
    : []
  resource.DependsOn = _.union(dependsOn, entryLogicalIds)
}

// Whether a compiled function runs with the shared role, as
// compile/functions.js writes it when the function sets no role
const usesSharedRole = (resource) => {
  const role = resource?.Properties?.Role
  if (role === SHARED_ROLE_LOGICAL_ID) return true
  if (
    isPlainObject(role) &&
    role['Fn::Sub'] === `\${${SHARED_ROLE_LOGICAL_ID}.Arn}`
  ) {
    return true
  }
  const getAtt = isPlainObject(role) ? role['Fn::GetAtt'] : undefined
  const target = Array.isArray(getAtt)
    ? getAtt[0]
    : typeof getAtt === 'string'
      ? getAtt.split('.')[0]
      : undefined
  return target === SHARED_ROLE_LOGICAL_ID
}

/**
 * Lets the shared role sync profiles when an attached function runs with it,
 * as the X-Ray permission in compile/functions.js. Runs on the final
 * template, so a role set by roles-per-function or `resources.extensions`
 * counts; changes `template` in place.
 *
 * @param {object} options
 * @param {object} options.template - the final CloudFormation template
 * @param {Iterable<string>} options.functionNames - the attached functions
 * @param {object} options.naming - the provider's naming
 */
export const allowSharedRoleSync = ({ template, functionNames, naming }) => {
  const resources = template.Resources
  const statements =
    resources[SHARED_ROLE_LOGICAL_ID]?.Properties?.Policies?.[0]?.PolicyDocument
  if (!statements) return
  const attachedUsesSharedRole = [...functionNames].some((functionName) =>
    usesSharedRole(resources[naming.getLambdaLogicalId(functionName)]),
  )
  if (!attachedUsesSharedRole) return
  statements.Statement = _.unionWith(
    statements.Statement ?? [],
    [_.cloneDeep(SYNC_STATE_STATEMENT)],
    _.isEqual,
  )
}

/**
 * Compiles the Cloud Extensions resources and makes each function of a
 * created profile depend on its entries, changing `template` in place. The
 * layer and the variable are written before, by `wireFunctionConfig`, and
 * the shared role's permission after, by `allowSharedRoleSync`.
 *
 * @param {object} options
 * @param {object} options.template - the compiled CloudFormation template
 * @param {string} options.service
 * @param {string} options.stage
 * @param {import('./resolve.js').ProfilePlan[]} options.plan - the profiles
 *   to create
 * @param {Map<string, import('./resolve.js').Attachment>} options.attachments
 * @param {object} options.naming - the provider's naming
 * @param {Map<string, string[]>} options.approvals - by `approvalsKey`, the
 *   required approvals of each entry without `approve`
 * @returns {{ roles: Array<{ logicalId: string, profile: object, extensionId: string, placeholder: object }> }}
 *   the roles created, each with the trust placeholder written into it
 */
export const compileCloudExtensions = ({
  template,
  service,
  stage,
  plan,
  attachments,
  naming,
  approvals,
}) => {
  const resources = template.Resources
  const roles = []
  const entriesByProfile = new Map()
  // Entry logical IDs across every profile in the stack
  const claimed = new Map()
  for (const profile of plan) {
    const compiled = compileProfile({
      resources,
      service,
      stage,
      profile,
      naming,
      approvals,
      claimed,
    })
    entriesByProfile.set(profile, compiled.entryLogicalIds)
    roles.push(...compiled.roles)
  }

  for (const [functionName, attachment] of attachments) {
    const resource = resources[naming.getLambdaLogicalId(functionName)]
    if (!resource || attachment.mode !== 'created') continue
    dependOnEntries(resource, entriesByProfile.get(attachment.profile))
  }

  return { roles }
}
