import { ServerlessError } from '@serverless/util'

// Lambda limits on the function timeout, in seconds. The schema allows the
// Managed Instances maximum; the lower limits are enforced per function here.
export const MANAGED_INSTANCES_MAX_TIMEOUT = 5400
export const STANDARD_MAX_TIMEOUT = 1800
export const AMAZON_MQ_MAX_TIMEOUT = 900

const DEFAULT_TIMEOUT = 6

// The timeout a function deploys with: its own, else provider.timeout, else
// the default. Same precedence as compileFunctions.
export function getEffectiveTimeout(functionObject, provider) {
  return functionObject.timeout || provider.timeout || DEFAULT_TIMEOUT
}

// Timeouts above 1800 seconds are available only to Managed Instances
// functions (capacityProvider). The schema allows up to 5400 seconds for them,
// so the lower limit is enforced here for every other function. A value that
// is not a number (such as a CloudFormation intrinsic) is left to Lambda.
// Returns the effective timeout.
export function assertStandardFunctionTimeout({
  functionName,
  functionObject,
  provider,
}) {
  const timeout = getEffectiveTimeout(functionObject, provider)
  if (
    functionObject.capacityProvider ||
    typeof timeout !== 'number' ||
    timeout <= STANDARD_MAX_TIMEOUT
  ) {
    return timeout
  }
  const source = functionObject.timeout ? '' : ' (from provider.timeout)'
  throw new ServerlessError(
    `Timeout of ${timeout} seconds${source} of function "${functionName}" exceeds the limit of ${STANDARD_MAX_TIMEOUT} seconds for functions without capacityProvider. Up to ${MANAGED_INSTANCES_MAX_TIMEOUT} seconds is available to Managed Instances functions, for asynchronous and event source mapping invocations.`,
    'LAMBDA_INVALID_TIMEOUT',
    { stack: false },
  )
}

// Lambda rejects an Amazon MQ (ActiveMQ, RabbitMQ) event source mapping whose
// function timeout is above 900 seconds, on every kind of function. A value
// that is not a number (such as a CloudFormation intrinsic) is left to Lambda.
export function assertAmazonMQFunctionTimeout({
  functionName,
  functionObject,
  provider,
  eventType,
}) {
  const timeout = getEffectiveTimeout(functionObject, provider)
  if (typeof timeout !== 'number' || timeout <= AMAZON_MQ_MAX_TIMEOUT) return
  throw new ServerlessError(
    `Function "${functionName}" has a timeout of ${timeout} seconds, and Lambda allows at most ${AMAZON_MQ_MAX_TIMEOUT} seconds for functions with "${eventType}" events. Set its timeout to ${AMAZON_MQ_MAX_TIMEOUT} or less.`,
    'LAMBDA_MQ_TIMEOUT_TOO_LONG',
    { stack: false },
  )
}
