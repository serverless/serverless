// What to do about a Cloud Extensions deploy failure, added under AWS's
// message:
//
// - A profile entry AWS refused: per error in AWS's response body, the
//   approval to add or remove, the setting CloudFormation sent as a string,
//   or the Secrets Manager SSRF token to set; or the version no release
//   matches.
// - A profile whose name already exists, or one past the account's profile
//   limit.
// - A function on a capacity provider whose extension didn't start.
//
// Only resources the Framework writes for cloudExtensions get a hint. A hint
// never replaces the failure: anything unexpected adds nothing.

import { entryConfigPath, getResolvedCloudExtensions } from './resolve.js'

const ENTRY_TYPE = 'AWS::CloudExtensions::ProfileEntry'
const PROFILE_TYPE = 'AWS::CloudExtensions::Profile'
const FUNCTION_TYPE = 'AWS::Lambda::Function'
const SECRETS_MANAGER = 'aws:secretsmanager'
const SSRF_TOKEN_FIELD = 'settings.security.ssrfToken'
// AWS names the whole group when settings.security is absent
const SSRF_TOKEN_FIELDS = new Set([SSRF_TOKEN_FIELD, 'settings.security'])
const BODY_MARKER = 'Response body: '

const APPROVE_FALLBACK =
  'or remove approve to have the Framework approve required capabilities.'

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

/**
 * The JSON object after `Response body: ` in a reason, if it parses.
 *
 * @param {string} reason
 * @returns {object | undefined}
 */
const responseBody = (reason) => {
  const start = reason.indexOf(`${BODY_MARKER}{`)
  if (start === -1) return undefined
  const from = start + BODY_MARKER.length
  let depth = 0
  let inString = false
  for (let index = from; index < reason.length; index++) {
    const char = reason[index]
    if (inString) {
      if (char === '\\') index++
      else if (char === '"') inString = false
    } else if (char === '"') inString = true
    else if (char === '{') depth++
    else if (char === '}' && --depth === 0) {
      return JSON.parse(reason.slice(from, index + 1))
    }
  }
  return undefined
}

// The approvals hints. With approve set, the user lists the approvals and can
// also leave them to the Framework, unless removing the list would bring back
// the provider's; without it, the Framework sent the approvals it read, so
// only a list of the user's own changes them.
const approveHint = (
  problem,
  capability,
  { extensionId, pathOf, approveSet, approveInherited },
) => {
  const path = `${pathOf('approve')}.approve`
  const fallback = approveInherited ? '.' : `, ${APPROVE_FALLBACK}`
  if (problem === 'REQUIRED_CAPABILITY_REQUIRES_APPROVAL') {
    return approveSet
      ? `Add ${capability} to ${path}${fallback}`
      : `Set ${path} to the capabilities ${extensionId} requires, including ${capability}.`
  }
  if (problem === 'UNKNOWN_CAPABILITY') {
    return approveSet
      ? `${capability} is not a capability of ${extensionId}. Remove it from ${path}${fallback}`
      : `${capability} is not a capability of ${extensionId}. Set ${path} to the capabilities ${extensionId} requires.`
  }
  return undefined
}

const entryErrorHint = (error, entry) => {
  const { extensionId, pathOf } = entry
  const semantic = error?.semanticError
  if (semantic?.item === 'approve' && typeof semantic.value === 'string') {
    const hint = approveHint(semantic.problem, semantic.value, entry)
    if (hint) return hint
  }
  const constraint = error?.fieldConstraint
  const field = constraint?.field
  if (typeof field !== 'string') return undefined
  if (
    typeof constraint.constraint === 'string' &&
    constraint.constraint.startsWith('type(') &&
    field.startsWith('settings.')
  ) {
    return `CloudFormation sent ${field} to Cloud Extensions as a string. Remove the setting to use the extension's default, or set it with the AWS CLI until AWS accepts it through CloudFormation.`
  }
  if (
    constraint.constraint === 'required' &&
    SSRF_TOKEN_FIELDS.has(field) &&
    extensionId === SECRETS_MANAGER
  ) {
    return `Set ${pathOf('settings')}.${SSRF_TOKEN_FIELD}. The SDK path doesn't use it; it guards Secrets Manager's raw HTTP routes.`
  }
  return undefined
}

// AWS refuses an AUTOMATIC selector that matches no current release. Only a
// selector serverless.yml sets as a string is named: AWS's identifier can be
// the extension ID rather than a version.
const versionHint = (resource, body, { extensionId, pathOf }) => {
  if (body?.resourceType !== 'ExtensionVersion') return undefined
  const selector = resource.Properties?.VersionPolicy?.VersionSelector
  if (typeof selector !== 'string') return undefined
  return `No release of ${extensionId} matches version ${selector}. Set ${pathOf('version')}.version to a released version or a range that includes one.`
}

