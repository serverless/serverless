/**
 * Pure builder for the `cloudExtensions` block of the
 * sfcore.analysis.generated.v1 analytics event. Consumed by the sf-core
 * framework runner's getAnalysisEventDetails(), like the web apps block
 * (`../web-apps/analytics.js`), whose contract this mirrors:
 *
 *  - Fixed keys and closed vocabularies only — never function, profile,
 *    role, parameter or service names. Extension IDs outside the known
 *    `aws:` ones count as `other`.
 *  - Explicit-only: counted only when set in serverless.yml.
 *  - Omit-empty: absent key ≡ 0; `{}` when no function is attached.
 *  - HARD REQUIREMENT: total function — never throws. Every config read
 *    happens inside the try/catch; a throw escaping into the runner would
 *    abort finalization and drop the billing usage event.
 */

import naming from '../lib/naming.js'
import { isExistingRole, versionPolicy } from './compile.js'
import { resolveCloudExtensions } from './resolve.js'

const KNOWN_EXTENSIONS = [
  'aws:parameterstore',
  'aws:secretsmanager',
  'aws:appconfig',
]

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

const isSet = (value) => value !== undefined && value !== null

/** Set, not false and not an empty object, array or string. */
const isDeclared = (value) =>
  isSet(value) &&
  value !== false &&
  value !== '' &&
  !(Array.isArray(value) && value.length === 0) &&
  !(isObj(value) && Object.keys(value).length === 0)

/**
 * The fixed-key object of the positive counts, or `undefined` when every
 * count is 0.
 *
 * @param {Record<string, number|object|undefined>} counts - nested groups
 *   are already reduced
 * @returns {Record<string, number|object>|undefined}
 */
const positiveCounts = (counts) => {
  const out = {}
  for (const [key, value] of Object.entries(counts)) {
    if (typeof value === 'number' ? value > 0 : value !== undefined) {
      out[key] = value
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

const countBy = (keys) => {
  const counts = {}
  for (const key of keys) counts[key] = (counts[key] ?? 0) + 1
  return counts
}

const VERSION_KINDS = { AUTOMATIC: 'range', MANUAL: 'exact' }

const versionKindOf = (version) =>
  VERSION_KINDS[versionPolicy(version)?.UpdateStrategy] ?? 'omitted'

/** `role` for a role the Framework creates, as compile.js decides. */
const iamKindOf = (role) => {
  if (isExistingRole(role)) return 'existingRole'
  return isObj(role) ? 'role' : 'none'
}

/**
 * The text of a trust condition value: a plain ARN, or the template of the
 * Fn::Sub trust.js writes.
 */
const arnText = (value) => {
  if (typeof value === 'string') return value
  const sub = isObj(value) ? value['Fn::Sub'] : undefined
  if (typeof sub === 'string') return sub
  return Array.isArray(sub) && typeof sub[0] === 'string' ? sub[0] : ''
}

/**
 * The trust shape trust.js wrote into a role's policy, or undefined for any
 * other policy (the placeholder, or one set in resources).
 */
const trustShapeOf = (document) => {
  const statement = isObj(document) ? document.Statement?.[0] : undefined
  const arnLike = isObj(statement?.Condition?.ArnLike)
    ? statement.Condition.ArnLike
    : undefined
  if (!arnLike || !isSet(arnLike['lambda:SourceFunctionArn'])) return undefined
  const principals = arnLike['aws:PrincipalArn']
  if (!isSet(principals)) {
    return Array.isArray(arnLike['lambda:SourceFunctionArn'])
      ? 'functions'
      : undefined
  }
  return [].concat(principals).some((value) => arnText(value).includes('*'))
    ? 'rolePattern'
    : 'roles'
}

/**
 * Runner-facing entry: takes the full service config and the compiled
 * template, and returns a spreadable details fragment —
 * `{ cloudExtensions: <block> }` when a function is attached, `{}` otherwise.
 *
 * @param {object} config - the service configuration
 * @param {object} [compiledCloudFormationTemplate] - read for the trust shape
 *   of each extension role the Framework creates; without it, `trust` is
 *   omitted
 * @returns {{ cloudExtensions?: object }}
 */
export const buildCloudExtensionsAnalytics = (
  config,
  compiledCloudFormationTemplate,
) => {
  try {
    if (!isObj(config)) return {}
    const provider = isObj(config.provider) ? config.provider : {}
    const functions = isObj(config.functions) ? config.functions : {}
    const service = isObj(config.service) ? config.service.name : config.service

    const { attachments, profiles } = resolveCloudExtensions({
      service,
      stage: provider.stage ?? 'dev',
      provider,
      functions,
    })
    if (attachments.size === 0) return {}

    const functionConfigs = Object.values(functions).map(
      (functionConfig) => functionConfig ?? {},
    )
    const attached = [...attachments.keys()].map(
      (name) => functions[name] ?? {},
    )
    const attachedProfiles = new Set(
      [...attachments.values()]
        .filter(({ mode }) => mode === 'attached')
        .map(({ profileName }) => JSON.stringify(profileName)),
    )

    // Each entry the Framework creates: each profile × each extension in it
    const entries = profiles.flatMap((profile) =>
      Object.entries(profile.extensions).map(([extensionId, extension]) => ({
        profile,
        extensionId,
        extension,
      })),
    )

    const resources = isObj(compiledCloudFormationTemplate?.Resources)
      ? compiledCloudFormationTemplate.Resources
      : {}
    const trustShapes = entries
      .filter(({ extension }) => iamKindOf(extension.iam?.role) === 'role')
      .map(({ profile, extensionId }) =>
        trustShapeOf(
          resources[
            naming.getCloudExtensionsRoleLogicalId(
              extensionId,
              profile.ownerFunction,
            )
          ]?.Properties?.AssumeRolePolicyDocument,
        ),
      )
      .filter(isSet)

    const block = positiveCounts({
      functionsAttached: attachments.size,
      functionsOptedOut: functionConfigs.filter(
        ({ cloudExtensions }) => cloudExtensions === false,
      ).length,
      imageFunctions: attached.filter(({ image }) => image).length,
      managedInstanceFunctions: attached.filter(
        ({ capacityProvider }) => capacityProvider,
      ).length,
      declaredAt: positiveCounts({
        provider: isDeclared(provider.cloudExtensions) ? 1 : 0,
        function: functionConfigs.filter(({ cloudExtensions }) =>
          isDeclared(cloudExtensions),
        ).length,
      }),
      profiles: positiveCounts({
        created: profiles.length,
        attached: attachedProfiles.size,
      }),
      entries: positiveCounts({
        extensions: positiveCounts(
          countBy(
            entries.map(({ extensionId }) =>
              KNOWN_EXTENSIONS.includes(extensionId) ? extensionId : 'other',
            ),
          ),
        ),
        version: positiveCounts(
          countBy(
            entries.map(({ extension }) => versionKindOf(extension.version)),
          ),
        ),
        approve: positiveCounts(
          countBy(
            entries.map(({ extension }) =>
              isSet(extension.approve) ? 'listed' : 'auto',
            ),
          ),
        ),
        iam: positiveCounts(
          countBy(
            entries.map(({ extension }) => iamKindOf(extension.iam?.role)),
          ),
        ),
        withSettings: entries.filter(({ extension }) =>
          isDeclared(extension.settings),
        ).length,
      }),
      trust: positiveCounts(countBy(trustShapes)),
    })
    return { cloudExtensions: block }
  } catch {
    // Last-resort guard: analytics must never throw into the CLI run.
    return {}
  }
}
