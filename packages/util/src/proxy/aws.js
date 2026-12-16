/**
 * __SF_CORE_VERSION__ is injected at build time by esbuild (see packages/sf-core/esbuild.js).
 * It contains the framework version and is used to set a custom User-Agent for AWS API requests.
 */
/* global __SF_CORE_VERSION__ */
import fs from 'fs'
import { addProxyToClient as baseAddProxyToClient } from 'aws-sdk-v3-proxy'
import { log } from '../logger/index.js'
import { shouldBypassProxy } from './index.js'

const logger = log.get('utils:proxy:aws')

/**
 * Custom user agent to identify Serverless Framework requests in AWS.
 * Only set when running from the bundled distribution (when __SF_CORE_VERSION__ is defined).
 */
const customUserAgent =
  typeof __SF_CORE_VERSION__ !== 'undefined'
    ? [['serverless-framework', __SF_CORE_VERSION__]]
    : undefined

/**
 * Check if AWS service endpoints would bypass the proxy based on NO_PROXY
 * Uses the existing shouldBypassProxy function to properly respect NO_PROXY environment variable
 *
 * WHY THIS APPROACH:
 * The ideal solution would be to check each actual AWS endpoint URL at request time against NO_PROXY.
 * However, this is impossible because:
 * 1. We must decide whether to configure proxy support at CLIENT CREATION time
 * 2. The actual endpoint URL is not known until request time
 * 3. Neither hpagent nor proxy-agent support per-request NO_PROXY checking
 * 4. Once a proxy agent is attached to a client, ALL requests go through it
 *
 * Therefore, we test representative AWS endpoints to make a one-time decision:
 * - If ALL test endpoints would bypass proxy → skip proxy setup entirely
 * - If ANY test endpoint would use proxy → configure proxy for all requests
 *
 * WHAT THIS HANDLES WELL (99% of real-world cases):
 * ✓ NO_PROXY=.amazonaws.com → All AWS services bypass proxy
 * ✓ NO_PROXY=localhost,127.0.0.1 → All AWS services use proxy
 * ✓ NO_PROXY=*.internal.company.com → All AWS services use proxy
 *
 * EDGE CASE NOT SUPPORTED:
 * ✗ Selective proxy per AWS service (e.g., "proxy STS but not S3")
 *   This would require per-request NO_PROXY checking, which no Node.js proxy agent
 *   currently supports for AWS SDK v3.
 *
 * This is a pragmatic compromise that solves the reported customer issue where
 * NO_PROXY was completely ignored, causing proxy failures for all AWS requests.
 *
 * @returns {boolean} - True if AWS endpoints should bypass proxy
 */
function shouldAwsEndpointsBypassProxy() {
  // Test with representative AWS service endpoints
  // Most AWS services follow the pattern: service.region.amazonaws.com
  // NOTE: These hardcoded URLs look suspicious but are necessary - see function comment above
  const testUrls = [
    'https://sts.us-east-1.amazonaws.com', // STS (used for credential validation)
    'https://s3.amazonaws.com', // S3 global endpoint
    'https://s3.us-east-1.amazonaws.com', // S3 regional endpoint (different pattern!)
    'https://cloudformation.us-east-1.amazonaws.com', // CloudFormation (stack operations)
    'https://ssm.us-east-1.amazonaws.com', // SSM (parameter store for variables)
  ]

  // If ALL of these would bypass per NO_PROXY rules, then AWS endpoints generally bypass
  // shouldBypassProxy returns true when the URL matches NO_PROXY patterns
  return testUrls.every((url) => shouldBypassProxy(url))
}

function firstEnv(env, ...names) {
  for (const name of names) {
    const val = env[name]
    if (val && String(val).trim() !== '') return String(val).trim()
  }
  return undefined
}

/**
 * The proxies `env` sets: HTTP_PROXY and HTTPS_PROXY (either case, upper case first) for their own
 * scheme, or, when neither is set, a generic `proxy` for the scheme its URL names. A request to an
 * HTTPS endpoint takes `httpsProxy`, else `httpProxy`. Shared by the AWS SDK clients and
 * getProxyAgent, so both choose the same proxy.
 */
export function proxyUrlsFromEnv(env = process.env) {
  const httpProxy = firstEnv(env, 'HTTP_PROXY', 'http_proxy')
  const httpsProxy = firstEnv(env, 'HTTPS_PROXY', 'https_proxy')
  if (httpProxy || httpsProxy) return { httpProxy, httpsProxy }
  const generic = firstEnv(env, 'proxy')
  if (!generic) return {}
  // Route based on scheme when only a generic proxy is provided
  return /^https:/i.test(generic)
    ? { httpsProxy: generic }
    : { httpProxy: generic }
}

