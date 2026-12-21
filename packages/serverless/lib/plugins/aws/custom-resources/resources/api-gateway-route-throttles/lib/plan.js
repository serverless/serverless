'use strict'

// Stage variable recording the routes whose method settings this resource
// applied. It is written in the same UpdateStage request as the settings, so
// it always reflects what was applied: a failed request changes neither, and
// CloudFormation's later rollback or delete only touches what it records.
const OWNERSHIP_VARIABLE = 'slsManagedRouteThrottles'
// API Gateway quota: "Length, in characters, of the value in a stage variable".
const MAX_STAGE_VARIABLE_LENGTH = 512

// Stage-wide (`*/*`) fields copied onto each throttled method setting: a method
// setting replaces the stage-wide values for that method, so without these the
// route would silently lose stage logging or metrics.
const INHERITED_FIELDS = [
  ['metricsEnabled', 'metrics/enabled'],
  ['loggingLevel', 'logging/loglevel'],
  ['dataTraceEnabled', 'logging/dataTrace'],
]

// Stage-wide caching applies only to GET methods; an explicit method setting
// would enable it for any method. So these are copied onto GET routes only.
const INHERITED_CACHING_FIELDS = [
  ['cachingEnabled', 'caching/enabled'],
  ['cacheTtlInSeconds', 'caching/ttlInSeconds'],
  ['cacheDataEncrypted', 'caching/dataEncrypted'],
  [
    'requireAuthorizationForCacheControl',
    'caching/requireAuthorizationForCacheControl',
  ],
  [
    'unauthorizedCacheControlHeaderStrategy',
    'caching/unauthorizedCacheControlHeaderStrategy',
  ],
]

const routeId = (method, resourcePath) =>
  `${method.toUpperCase()} ${resourcePath}`

// CloudFormation passes custom resource property values as strings.
const toBoolean = (value) => value === true || value === 'true'

/**
 * Reads the `Throttles` property into a map of route ID to throttle.
 */
function readThrottles(throttles) {
  const result = new Map()
  for (const throttle of throttles || []) {
    result.set(routeId(throttle.Method, throttle.ResourcePath), {
      method: throttle.Method.toUpperCase(),
      resourcePath: throttle.ResourcePath,
      rateLimit: Number(throttle.RateLimit),
      burstLimit: Number(throttle.BurstLimit),
    })
  }
  return result
}

/**
 * Reads the `StageSettings` property: the stage-wide values the service
 * configures, which take precedence over the ones currently on the stage.
 */
function readStageSettings(settings = {}) {
  const result = {}
  if (settings.MetricsEnabled !== undefined)
    result.metricsEnabled = toBoolean(settings.MetricsEnabled)
  if (settings.LoggingLevel !== undefined)
    result.loggingLevel = settings.LoggingLevel
  if (settings.DataTraceEnabled !== undefined)
    result.dataTraceEnabled = toBoolean(settings.DataTraceEnabled)
  return result
}

/**
 * Maps a `GetStage` method-setting key, whose slashes may be plain or `~1`
 * encoded, to a route ID. Returns null for the stage-wide `*\/*` key.
 */
function methodSettingKeyToRouteId(key) {
  const split = key.lastIndexOf('/')
  if (split < 0) return null
  const method = key.slice(split + 1)
  const resource = key.slice(0, split).replaceAll('~1', '/')
  if (resource === '*' || method === '*') return null
  return routeId(method, `/${resource.replace(/^\/+/, '')}`)
}

const encodeMethodSettingKey = ({ method, resourcePath }) =>
  `${resourcePath.replaceAll('/', '~1')}/${method}`

function decodeOwnership(value) {
  if (!value) return new Set()
  try {
    const routes = JSON.parse(Buffer.from(value, 'base64url').toString())
    if (Array.isArray(routes)) return new Set(routes)
  } catch {
    // Reported below.
  }
  throw new Error(
    `Cannot read stage variable "${OWNERSHIP_VARIABLE}". It records the route throttles managed by the Framework; restore its previous value or remove it together with those method settings.`,
  )
}

