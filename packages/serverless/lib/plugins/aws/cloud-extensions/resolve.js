// Resolves which Cloud Extensions each function runs and which profile serves
// them, from `provider.cloudExtensions` and `functions.<name>.cloudExtensions`.
//
// - The provider's extensions apply to every function. A function merges into
//   them by extension ID: each field it sets (version, approve, settings, iam)
//   replaces the provider's, an ID set to false drops that extension, and
//   `cloudExtensions: false` drops all of them.
// - `profile` attaches an existing profile instead of a set. At provider level
//   it attaches every function that sets neither false nor its own profile.
// - Functions with a cloudFront event (Lambda@Edge) get no extensions.
// - Functions with the same merged set share one profile: the provider's set
//   is named <service>-<stage>, any other set after the alphabetically first
//   function using it.
//
// The schema only warns by default, so the checks that must stop a deploy are
// made here, such as a version written as a number or a key that isn't an
// extension ID. An extension ID without a value gets the default settings.
// Other values the schema warned about and that can't be read are skipped.

import { ServerlessError } from '@serverless/util'
import { clashingProfileName, profileName } from './names.js'

const EXTENSION_FIELDS = ['version', 'approve', 'settings', 'iam']
const PROFILE_VARIABLE = 'AWS_CLOUDEXTENSIONS_PROFILE'
// Function names can't contain `$`, so no owner function has this key
const PROVIDER_KEY = '$provider'

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const isSet = (value) => value !== undefined && value !== null

// Whether a level lists an extension: an object, or no value for defaults
const isListed = (cloudExtensions, extensionId) => {
  if (!isPlainObject(cloudExtensions)) return false
  const value = cloudExtensions[extensionId]
  return value === null || isPlainObject(value)
}

// Lambda@Edge takes no layers or environment variables, so the provider's
// extensions skip functions with a cloudFront event
const isLambdaEdge = (functionConfig) =>
  Array.isArray(functionConfig.events) &&
  functionConfig.events.some(
    (event) => isPlainObject(event) && isSet(event.cloudFront),
  )

// A profile is a name or Id, or a CloudFormation intrinsic. Anything else is
// a value the schema warned about, skipped like an absent one.
const isReadableProfile = (value) =>
  (typeof value === 'string' && value !== '') || isPlainObject(value)

// A profile as messages show it: an intrinsic as its JSON
const shown = (profile) =>
  typeof profile === 'string' ? profile : JSON.stringify(profile)

// A deep copy with object keys sorted at every depth.
const canonical = (value) => {
  if (Array.isArray(value)) return value.map(canonical)
  if (!isPlainObject(value)) return value
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonical(value[key])]),
  )
}

// The JSON that identifies a set. `approve` is a set to AWS, so its order
// doesn't make another profile.
const setKey = (set) =>
  JSON.stringify(
    canonical(
      Object.fromEntries(
        Object.entries(set).map(([id, extension]) => [
          id,
          Array.isArray(extension.approve)
            ? { ...extension, approve: [...extension.approve].sort() }
            : extension,
        ]),
      ),
    ),
  )

const pickFields = (extension) =>
  Object.fromEntries(
    EXTENSION_FIELDS.filter((field) => isSet(extension[field])).map((field) => [
      field,
      extension[field],
    ]),
  )

// YAML reads an unquoted `version: 1.10` as the number 1.1, which would
// select another release: a version must be a string. The message doesn't
// show the number, which may differ from what the user wrote. An intrinsic
// object is left to CloudFormation.
const checkVersion = (extension, path) => {
  const { version } = isPlainObject(extension) ? extension : {}
  if (!isSet(version) || typeof version === 'string') return
  if (isPlainObject(version)) return
  throw new ServerlessError(
    typeof version === 'number'
      ? `${path}.version must be a string. Quote the version as you wrote it, such as version: '1.10'.`
      : `${path}.version must be a string, such as '1.x.x' or '1.2.3'.`,
    'CLOUD_EXTENSIONS_INVALID_VERSION',
    { stack: false },
  )
}

// Every key beside `profile` is an extension ID, which contains a colon. A
// key without one is most often a block indented one level too deep.
const checkExtensionId = (key, path) => {
  if (key.includes(':')) return
  throw new ServerlessError(
    `${path}.${key} is not an extension ID. Extension IDs contain a colon, such as aws:parameterstore, and profile is the only other key. Check the indentation of ${path}.`,
    'CLOUD_EXTENSIONS_UNKNOWN_KEY',
    { stack: false },
  )
}

/**
 * Reads one level's `cloudExtensions`.
 *
 * @returns {null | { profile: any, entries: Array<[string, false | object]> }}
 *   null when the level is absent or can't be read; `entries` holds the
 *   extension IDs set to false or to an object. An extension ID without a
 *   value (`aws:parameterstore:` in YAML) counts as `{}`, the default
 *   settings.
 * @throws for a key that is neither `profile` nor an extension ID
 */