/**
 * The CA certificates `env` gives for the TLS handshake with the proxy (`ca`/HTTPS_CA, then the
 * file `cafile`/HTTPS_CAFILE names); an unreadable file is skipped. Shared by the AWS SDK clients
 * and getProxyAgent.
 */
export function proxyCaFromEnv(env = process.env) {
  const proxyCaValues = []
  const caEnv = firstEnv(env, 'ca', 'HTTPS_CA', 'https_ca')
  if (caEnv) proxyCaValues.push(caEnv)

  const cafilePath = firstEnv(env, 'cafile', 'HTTPS_CAFILE', 'https_cafile')
  if (cafilePath) {
    try {
      proxyCaValues.push(fs.readFileSync(cafilePath, 'utf8'))
    } catch (err) {
      // Log at debug level but do not throw
      logger.debug(
        'Failed to read cafile at %s: %s',
        cafilePath,
        err?.message || err,
      )
    }
  }
  return proxyCaValues
}

function buildAgentOptionsFromEnv(existingAgentOptions = {}) {
  const agentOptions = { ...existingAgentOptions }
  const proxyOpts = (agentOptions.proxyRequestOptions =
    agentOptions.proxyRequestOptions || {})

  // Collect proxy CA values from env
  const proxyCaValues = proxyCaFromEnv()

  // Apply env-provided CA to the proxy TLS handshake only
  if (proxyCaValues.length > 0) {
    const existingProxyCa = proxyOpts.ca
    proxyOpts.ca = Array.isArray(existingProxyCa)
      ? [...existingProxyCa, ...proxyCaValues]
      : [...proxyCaValues]
  }

  // Enforce TLS validation by default for proxy handshake
  if (proxyOpts.rejectUnauthorized === undefined)
    proxyOpts.rejectUnauthorized = true

  return agentOptions
}

function buildProxyOptionsFromEnv(overrides = {}) {
  // Prefer explicit overrides when provided
  let {
    httpProxy,
    httpsProxy,
    agentOptions,
    httpsOnly,
    throwOnNoProxy,
    debug,
    ...rest
  } = overrides

  // Determine proxy URLs from env when not provided explicitly
  if (!httpProxy && !httpsProxy) {
    ;({ httpProxy, httpsProxy } = proxyUrlsFromEnv())
  }

  const mergedAgentOptions = buildAgentOptionsFromEnv(agentOptions)
  const opts = { agentOptions: mergedAgentOptions, ...rest }
  if (typeof httpsOnly === 'boolean') opts.httpsOnly = httpsOnly
  if (typeof throwOnNoProxy === 'boolean') opts.throwOnNoProxy = throwOnNoProxy
  else opts.throwOnNoProxy = false
  if (typeof debug === 'boolean') opts.debug = debug

  // Apply timeouts from env if provided and not explicitly overridden
  const timeoutEnv =
    process.env.AWS_CLIENT_TIMEOUT || process.env.aws_client_timeout
  const timeoutMs = timeoutEnv ? parseInt(timeoutEnv, 10) : undefined
  if (Number.isFinite(timeoutMs)) {
    if (opts.connectionTimeout === undefined) opts.connectionTimeout = timeoutMs
    if (opts.socketTimeout === undefined) opts.socketTimeout = timeoutMs
  }

  if (httpProxy) opts.httpProxy = httpProxy
  if (httpsProxy) opts.httpsProxy = httpsProxy
  return opts
}

/**
 * Augments an AWS SDK v3 client with proxy support and optional CA configuration derived from environment variables or explicit overrides.
 *
 * Honors environment-driven proxy configuration (HTTP_PROXY/HTTPS_PROXY/HTTP/HTTPS proxy, generic proxy), CA/cafile values, NO_PROXY/no_proxy bypass rules, and applies a build-time custom User-Agent when available.
 *
 * @template T
 * @param {T} client - An AWS SDK v3 client instance to enhance.
 * @param {object} [options] - Overrides for proxy behavior passed to aws-sdk-v3-proxy.
 * @returns {T} The same client instance, enhanced to use the configured proxy and TLS options when applicable.
 */
