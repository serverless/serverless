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

const hasRuntimeLayer = (layers) =>
  layers.some(
    (layer) => typeof layer === 'string' && RUNTIME_LAYER_PATTERN.test(layer),
  )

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

/**
 * The runtime layer a function's configuration needs, checked before the
 * layer is read.
 *
 * @param {object} options
 * @param {string} options.functionName
 * @param {object} options.functionObject - `functions.<name>`
 * @param {object} options.providerConfig - `provider`
 * @returns {'x86_64' | 'arm64' | null} its architecture, x86_64 unless
 *   arm64; null for an image function or one that lists a runtime layer
 * @throws at five layers
 */
export const runtimeLayerArchitecture = ({
  functionName,
  functionObject,
  providerConfig,
}) => {
  if (isSet(functionObject.image)) return null
  const layers = configuredLayers(functionObject, providerConfig)
  if (hasRuntimeLayer(layers)) return null
  checkLayerRoom(layers, functionName)
  const architecture =
    functionObject.architecture ?? providerConfig.architecture
  return architecture === 'arm64' ? 'arm64' : 'x86_64'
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
  // Extension IDs normalize to logical IDs: two that differ only in
  // punctuation would write the same entry and role
  const extensionByLogicalId = new Map()
  for (const [extensionId, extension] of Object.entries(profile.extensions)) {
    const entryLogicalId = naming.getCloudExtensionsEntryLogicalId(
      extensionId,
      profile.ownerFunction,
    )
    const sameLogicalId = extensionByLogicalId.get(entryLogicalId)
    if (sameLogicalId !== undefined) {
      throw new ServerlessError(
        `Extensions ${sameLogicalId} and ${extensionId} of profile ${profile.name} both get the CloudFormation logical ID ${entryLogicalId}, so one would replace the other. Use only one of them in the same profile.`,
        'CLOUD_EXTENSIONS_DUPLICATE_LOGICAL_ID',
        { stack: false },
      )
    }
    extensionByLogicalId.set(entryLogicalId, extensionId)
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
  const getAtt = isPlainObject(role) ? role['Fn::GetAtt'] : undefined
  const target = Array.isArray(getAtt)
    ? getAtt[0]
    : typeof getAtt === 'string'
      ? getAtt.split('.')[0]
      : undefined
  return target === SHARED_ROLE_LOGICAL_ID
}

// As the X-Ray permission in compile/functions.js
const allowSharedRoleSync = (resources) => {
  const statements =
    resources[SHARED_ROLE_LOGICAL_ID]?.Properties?.Policies?.[0]?.PolicyDocument
  if (!statements) return
  statements.Statement = _.unionWith(
    statements.Statement ?? [],
    [SYNC_STATE_STATEMENT],
    _.isEqual,
  )
}

/**
 * Compiles the Cloud Extensions resources, makes each function of a created
 * profile depend on its entries and lets the shared role sync profiles,
 * changing `template` in place. The layer and the variable are written
 * before, by `wireFunctionConfig`.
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
 * @param {(functionName: string) => boolean} [options.usesDedicatedRole] -
 *   whether a function gets a role of its own after the functions compile,
 *   such as one with iam.role.statements; its compiled Role still names the
 *   shared role here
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
  usesDedicatedRole = () => false,
}) => {
  const resources = template.Resources
  const roles = []
  const entriesByProfile = new Map()
  for (const profile of plan) {
    const compiled = compileProfile({
      resources,
      service,
      stage,
      profile,
      naming,
      approvals,
    })
    entriesByProfile.set(profile, compiled.entryLogicalIds)
    roles.push(...compiled.roles)
  }

  let sharedRoleAttached = false
  for (const [functionName, attachment] of attachments) {
    const resource = resources[naming.getLambdaLogicalId(functionName)]
    if (!resource) continue
    if (usesSharedRole(resource) && !usesDedicatedRole(functionName)) {
      sharedRoleAttached = true
    }
    if (attachment.mode !== 'created') continue
    dependOnEntries(resource, entriesByProfile.get(attachment.profile))
  }

  // Only functions on the shared role need it to sync their profile
  if (sharedRoleAttached) allowSharedRoleSync(resources)

  return { roles }
}