const readLevel = (cloudExtensions, path) => {
  if (!isPlainObject(cloudExtensions)) return null
  const { profile: rawProfile, ...extensions } = cloudExtensions
  const profile = isReadableProfile(rawProfile) ? rawProfile : undefined
  for (const key of Object.keys(extensions)) checkExtensionId(key, path)
  const entries = Object.entries(extensions)
    .map(([id, value]) => [id, value === null ? {} : value])
    .filter(([, value]) => value === false || isPlainObject(value))
  for (const [id, value] of entries) checkVersion(value, `${path}['${id}']`)
  if (profile !== undefined && entries.length > 0) {
    throw new ServerlessError(
      `${path} sets profile and extensions together. Use profile to attach a profile that already exists, or list extensions to have the Framework create one.`,
      'CLOUD_EXTENSIONS_PROFILE_WITH_EXTENSIONS',
      { stack: false },
    )
  }
  return { profile, entries }
}

/**
 * Where serverless.yml sets a field of an entry, for messages: the owner
 * function's extension when it sets that field or the provider doesn't list
 * the extension, else the provider's.
 *
 * @param {object} options
 * @param {ProfilePlan} options.profile
 * @param {string} options.extensionId
 * @param {object} [options.providerConfig] - `provider`
 * @param {object} [options.functions] - function configurations by name
 * @param {string} [options.field] - `version` by default
 * @returns {string} such as `functions.billing.cloudExtensions['aws:secretsmanager']`
 */
export const entryConfigPath = ({
  profile,
  extensionId,
  providerConfig,
  functions,
  field = 'version',
}) => {
  const key = `cloudExtensions['${extensionId}']`
  const providerPath = `provider.${key}`
  if (profile.ownerFunction === null) return providerPath
  const ownLevel = functions?.[profile.ownerFunction]?.cloudExtensions
  const own = isPlainObject(ownLevel) ? ownLevel[extensionId] : undefined
  const fromFunction =
    isListed(ownLevel, extensionId) &&
    ((isPlainObject(own) && isSet(own[field])) ||
      !isListed(providerConfig?.cloudExtensions, extensionId))
  return fromFunction
    ? `functions.${profile.ownerFunction}.${key}`
    : providerPath
}

const profileNameOf = (attachment) =>
  attachment.mode === 'created'
    ? attachment.profile.name
    : attachment.profileName

// A user-set AWS_CLOUDEXTENSIONS_PROFILE must name the profile the function
// attaches: the runtime loads the profile the variable names. Compared only
// when both are plain strings.
const checkProfileVariable = ({
  functionName,
  functionConfig,
  providerConfig,
  attachment,
}) => {
  const functionValue = isPlainObject(functionConfig.environment)
    ? functionConfig.environment[PROFILE_VARIABLE]
    : undefined
  const fromFunction = isSet(functionValue)
  const value = fromFunction
    ? functionValue
    : isPlainObject(providerConfig.environment)
      ? providerConfig.environment[PROFILE_VARIABLE]
      : undefined
  const profile = profileNameOf(attachment)
  if (typeof value !== 'string' || typeof profile !== 'string') return
  if (value === profile) return

  const message = fromFunction
    ? `functions.${functionName}.environment.${PROFILE_VARIABLE} names ${value}, but cloudExtensions attaches ${shown(profile)}.`
    : `provider.environment.${PROFILE_VARIABLE} names ${value}, but functions.${functionName}.cloudExtensions attaches ${shown(profile)}.`
  throw new ServerlessError(
    `${message} Remove the variable, or attach ${value} with cloudExtensions.profile: ${value}.`,
    'CLOUD_EXTENSIONS_PROFILE_VARIABLE_MISMATCH',
    { stack: false },
  )
}

/**
 * @typedef {object} ProfilePlan
 * @property {string} key - '$provider' or the owner function's name
 * @property {string} name - the profile name
 * @property {string|null} ownerFunction - null for the provider's set
 * @property {string[]} functions - the functions using it, sorted
 * @property {Object<string, {version?, approve?, settings?, iam?}>} extensions
 *   by extension ID, keys sorted
 */

/**
 * @typedef {{ mode: 'created', profile: ProfilePlan }
 *   | { mode: 'attached', profileName: string|object }} Attachment
 */

/**
 * @param {object} options
 * @param {string} options.service
 * @param {string} options.stage
 * @param {object} options.provider - the provider configuration
 * @param {object} [options.functions] - function configurations by name
 * @returns {{ attachments: Map<string, Attachment>, profiles: ProfilePlan[] }}
 *   functions without extensions have no attachment
 */