export function addProxyToAwsClient(client, options = {}) {
  // Add custom user-agent to identify Serverless Framework requests
  // This can be set after client creation because the user-agent middleware
  // reads from client.config at request time, not at client creation time
  if (customUserAgent) {
    client.config.customUserAgent = customUserAgent
  }

  // A proxied handler gets AWS_CLIENT_TIMEOUT from the proxy options below; the
  // client's own handler, which sends every request when no proxy applies,
  // gets it here. A timeout the caller passes in `options` wins, as it does
  // for the proxy options.
  applyClientTimeoutFromEnv(client.config.requestHandler, options)

  // Check if AWS endpoints should bypass the proxy based on NO_PROXY
  // Note: shouldBypassProxy only returns true when NO_PROXY patterns actually match,
  // not when there's simply no proxy configured
  if (shouldAwsEndpointsBypassProxy()) {
    logger.debug(
      'AWS endpoints match NO_PROXY patterns, skipping proxy configuration',
    )
    return client
  }

  const mergedOptions = buildProxyOptionsFromEnv(options)
  const directHandler = client.config.requestHandler
  baseAddProxyToClient(client, mergedOptions)
  const proxiedHandler = client.config.requestHandler
  if (proxiedHandler && directHandler && proxiedHandler !== directHandler) {
    routeConfiguredEndpointDirect({ client, proxiedHandler, directHandler })
  }
  return client
}

/**
 * Applies AWS_CLIENT_TIMEOUT (milliseconds) as the connection and socket
 * timeout of an AWS SDK v3 HTTP handler, as the proxy options below and the
 * SDK v2 requests do, unless `overrides` sets that timeout.
 */
function applyClientTimeoutFromEnv(handler, overrides = {}) {
  const timeoutEnv =
    process.env.AWS_CLIENT_TIMEOUT || process.env.aws_client_timeout
  const timeoutMs = timeoutEnv ? parseInt(timeoutEnv, 10) : undefined
  if (!Number.isFinite(timeoutMs)) return
  if (typeof handler?.updateHttpClientConfig !== 'function') return
  for (const key of ['connectionTimeout', 'socketTimeout']) {
    if (overrides?.[key] === undefined) {
      handler.updateHttpClientConfig(key, timeoutMs)
    }
  }
}

/**
 * Whether the client sends its requests to an endpoint the user configured with
 * `AWS_ENDPOINT_URL`, `AWS_ENDPOINT_URL_<SERVICE>` or `endpoint_url` in the shared config file (an
 * emulator such as AWS Emulator or LocalStack), rather than to the endpoint AWS assigns. An
 * endpoint the code passes to the client itself doesn't count.
 */
async function usesConfiguredEndpoint(config) {
  if (config.isCustomEndpoint || config.ignoreConfiguredEndpointUrls) {
    return false
  }
  if (typeof config.serviceConfiguredEndpoint !== 'function') return false
  return Boolean(await config.serviceConfiguredEndpoint())
}

/** Requests that go direct, mapped to the handler of the client that sends them. */
const directRequests = new WeakMap()
const ROUTES_DIRECT_REQUESTS = Symbol('routesDirectRequests')

/**
 * The proxy decision above is made once, for AWS's own endpoints. When the user points the SDK at
 * a configured endpoint (AWS_ENDPOINT_URL and the like) whose host NO_PROXY lists, such as
 * `https://127.0.0.1:9297`, requests to it go direct, through the client's own handler; every other
 * request takes the proxy, as before. The client marks such a request in its middleware, where it
 * knows its own endpoint settings, and the proxy handler sends marked requests direct, so a proxy
 * handler that several clients share (the variable resolvers share one) serves each by its own
 * settings. The proxy handler stays the client's request handler, with the same settings, so
 * nothing changes for a client without a configured endpoint.
 */
function routeConfiguredEndpointDirect({
  client,
  proxiedHandler,
  directHandler,
}) {
  client.middlewareStack.add(
    (next) => async (args) => {
      const { request } = args
      if (request?.hostname && (await usesConfiguredEndpoint(client.config))) {
        const port = request.port ? `:${request.port}` : ''
        const url = `${request.protocol}//${request.hostname}${port}`
        if (shouldBypassProxy(url)) {
          logger.debug(
            'Configured AWS endpoint %s matches NO_PROXY, sending the request without the proxy',
            url,
          )
          directRequests.set(request, directHandler)
        }
      }
      return next(args)
    },
    {
      step: 'finalizeRequest',
      priority: 'low',
      name: 'serverlessConfiguredEndpointProxyBypass',
    },
  )
  if (proxiedHandler[ROUTES_DIRECT_REQUESTS]) return
  proxiedHandler[ROUTES_DIRECT_REQUESTS] = true
  const handleThroughProxy = proxiedHandler.handle.bind(proxiedHandler)
  proxiedHandler.handle = (request, options) => {
    const handler = directRequests.get(request)
    return handler
      ? handler.handle(request, options)
      : handleThroughProxy(request, options)
  }
  // The client's own handler may be shared with other clients (the variable resolvers share one),
  // so this client neither reconfigures nor destroys it.
}
