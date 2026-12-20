import ServerlessError from '../../../../../../../serverless-error.js'

// Stage variable recording which method settings the Framework created for
// route throttles. It is written in the same UpdateStage request as the
// settings themselves, so ownership and settings cannot drift apart.
export const OWNERSHIP_VARIABLE = 'slsManagedRouteThrottles'
// API Gateway quota: "Length, in characters, of the value in a stage variable".
const MAX_STAGE_VARIABLE_LENGTH = 512

// Stage-wide (`*/*`) fields copied onto each managed method setting: a method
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

/**
 * Collects the configured REST route throttles from service functions, using
 * the REST compiler's path and method normalization.
 *
 * @returns {Map<string, {method: string, resourcePath: string, rateLimit: number, burstLimit: number}>}
 */
export const getDesiredRestThrottles = (functions = {}) => {
  const throttles = new Map()
  for (const functionObject of Object.values(functions || {})) {
    for (const event of functionObject?.events || []) {
      if (!event?.http || typeof event.http !== 'object') continue
      const { throttle } = event.http
      if (!throttle) continue
      const method = event.http.method.toUpperCase()
      const path = event.http.path.replace(/^\//, '').replace(/\/$/, '')
      const resourcePath = `/${path}`
      throttles.set(routeId(method, resourcePath), {
        method,
        resourcePath,
        rateLimit: throttle.rateLimit,
        burstLimit: throttle.burstLimit,
      })
    }
  }
  return throttles
}

/**
 * Maps a `GetStage` method-setting key, whose slashes may be plain or `~1`
 * encoded, to a route ID. Returns null for the stage-wide `*\/*` key.
 */
export const methodSettingKeyToRouteId = (key) => {
  const split = key.lastIndexOf('/')
  if (split < 0) return null
  const method = key.slice(split + 1)
  const resource = key.slice(0, split).replaceAll('~1', '/')
  if (resource === '*' || method === '*') return null
  return routeId(method, `/${resource.replace(/^\/+/, '')}`)
}

const encodeMethodSettingKey = ({ method, resourcePath }) =>
  `${resourcePath.replaceAll('/', '~1')}/${method}`

const decodeOwnership = (value) => {
  if (!value) return new Set()
  try {
    const routes = JSON.parse(Buffer.from(value, 'base64url').toString())
    if (Array.isArray(routes)) return new Set(routes)
  } catch {
    // Reported below.
  }
  throw new ServerlessError(
    `Cannot read stage variable "${OWNERSHIP_VARIABLE}". It records the route throttles managed by the Framework; restore its previous value or remove it together with those method settings.`,
    'API_GATEWAY_THROTTLE_OWNERSHIP_INVALID',
  )
}

const encodeOwnership = (routes) => {
  const value = Buffer.from(JSON.stringify(routes)).toString('base64url')
  if (value.length > MAX_STAGE_VARIABLE_LENGTH) {
    throw new ServerlessError(
      `Too many throttled http routes to record in stage variable "${OWNERSHIP_VARIABLE}". Reduce the number of throttled routes.`,
      'API_GATEWAY_THROTTLE_OWNERSHIP_TOO_LARGE',
    )
  }
  return value
}

/**
 * Fails before deployment when the configured route throttles could not be
 * recorded in the ownership stage variable after CloudFormation succeeds.
 */
export const assertRestThrottleOwnershipFits = (desired) => {
  if (desired.size) encodeOwnership([...desired.keys()].sort())
}

/**
 * Plans the UpdateStage patch operations that make the stage's managed route
 * throttles match the desired configuration.
 *
 * - A configured route gets its own method setting carrying the stage-wide
 *   settings plus its throttle.
 * - A route the Framework previously managed and that is no longer configured
 *   has its method setting removed, so it falls back to the stage-wide values.
 * - A route with a method setting the Framework does not manage is a conflict.
 */
export const planRestThrottleOperations = ({ stage, desired }) => {
  const methodSettings = stage.methodSettings || {}
  const stageWide = methodSettings['*/*']
  const owned = decodeOwnership(stage.variables?.[OWNERSHIP_VARIABLE])

  const keysByRoute = new Map()
  for (const key of Object.keys(methodSettings)) {
    const id = methodSettingKeyToRouteId(key)
    if (!id) continue
    keysByRoute.set(id, [...(keysByRoute.get(id) || []), key])
  }
  const existing = new Map()
  for (const [id, keys] of keysByRoute) {
    // Duplicates only matter for routes the Framework writes or removes.
    if (keys.length > 1 && (desired.has(id) || owned.has(id))) {
      throw new ServerlessError(
        `REST API stage "${stage.stageName}" has duplicate method settings for route "${id}" ("${keys[0]}" and "${keys[1]}"). Remove the duplicate before deploying.`,
        'API_GATEWAY_THROTTLE_DUPLICATE_METHOD_SETTING',
      )
    }
    existing.set(id, keys[0])
  }

  const operations = []
  for (const [id, throttle] of desired) {
    const storedKey = existing.get(id)
    if (storedKey && !owned.has(id)) {
      throw new ServerlessError(
        `Cannot configure http throttle for route "${id}": REST API stage "${stage.stageName}" already has a method setting for it that the Framework does not manage. Remove that method setting or the throttle.`,
        'API_GATEWAY_THROTTLE_STAGE_CONFLICT',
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
      if (stageWide?.[field] !== undefined)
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
  const previousOwned = [...owned].sort()
  if (nextOwned.join('\n') !== previousOwned.join('\n')) {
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