export const resolveCloudExtensions = ({
  service,
  stage,
  provider: providerConfig = {},
  functions = {},
}) => {
  const providerLevel = readLevel(
    providerConfig?.cloudExtensions,
    'provider.cloudExtensions',
  )
  const providerSet = {}
  for (const [id, extension] of providerLevel?.entries ?? []) {
    // false only has a meaning at function level
    if (extension !== false) providerSet[id] = pickFields(extension)
  }
  const providerSetJson =
    Object.keys(providerSet).length > 0 ? setKey(providerSet) : undefined

  // Per function, in alphabetical order: an attached profile, or the JSON of
  // its merged set
  const resolved = new Map()
  // setKey of the merged set -> { set, functions }, in order of each set's first function
  const sets = new Map()

  const functionNames = Object.keys(functions ?? {}).sort()
  for (const functionName of functionNames) {
    const functionConfig = functions[functionName] ?? {}
    if (functionConfig.cloudExtensions === false) continue
    const path = `functions.${functionName}.cloudExtensions`
    if (isLambdaEdge(functionConfig)) {
      if (isSet(functionConfig.cloudExtensions)) {
        throw new ServerlessError(
          `functions.${functionName} runs on Lambda@Edge, which takes no layers or environment variables. Remove ${path}, or move the code to a function without a cloudFront event.`,
          'CLOUD_EXTENSIONS_LAMBDA_EDGE',
          { stack: false },
        )
      }
      continue
    }
    const level = readLevel(functionConfig.cloudExtensions, path)

    if (level?.profile !== undefined) {
      resolved.set(functionName, {
        mode: 'attached',
        profileName: level.profile,
      })
      continue
    }

    if (providerLevel?.profile !== undefined) {
      if (level?.entries.length) {
        throw new ServerlessError(
          `${path} lists extensions, but provider.cloudExtensions attaches the existing profile ${shown(providerLevel.profile)}, which the Framework can't extend. Attach another profile with ${path}.profile, or list the extensions at provider level instead of profile.`,
          'CLOUD_EXTENSIONS_ATTACHED_PROFILE_EXTENDED',
          { stack: false },
        )
      }
      resolved.set(functionName, {
        mode: 'attached',
        profileName: providerLevel.profile,
      })
      continue
    }

    const merged = { ...providerSet }
    for (const [id, extension] of level?.entries ?? []) {
      if (extension === false) delete merged[id]
      else merged[id] = { ...merged[id], ...pickFields(extension) }
    }
    if (Object.keys(merged).length === 0) continue

    // The first function of a set, its owner, decides how the set is written
    const setJson = setKey(merged)
    if (!sets.has(setJson)) {
      sets.set(setJson, { set: canonical(merged), functions: [] })
    }
    sets.get(setJson).functions.push(functionName)
    resolved.set(functionName, setJson)
  }

  const profileBySet = new Map()
  const toPlan = (setJson, { set, functions: setFunctions }) => {
    const isProvider = setJson === providerSetJson
    const ownerFunction = isProvider ? null : setFunctions[0]
    const plan = {
      key: isProvider ? PROVIDER_KEY : ownerFunction,
      name: isProvider
        ? profileName(service, stage)
        : profileName(service, stage, ownerFunction),
      ownerFunction,
      functions: setFunctions,
      extensions: canonical(set),
    }
    profileBySet.set(setJson, plan)
    return plan
  }
  const profiles = []
  if (sets.has(providerSetJson)) {
    profiles.push(toPlan(providerSetJson, sets.get(providerSetJson)))
  }
  for (const [setJson, entry] of sets) {
    if (setJson !== providerSetJson) profiles.push(toPlan(setJson, entry))
  }
  // Two names can normalize alike (owners a_b and a-b). The provider profile,
  // then the alphabetically first owner, keeps the name.
  const takenNames = new Set()
  for (const plan of profiles) {
    if (takenNames.has(plan.name)) {
      plan.name = clashingProfileName(service, stage, plan.ownerFunction)
    }
    takenNames.add(plan.name)
  }

  const attachments = new Map()
  for (const [functionName, resolution] of resolved) {
    const attachment =
      typeof resolution === 'string'
        ? { mode: 'created', profile: profileBySet.get(resolution) }
        : resolution
    checkProfileVariable({
      functionName,
      functionConfig: functions[functionName] ?? {},
      providerConfig: providerConfig ?? {},
      attachment,
    })
    attachments.set(functionName, attachment)
  }

  return { attachments, profiles }
}

// One resolution per serverless instance, shared by the plugin and the
// per-function roles
const resolvedByServerless = new WeakMap()

// Neither level sets cloudExtensions: no function has an attachment
const isUnused = ({ provider, functions }) =>
  !isSet(provider?.cloudExtensions) &&
  Object.values(functions ?? {}).every(
    (functionConfig) => !isSet(functionConfig?.cloudExtensions),
  )

/**
 * The service's resolution, from the configuration as the user wrote it: the
 * first call resolves, later calls return the same result.
 *
 * @param {object} serverless
 * @param {object} [options]
 * @param {boolean} [options.refresh] - resolve again, for a new package run
 * @returns {{ attachments: Map<string, Attachment>, profiles: ProfilePlan[] }}
 */
export const getResolvedCloudExtensions = (
  serverless,
  { refresh = false } = {},
) => {
  if (refresh || !resolvedByServerless.has(serverless)) {
    const { service } = serverless
    resolvedByServerless.set(
      serverless,
      isUnused(service)
        ? { attachments: new Map(), profiles: [] }
        : resolveCloudExtensions({
            service: service.getServiceName(),
            stage: serverless.getProvider('aws').getStage(),
            provider: service.provider,
            functions: service.functions,
          }),
    )
  }
  return resolvedByServerless.get(serverless)
}
