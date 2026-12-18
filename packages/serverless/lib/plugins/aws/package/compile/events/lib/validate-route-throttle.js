import ServerlessError from '../../../../../../serverless-error.js'

export const routeThrottleSchema = {
  description: 'Per-route throttling targets for an API Gateway stage.',
  type: 'object',
  properties: {
    rateLimit: {
      description: 'Target sustained requests per second.',
      // Non-negative without `type: number`, which coerces strings in the
      // shared AJV; `exclusiveMaximum` passes non-numbers, so `not` rejects them.
      not: { exclusiveMaximum: 0 },
    },
    burstLimit: {
      description: 'Target token-bucket capacity.',
      not: { exclusiveMaximum: 0 },
      multipleOf: 1,
    },
  },
  required: ['rateLimit', 'burstLimit'],
  additionalProperties: false,
}

export default function validateRouteThrottle(
  throttle,
  eventType,
  name,
  route,
) {
  const prefix = `Invalid ${eventType} throttle for function "${name}" route "${route}":`
  const fail = (message) => {
    throw new ServerlessError(
      `${prefix} ${message}`,
      'INVALID_API_GATEWAY_ROUTE_THROTTLE',
    )
  }

  if (!throttle || typeof throttle !== 'object' || Array.isArray(throttle)) {
    fail('throttle must be an object containing rateLimit and burstLimit.')
  }
  const unexpected = Object.keys(throttle).filter(
    (key) => key !== 'rateLimit' && key !== 'burstLimit',
  )
  if (unexpected.length) fail(`unknown properties: ${unexpected.join(', ')}.`)
  if (
    typeof throttle.rateLimit !== 'number' ||
    !Number.isFinite(throttle.rateLimit) ||
    throttle.rateLimit < 0
  ) {
    fail('rateLimit must be a finite number of zero or more.')
  }
  if (!Number.isInteger(throttle.burstLimit) || throttle.burstLimit < 0) {
    fail('burstLimit must be an integer of zero or more.')
  }
}