function encodeOwnership(routes) {
  const value = Buffer.from(JSON.stringify(routes)).toString('base64url')
  if (value.length > MAX_STAGE_VARIABLE_LENGTH) {
    throw new Error(
      `Too many throttled http routes to record in stage variable "${OWNERSHIP_VARIABLE}". Reduce the number of throttled routes.`,
    )
  }
  return value
}

/**
 * Plans the UpdateStage patch operations that make the stage's managed route
 * throttles match `desired`.
 *
 * - A desired route gets its own method setting carrying the stage-wide
 *   settings plus its throttle.
 * - A managed route that is no longer desired has its method setting removed,
 *   so it falls back to the stage-wide values.
 * - A desired route with a method setting the Framework does not manage is a
 *   conflict, as is more than one setting for a desired or managed route.
 */
function planOperations({ stage, stageName, desired, stageSettings }) {
  const methodSettings = stage.methodSettings || {}
  const stageWide = { ...methodSettings['*/*'], ...stageSettings }
  const owned = decodeOwnership(stage.variables?.[OWNERSHIP_VARIABLE])

  const keysByRoute = new Map()
  for (const key of Object.keys(methodSettings)) {
    const id = methodSettingKeyToRouteId(key)
    if (!id) continue
    keysByRoute.set(id, [...(keysByRoute.get(id) || []), key])
  }
  const existing = new Map()
  for (const [id, keys] of keysByRoute) {
    // Duplicates only matter for routes this resource writes or removes.
    if (keys.length > 1 && (desired.has(id) || owned.has(id))) {
      throw new Error(
        `REST API stage "${stageName}" has duplicate method settings for route "${id}" ("${keys[0]}" and "${keys[1]}"). Remove the duplicate before deploying.`,
      )
    }
    existing.set(id, keys[0])
  }

  const operations = []
  for (const [id, throttle] of desired) {
    const storedKey = existing.get(id)
    if (storedKey && !owned.has(id)) {
      throw new Error(
        `Cannot configure http throttle for route "${id}": REST API stage "${stageName}" already has a method setting for it that the Framework does not manage. Remove that method setting or the throttle.`,
      )
    }
    const key = storedKey || encodeMethodSettingKey(throttle)
    const current = storedKey ? methodSettings[storedKey] : {}
    const replace = (path, value, currentValue) => {
      if (storedKey && currentValue === value) return
      operations.push({
        op: 'replace',
        path: `/${key}/${path}`,
        value: String(value),
      })
    }
    const isGet = throttle.method === 'GET'
    for (const [field, path] of isGet
      ? [...INHERITED_FIELDS, ...INHERITED_CACHING_FIELDS]
      : INHERITED_FIELDS) {
      if (stageWide[field] !== undefined)
        replace(path, stageWide[field], current[field])
    }
    // Turns off caching a non-GET setting may carry from an earlier deploy.
    if (!isGet && current.cachingEnabled === true) {
      replace('caching/enabled', false, current.cachingEnabled)
    }
    replace(
      'throttling/rateLimit',
      throttle.rateLimit,
      current.throttlingRateLimit,
    )
    replace(
      'throttling/burstLimit',
      throttle.burstLimit,
      current.throttlingBurstLimit,
    )
  }

  for (const id of owned) {
    if (desired.has(id) || !existing.has(id)) continue
    operations.push({ op: 'remove', path: `/${existing.get(id)}` })
  }

  const nextOwned = [...desired.keys()].sort()
  if (nextOwned.join('\n') !== [...owned].sort().join('\n')) {
    operations.push(
      nextOwned.length
        ? {
            op: 'replace',
            path: `/variables/${OWNERSHIP_VARIABLE}`,
            value: encodeOwnership(nextOwned),
          }
        : { op: 'remove', path: `/variables/${OWNERSHIP_VARIABLE}` },
    )
  }
  return operations
}

module.exports = {
  OWNERSHIP_VARIABLE,
  encodeOwnership,
  methodSettingKeyToRouteId,
  planOperations,
  readStageSettings,
  readThrottles,
}