const entryHint = (resource, reason, entry) => {
  const body = responseBody(reason)
  const errors = body?.errors
  if (!Array.isArray(errors)) return versionHint(resource, body, entry)
  const hints = new Set(
    errors.map((error) => entryErrorHint(error, entry)).filter(Boolean),
  )
  return hints.size > 0 ? [...hints].join('\n') : undefined
}

const profileHint = (resource, reason, profileCount) => {
  if (/AlreadyExists|ConflictException/.test(reason)) {
    const name = resource.Properties?.Name
    if (typeof name !== 'string') return undefined
    return `A Cloud Extensions profile named ${name} already exists in this account and Region, made by hand or by another service. Deploy under another service or stage name, attach it with cloudExtensions.profile: ${name} if it is meant to be shared, or delete it once nothing uses it.`
  }
  if (/ServiceLimitExceeded|ServiceQuotaExceededException/.test(reason)) {
    return `AWS allows 25 Cloud Extensions profiles per account and Region, and this service adds ${profileCount}. Functions with the same cloudExtensions share a profile: give more functions the same set, attach an existing profile with cloudExtensions.profile, or deploy to another account or Region.`
  }
  return undefined
}

const managedInstancesHint = (serverless, naming, logicalId, attachments) => {
  const { service } = serverless
  const functionName = service
    .getAllFunctions()
    .find((name) => naming.getLambdaLogicalId(name) === logicalId)
  if (functionName === undefined || !attachments.has(functionName)) {
    return undefined
  }
  if (!service.getFunction(functionName)?.capacityProvider) return undefined
  return `The Cloud Extensions runtime doesn't start on Lambda Managed Instances yet. Set functions.${functionName}.cloudExtensions: false, or run the function without a capacity provider.`
}

// The profiles and entries the Framework writes, by logical ID
const frameworkResources = (profiles, naming) =>
  new Map(
    profiles.flatMap((profile) => [
      [
        naming.getCloudExtensionsProfileLogicalId(profile.ownerFunction),
        { profile },
      ],
      ...Object.keys(profile.extensions).map((extensionId) => [
        naming.getCloudExtensionsEntryLogicalId(
          extensionId,
          profile.ownerFunction,
        ),
        { profile, extensionId },
      ]),
    ]),
  )

// What the entry hints name: where serverless.yml sets each field of the
// entry, whether it lists approve, and whether a function's list replaces
// one the provider sets, which removing the function's list brings back
const entryContext = (serverless, { profile, extensionId }) => {
  const { provider, functions } = serverless.service
  const extension = profile.extensions[extensionId]
  const pathOf = (field) =>
    entryConfigPath({
      profile,
      extensionId,
      providerConfig: provider,
      functions,
      field,
    })
  const providerExtension = isPlainObject(provider?.cloudExtensions)
    ? provider.cloudExtensions[extensionId]
    : undefined
  return {
    extensionId,
    approveSet: isPlainObject(extension) && extension.approve != null,
    approveInherited:
      pathOf('approve').startsWith('functions.') &&
      isPlainObject(providerExtension) &&
      providerExtension.approve != null,
    pathOf,
  }
}

const failureContext = (serverless, event) => {
  const type = event?.ResourceType
  const reason = event?.ResourceStatusReason
  const logicalId = event?.LogicalResourceId
  if (typeof reason !== 'string' || typeof logicalId !== 'string') {
    return undefined
  }
  if (![ENTRY_TYPE, PROFILE_TYPE, FUNCTION_TYPE].includes(type)) {
    return undefined
  }
  if (type === FUNCTION_TYPE && !reason.includes('ExtensionInitError')) {
    return undefined
  }

  const naming = serverless.getProvider('aws').naming
  const { attachments, profiles } = getResolvedCloudExtensions(serverless)
  if (type === FUNCTION_TYPE) {
    return managedInstancesHint(serverless, naming, logicalId, attachments)
  }

  const written = frameworkResources(profiles, naming).get(logicalId)
  if (!written) return undefined
  const resource =
    serverless.service.provider.compiledCloudFormationTemplate.Resources[
      logicalId
    ]
  if (resource?.Type !== type) return undefined
  if (type !== ENTRY_TYPE) return profileHint(resource, reason, profiles.length)
  if (written.extensionId === undefined) return undefined
  return entryHint(resource, reason, entryContext(serverless, written))
}

/**
 * The hint for a failed stack event of a Cloud Extensions resource or of a
 * function on a capacity provider that runs them.
 *
 * @param {object} serverless
 * @param {object} event - a CloudFormation stack event
 * @returns {string | undefined} one line per matched error
 */
export const getCloudExtensionsFailureContext = (serverless, event) => {
  try {
    return failureContext(serverless, event)
  } catch {
    // The hint is extra: an unreadable configuration or template adds none
    return undefined
  }
}
