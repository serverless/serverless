'use strict'

/**
 * Environment variable names AWS Lambda sets itself and rejects in a web
 * function's environment (Lambda Web Functions developer guide).
 */
export const AWS_RESERVED_ENV = [
  'AWS_ACCESS_KEY',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SECRET_KEY',
  'AWS_SECURITY_TOKEN',
  'AWS_SESSION_TOKEN',
  'AWS_DEFAULT_REGION',
  'AWS_REGION',
  'AWS_LAMBDA_HTTP_ENDPOINT',
  'AWS_LAMBDA_RUNTIME_API',
  'AWS_LAMBDA_INITIALIZATION_TYPE',
  'AWS_LAMBDA_FUNCTION_MEMORY_SIZE',
  'AWS_LAMBDA_METADATA_API',
  'AWS_LAMBDA_METADATA_TOKEN',
]

/** The variable that names the file (Node.js) or object (Python) Lambda starts. */
export const NODE_ENTRYPOINT_ENV = 'AWS_LAMBDA_NODEJS_ENTRYPOINT'
export const PYTHON_ENTRYPOINT_ENV = 'AWS_LAMBDA_PYTHON_ENTRYPOINT'

/** The entrypoint variable of each web app language (`getWebAppLanguage`). */
export const ENTRYPOINT_ENV = {
  node: NODE_ENTRYPOINT_ENV,
  python: PYTHON_ENTRYPOINT_ENV,
}

/**
 * Environment variable names the Framework sets for a web app, by language.
 * Node.js: `PORT` and `HOSTNAME` from the bootstrap at startup,
 * `AWS_LAMBDA_NODEJS_ENTRYPOINT` from `entry`. Python: only
 * `AWS_LAMBDA_PYTHON_ENTRYPOINT` from `entry`; Lambda runs the server, and the
 * Framework sets nothing at runtime.
 */
export const FRAMEWORK_RESERVED_ENV = {
  node: ['PORT', 'HOSTNAME', NODE_ENTRYPOINT_ENV],
  python: [PYTHON_ENTRYPOINT_ENV],
}

/**
 * `url.rateLimit` values Lambda accepts: 0, 100 to 1000 in steps of 100, and
 * 2000 to 10000 in steps of 1000.
 */
export const RATE_LIMIT_VALUES = [
  0,
  ...Array.from({ length: 10 }, (_, i) => (i + 1) * 100),
  ...Array.from({ length: 9 }, (_, i) => (i + 2) * 1000),
]

/** `logs.applicationLogLevel` and `logs.systemLogLevel` values (case-insensitive in config), as for functions. */
export { APPLICATION_LOG_LEVELS, SYSTEM_LOG_LEVELS } from '../lib/log-levels.js'

/** `url.authorizer` values (case-insensitive in config). */
export const URL_AUTHORIZERS = ['aws_iam']

/**
 * The runtime a Node.js web app gets without `runtime`, unless
 * `provider.runtime` is nodejs24.x or newer.
 */
export const DEFAULT_RUNTIME = 'nodejs24.x'

/**
 * The runtime a Python web app gets without `runtime`, unless
 * `provider.runtime` is python3.15 or newer.
 */
export const DEFAULT_PYTHON_RUNTIME = 'python3.15'

/** The default runtime of each web app language. */
export const DEFAULT_RUNTIMES = {
  node: DEFAULT_RUNTIME,
  python: DEFAULT_PYTHON_RUNTIME,
}

/** The oldest Node.js major version Lambda Web Functions run. */
export const MIN_NODE_MAJOR_VERSION = 24

/** The oldest Python 3 minor version Lambda Web Functions run. */
export const MIN_PYTHON_MINOR_VERSION = 15

/**
 * A regular expression source matching a decimal number of two or more
 * digits that is at least `min` (two digits, 10-99), without leading zeros.
 */
const atLeast = (min) => {
  const tens = Math.floor(min / 10)
  const ones = min % 10
  return [
    ones === 0 ? `${tens}[0-9]` : `${tens}[${ones}-9]`,
    ...(tens < 9 ? [`[${tens + 1}-9][0-9]`] : []),
    '[1-9][0-9]{2,}',
  ].join('|')
}

/**
 * Lambda's Node.js runtime identifiers (`nodejs<major>.x`) for
 * `MIN_NODE_MAJOR_VERSION` and newer, so a newer version works as soon as
 * Lambda supports it.
 */
export const NODE_RUNTIME_PATTERN = `^nodejs(${atLeast(MIN_NODE_MAJOR_VERSION)})\\.x$`

/**
 * Lambda's Python runtime identifiers (`python3.<minor>`) for
 * `MIN_PYTHON_MINOR_VERSION` and newer, so a newer version (and the end of
 * the Web Functions preview) works without a Framework release.
 */
export const PYTHON_RUNTIME_PATTERN = `^python3\\.(${atLeast(MIN_PYTHON_MINOR_VERSION)})$`

/** What `runtime` accepts for each language, as the validation messages say it. */
export const NODE_RUNTIME_RULE = `nodejs${MIN_NODE_MAJOR_VERSION}.x or newer (nodejsNN.x)`
export const PYTHON_RUNTIME_RULE = `python3.${MIN_PYTHON_MINOR_VERSION} or newer (python3.NN)`

/** The runtime rules of each web app language. */
export const RUNTIME_RULES = {
  node: NODE_RUNTIME_RULE,
  python: PYTHON_RUNTIME_RULE,
}

/**
 * What `runtime` accepts in either language, as the schema's message says it
 * (the schema does not know the entry's language).
 */
export const RUNTIME_RULE = `${NODE_RUNTIME_RULE}, or ${PYTHON_RUNTIME_RULE} for a .py entry`

/** The generated start file at the root of each web app zip. */
export const BOOTSTRAP_FILE = '__sls_web_bootstrap.mjs'

/** Package-directory subdirectory that holds the web app zips. */
export const WEB_APPS_DIR = 'webapps'

/** `kind` for the shared content-addressed artifact helpers. */
export const MANIFEST_KIND = 'webapps'
