import _ from 'lodash'
import awsArnRegExs from '../../../../../utils/arn-regular-expressions.js'
import resolveLambdaTarget from '../../../../../utils/resolve-lambda-target.js'
import { ServerlessError } from '@serverless/util'
import { log } from '@serverless/util'
import validateRouteThrottle from '../../lib/validate-route-throttle.js'
import {
  assertRestThrottleOwnershipFits,
  getDesiredRestThrottles,
} from './rest-route-throttles.js'

const NOT_FOUND = -1
const DEFAULT_STATUS_CODES = {
  200: {
    pattern: '',
  },
  400: {
    pattern: '[\\s\\S]*\\[400\\][\\s\\S]*',
  },
  401: {
    pattern: '[\\s\\S]*\\[401\\][\\s\\S]*',
  },
  403: {
    pattern: '[\\s\\S]*\\[403\\][\\s\\S]*',
  },
  404: {
    pattern: '[\\s\\S]*\\[404\\][\\s\\S]*',
  },
  422: {
    pattern: '[\\s\\S]*\\[422\\][\\s\\S]*',
  },
  500: {
    pattern:
      '[\\s\\S]*(Process\\s?exited\\s?before\\s?completing\\s?request|\\[500\\])[\\s\\S]*',
  },
  502: {
    pattern: '[\\s\\S]*\\[502\\][\\s\\S]*',
  },
  504: {
    pattern:
      '([\\s\\S]*\\[504\\][\\s\\S]*)|(.*Task timed out after \\d+\\.\\d+ seconds$)',
  },
}

const VALID_API_GATEWAY_STAGE_NAME_PATTERN = /^[-_a-zA-Z0-9]+$/

/**
 * The stage name rule, for any service that ends up with an API Gateway stage.
 *
 * Shared rather than inlined at the one call site it used to have: the routes a
 * service exposes can also be contributed internally (an mcp-only service
 * declares no http event of its own), and those reach the same deployment stage
 * - so both paths have to answer the same way, before CloudFormation does.
 */
const assertValidStageName = (stage) => {
  if (VALID_API_GATEWAY_STAGE_NAME_PATTERN.test(stage)) return
  throw new ServerlessError(
    [
      `Invalid stage name ${stage}:`,
      'it should contains only [-_a-zA-Z0-9] for AWS provider if http event are present',
      'according to API Gateway limitation.',
    ].join(' '),
    'API_GATEWAY_INVALID_STAGE_NAME',
    { stack: false },
  )
}

export default {
  validate() {
    const events = []
    const routes = new Map()
    const resourceRoutes = new Map()
    const methodRoutes = new Map()
    const corsPreflight = {}
    const apiGateway = this.serverless.service.provider.apiGateway

    if (
      apiGateway &&
      apiGateway.restApiId &&
      !apiGateway.restApiRootResourceId
    ) {
      throw new ServerlessError(
        'Missing required "provider.apiGateway.restApiRootResourceId" property (needed if "provider.apiGateway.restApiId" is provided)',
        'API_GATEWAY_MISSING_REST_API_ROOT_RESOURCE_ID',
        { stack: false },
      )
    }

    if (
      this.serverless.service.provider.apiGateway &&
      this.serverless.service.provider.apiGateway.restApiId &&
      this.serverless.service.provider.tracing &&
      this.serverless.service.provider.tracing.apiGateway != null
    ) {
      throw new ServerlessError(
        'When external API Gateway resource is imported via "provider.apiGateway.restApiId", property "provider.tracing.apiGateway" is ineffective.',
        'API_GATEWAY_EXTERNAL_API_TRACING',
        { stack: false },
      )
    }

    if (
      this.serverless.service.provider.apiGateway &&
      this.serverless.service.provider.apiGateway.restApiId &&
      this.serverless.service.provider.logs &&
      this.serverless.service.provider.logs.restApi != null
    ) {
      throw new ServerlessError(
        'When external API Gateway resource is imported via "provider.apiGateway.restApiId", property "provider.logs.restApi" is ineffective.',
        'API_GATEWAY_EXTERNAL_API_LOGS',
        { stack: false },
      )
    }

    this.jwtAuthorizers = this.getJwtAuthorizers()

    Object.entries(this.serverless.service.functions).forEach(
      ([functionName, functionObject]) => {
        ;(functionObject.events || []).forEach((event) => {
          if (event.http) {
            const http = this.getHttp(event)

            http.path = this.getHttpPath(http)
            http.method = this.getHttpMethod(http)

            if (Object.hasOwn(http, 'throttle')) {
              validateRouteThrottle(
                http.throttle,
                'http',
                functionName,
                `${http.method.toUpperCase()} /${http.path}`,
              )
              if (apiGateway?.restApiId) {
                throw new ServerlessError(
                  `Cannot configure http throttle for function "${functionName}" route "${http.method.toUpperCase()} /${http.path}" on an external API: its stage must be configured by its owner.`,
                  'API_GATEWAY_EXTERNAL_API_THROTTLE',
                  { stack: false },
                )
              }
              if (http.method === 'any' || http.method === '*') {
                throw new ServerlessError(
                  `Cannot configure http throttle for function "${functionName}" route "${http.method.toUpperCase()} /${http.path}": throttling catch-all methods is unsupported.`,
                  'API_GATEWAY_CATCH_ALL_THROTTLE_UNSUPPORTED',
                  { stack: false },
                )
              }
            }

            const route = `${http.method.toUpperCase()} /${http.path}`
            const previous = routes.get(route)
            if (
              previous &&
              (Object.hasOwn(previous.http, 'throttle') ||
                Object.hasOwn(http, 'throttle'))
            ) {
              throw new ServerlessError(
                `Functions "${previous.functionName}" and "${functionName}" define the same http route "${route}" with throttling.`,
                'API_GATEWAY_DUPLICATE_THROTTLED_ROUTE',
                { stack: false },
              )
            }
            if (!previous) routes.set(route, { functionName, http })

            // Resources are merged by logical ID, so a collision on any ancestor
            // moves the method to a path other than the one being throttled.
            // The root path has no resource of its own (it uses RootResourceId)
            const pathParts = http.path ? http.path.split('/') : []
            pathParts.forEach((_part, index) => {
              const resourcePath = pathParts.slice(0, index + 1).join('/')
              const resourceId =
                this.provider.naming.getResourceLogicalId(resourcePath)
              const resourceEvents = resourceRoutes.get(resourceId) || []
              const collision = resourceEvents.find(
                (entry) =>
                  entry.resourcePath !== resourcePath &&
                  (Object.hasOwn(entry.http, 'throttle') ||
                    Object.hasOwn(http, 'throttle')),
              )
              if (collision) {
                throw new ServerlessError(
                  `Functions "${collision.functionName}" and "${functionName}" define http paths "/${collision.http.path}" and "/${http.path}" whose resources "/${collision.resourcePath}" and "/${resourcePath}" share an API Gateway resource ID and cannot be throttled safely.`,
                  'API_GATEWAY_THROTTLED_RESOURCE_COLLISION',
                  { stack: false },
                )
              }
              resourceEvents.push({ functionName, http, resourcePath })
              resourceRoutes.set(resourceId, resourceEvents)
            })

            // Methods are merged by logical ID too, and a path that normalizes
            // to an empty name (e.g. "_") shares its method ID with the root
            const methodId = this.provider.naming.getMethodLogicalId(
              this.provider.naming.normalizePath(http.path),
              http.method,
            )
            const methodEvents = methodRoutes.get(methodId) || []
            const methodCollision = methodEvents.find(
              (entry) =>
                entry.http.path !== http.path &&
                (Object.hasOwn(entry.http, 'throttle') ||
                  Object.hasOwn(http, 'throttle')),
            )
            if (methodCollision) {
              throw new ServerlessError(
                `Functions "${methodCollision.functionName}" and "${functionName}" define http routes "${methodCollision.http.method.toUpperCase()} /${methodCollision.http.path}" and "${route}" that share an API Gateway method ID and cannot be throttled safely.`,
                'API_GATEWAY_THROTTLED_METHOD_COLLISION',
                { stack: false },
              )
            }
            methodEvents.push({ functionName, http })
            methodRoutes.set(methodId, methodEvents)

            if (http.authorizer) {
              http.authorizer = this.getAuthorizer(http, functionName)
            }

            if (http.cors) {
              http.cors = this.getCors(http)

              const cors = corsPreflight[http.path] || {}

              cors.headers = _.union(http.cors.headers, cors.headers)
              cors.methods = _.union(http.cors.methods, cors.methods)
              cors.origins = _.union(http.cors.origins, cors.origins)
              cors.origin = http.cors.origin
              cors.allowCredentials =
                cors.allowCredentials || http.cors.allowCredentials

              // when merging, last one defined wins
              if (http.cors.maxAge) {
                cors.maxAge = http.cors.maxAge
              }

              if (http.cors.cacheControl) {
                cors.cacheControl = http.cors.cacheControl
              }

              corsPreflight[http.path] = cors
            }

            http.integration = this.getIntegration(http)
            if (http.response && http.response.transferMode) {
              http.response.transferMode = this.getResponseTransferMode(
                http.response.transferMode,
              )
            }

            if (
              http.integration === 'HTTP' ||
              http.integration === 'HTTP_PROXY'
            ) {
              if (!http.request || !http.request.uri) {
                const errorMessage = [
                  `You need to set the request uri when using the ${http.integration} integration.`,
                ]
                throw new ServerlessError(
                  errorMessage,
                  'API_GATEWAY_MISSING_REQUEST_URI',
                  { stack: false },
                )
              }

              http.connectionType = this.getConnectionType(http)

              if (
                http.connectionType &&
                http.connectionType === 'VPC_LINK' &&
                !http.connectionId
              ) {
                const errorMessage = [
                  `You need to set connectionId when using ${http.connectionType} connectionType.`,
                ]
                throw new ServerlessError(
                  errorMessage,
                  'API_GATEWAY_MISSING_CONNECTION_ID',
                  { stack: false },
                )
              }
            }

            if (http.integration === 'AWS' || http.integration === 'HTTP') {
              http.request = this.getRequest(http)
              http.request.passThrough = this.getRequestPassThrough(http)
              http.response = this.getResponse(http)
              if (
                http.integration === 'AWS' &&
                !Object.keys(http.response).length
              ) {
                http.response = {
                  statusCodes: DEFAULT_STATUS_CODES,
                }
              }
            } else if (
              http.integration === 'AWS_PROXY' ||
              http.integration === 'HTTP_PROXY'
            ) {
              // show a warning when request / response config is used with AWS_PROXY (LAMBDA-PROXY)
              if (http.request) {
                const keys = Object.keys(http.request)
                const allowedKeys =
                  http.integration === 'AWS_PROXY'
                    ? ['parameters', 'schema', 'schemas']
                    : ['parameters', 'uri', 'schema', 'schemas']

                if (_.difference(keys, allowedKeys).length) {
                  const requestWarningMessage = [
                    `You're using the ${http.integration} in combination with a request`,
                    ` configuration in your function "${functionName}". Only the `,
                    allowedKeys.map((value) => `request.${value}`).join(', '),
                    ` configs are available in conjunction with ${http.integration}.`,
                    ' Serverless will remove this configuration automatically',
                    ' before deployment.',
                  ].join('')
                  log.warning(requestWarningMessage)
                  for (const key of keys) {
                    if (!allowedKeys.includes(key)) {
                      delete http.request[key]
                    }
                  }
                }
                if (Object.keys(http.request).length === 0) {
                  // No keys left, delete the request object
                  delete http.request
                } else {
                  http.request = this.getRequest(http)
                }
              }
              if (http.response) {
                const allowedResponseKeys = ['transferMode']
                const responseKeys = Object.keys(http.response)
                const disallowedResponseKeys = _.difference(
                  responseKeys,
                  allowedResponseKeys,
                )
                if (disallowedResponseKeys.length) {
                  log.warning(
                    [
                      `You're using the ${http.integration} in combination with response`,
                      ` configuration in your function "${functionName}". Only `,
                      allowedResponseKeys
                        .map((value) => `response.${value}`)
                        .join(', '),
                      ' are available in conjunction with proxy integrations.',
                      ' Serverless will remove other response configuration automatically',
                      ' before deployment.',
                    ].join(''),
                  )
                  for (const key of disallowedResponseKeys) {
                    delete http.response[key]
                  }
                }

                const remainingResponseKeys = Object.keys(http.response).filter(
                  (key) => allowedResponseKeys.includes(key),
                )
                if (remainingResponseKeys.length === 0) {
                  delete http.response
                }
              }
            }

            if (http.response && http.response.transferMode) {
              const allowedStreamingIntegrations = ['AWS_PROXY', 'HTTP_PROXY']
              if (!allowedStreamingIntegrations.includes(http.integration)) {
                throw new ServerlessError(
                  'Property "response.transferMode" is supported only with AWS_PROXY (Lambda proxy) or HTTP_PROXY integrations.',
                  'API_GATEWAY_STREAMING_UNSUPPORTED_INTEGRATION',
                  { stack: false },
                )
              }
              if (http.response.transferMode === 'STREAM' && http.async) {
                throw new ServerlessError(
                  'Property "response.transferMode: STREAM" cannot be combined with "http.async"',
                  'API_GATEWAY_STREAMING_WITH_ASYNC',
                  { stack: false },
                )
              }
            }

            assertValidStageName(this.serverless.getProvider('aws').getStage())

            events.push({
              functionName,
              http,
            })
          }
        })
      },
    )

    for (const { functionName, http } of events) {
      if (
        http.method === 'options' &&
        Object.hasOwn(http, 'throttle') &&
        Object.hasOwn(corsPreflight, http.path)
      ) {
        throw new ServerlessError(
          `The throttled http route "OPTIONS /${http.path}" in function "${functionName}" conflicts with generated CORS preflight.`,
          'API_GATEWAY_THROTTLED_OPTIONS_CORS_CONFLICT',
          { stack: false },
        )
      }
    }

    if (this.externalHttpEvents) {
      // A contributed route is served on the same deployment stage a declared
      // one is, and a service whose ONLY routes are contributed never reaches
      // the check above - an invalid stage would then be caught by
      // CloudFormation, mid-deploy, as a stage-creation failure.
      if (this.externalHttpEvents.length > 0) {
        assertValidStageName(this.serverless.getProvider('aws').getStage())
      }
      const serviceFunctions = this.serverless.service.functions ?? {}
      // Routes are identified downstream by their normalized logical ids, not by
      // the raw method/path strings, so collisions are detected on those ids:
      // two different raw paths ("foo_bar/mcp" and "foobar/mcp") normalize to the
      // same ApiGatewayResource, and the later definition would silently
      // overwrite the earlier one in the template.
      // A contributed route also claims its resource exclusively: a concrete
      // method on the same resource wins dispatch over the contributed "any"
      // method, which would silently divert the mcp server's traffic.
      const resourceIdOf = (http) =>
        this.provider.naming.getResourceLogicalId(this.getHttpPath(http))
      const routeOf = (http) =>
        `${this.getHttpMethod(http).toUpperCase()} /${this.getHttpPath(http)}`
      const declaredRoutesByResourceId = new Map()
      for (const event of events) {
        const resourceId = resourceIdOf(event.http)
        const declared = declaredRoutesByResourceId.get(resourceId)
        if (declared) {
          declared.push(routeOf(event.http))
        } else {
          declaredRoutesByResourceId.set(resourceId, [routeOf(event.http)])
        }
      }
      const contributedByResourceId = new Map()
      for (const externalEvent of this.externalHttpEvents) {
        if (!Object.hasOwn(serviceFunctions, externalEvent.functionName)) {
          throw new ServerlessError(
            `An internally contributed http event references the function "${externalEvent.functionName}", which is not defined in this service`,
            'API_GATEWAY_EXTERNAL_EVENT_UNKNOWN_FUNCTION',
            { stack: false },
          )
        }

        const resourceId = resourceIdOf(externalEvent.http)
        const contributedRoute = routeOf(externalEvent.http)
        const declaredRoutes = declaredRoutesByResourceId.get(resourceId)
        if (declaredRoutes) {
          throw new ServerlessError(
            `The route "${declaredRoutes[0]}" defined in this service uses the same API Gateway resource as "${contributedRoute}", which the mcp server "${externalEvent.functionName}" needs. Routes under an MCP server's path segment are reserved for that server. Rename the mcp server, or remove the conflicting http event.`,
            'API_GATEWAY_EXTERNAL_EVENT_ROUTE_COLLISION',
            { stack: false },
          )
        }

        const contributedMethod = this.getHttpMethod(externalEvent.http)
        const contributed = contributedByResourceId.get(resourceId)
        const conflicting = contributed?.find(
          (entry) =>
            entry.method === contributedMethod ||
            entry.method === 'any' ||
            contributedMethod === 'any',
        )
        if (conflicting) {
          throw new ServerlessError(
            `The mcp servers "${conflicting.functionName}" and "${externalEvent.functionName}" both need the API Gateway resource behind "${contributedRoute}" (their paths resolve to the same resource). Rename one of the mcp servers.`,
            'API_GATEWAY_EXTERNAL_EVENT_ROUTE_COLLISION',
            { stack: false },
          )
        }
        if (contributed) {
          contributed.push({
            method: contributedMethod,
            functionName: externalEvent.functionName,
          })
        } else {
          contributedByResourceId.set(resourceId, [
            {
              method: contributedMethod,
              functionName: externalEvent.functionName,
            },
          ])
        }

        if (externalEvent.http.authorizer) {
          externalEvent.http.authorizer = this.getAuthorizer(
            externalEvent.http,
            externalEvent.functionName,
          )
        }
      }
      events.push(...this.externalHttpEvents)
    }

    this.validateJwtAuthorizers(events)
    assertRestThrottleOwnershipFits(
      getDesiredRestThrottles(this.serverless.service.functions),
    )

    return {
      events,
      corsPreflight,
    }
  },

  getHttp(event) {
    if (typeof event.http === 'object') {
      return event.http
    }

    const [method, path] = event.http.split(' ')

    return { method, path }
  },

  getHttpPath(http) {
    return http.path.replace(/^\//, '').replace(/\/$/, '')
  },

  getHttpMethod(http) {
    return http.method.toLowerCase()
  },

  getAuthorizer(http, functionName) {
    const jwtAuthorizer = this.resolveJwtAuthorizer(http, functionName)
    if (jwtAuthorizer) return jwtAuthorizer

    const authorizer = http.authorizer

    let type
    let name
    let arn
    let managedExternally
    let identitySource
    let resultTtlInSeconds
    let identityValidationExpression
    let claims
    let authorizerId
    let scopes
    let authorizerFunctionName
    let logicalId

    if (typeof authorizer === 'string') {
      if (authorizer.toUpperCase() === 'AWS_IAM') {
        type = 'AWS_IAM'
      } else if (authorizer.indexOf(':') === -1) {
        authorizerFunctionName = name = authorizer
      } else {
        arn = authorizer
        name = this.provider.naming.extractAuthorizerNameFromArn(arn)
      }
    } else if (typeof authorizer === 'object') {
      if (authorizer.type && authorizer.authorizerId) {
        type = authorizer.type
        authorizerId = authorizer.authorizerId
      } else if (
        authorizer.type &&
        authorizer.type.toUpperCase() === 'AWS_IAM'
      ) {
        type = 'AWS_IAM'
      } else if (authorizer.arn) {
        arn = authorizer.arn
        if (typeof authorizer.name === 'string') {
          name = authorizer.name
        } else if (_.isObject(arn)) {
          // A CloudFormation intrinsic has no parseable ARN at compile time, so
          // `name` has to be provided explicitly. Falling through to the ARN
          // parser below would throw an opaque
          // `functionArn.split is not a function` TypeError instead.
          // See https://github.com/serverless/serverless/issues/3212
          throw new ServerlessError(
            authorizer.type &&
              authorizer.type.toUpperCase() === 'COGNITO_USER_POOLS'
              ? 'Please provide an authorizer name for authorizers of type COGNITO_USER_POOLS'
              : 'Please provide an authorizer name for authorizers configured with a CloudFormation intrinsic "arn"',
            'API_GATEWAY_MISSING_AUTHORIZER_NAME',
            { stack: false },
          )
        } else {
          name = this.provider.naming.extractAuthorizerNameFromArn(arn)
        }
      } else if (authorizer.name) {
        authorizerFunctionName = name = authorizer.name
      } else {
        throw new ServerlessError(
          'Please provide either an authorizer name or ARN',
          'API_GATEWAY_MISSING_AUTHORIZER_NAME_OR_ARN',
          { stack: false },
        )
      }

      if (!type) {
        type = authorizer.type
      }

      resultTtlInSeconds = Number.parseInt(authorizer.resultTtlInSeconds, 10)
      resultTtlInSeconds = Number.isNaN(resultTtlInSeconds)
        ? 300
        : resultTtlInSeconds
      claims = authorizer.claims || []
      scopes = authorizer.scopes

      identitySource = authorizer.identitySource
      identityValidationExpression = authorizer.identityValidationExpression

      managedExternally =
        authorizer.managedExternally == null
          ? false
          : authorizer.managedExternally
    }

    if (authorizerFunctionName) {
      const authorizerFunctionObj = this.serverless.service.getFunction(
        authorizerFunctionName,
      )
      arn = resolveLambdaTarget(authorizerFunctionName, authorizerFunctionObj)
      if (authorizerFunctionObj.targetAlias) {
        logicalId = authorizerFunctionObj.targetAlias.logicalId
      }
    }

    if (typeof managedExternally === 'undefined') {
      managedExternally = false
    }

    if (
      !identitySource &&
      !(type && type.toUpperCase() === 'REQUEST' && resultTtlInSeconds === 0)
    ) {
      identitySource = 'method.request.header.Authorization'
    }

    const integration = this.getIntegration(http)
    if (
      integration === 'AWS_PROXY' &&
      typeof arn === 'string' &&
      awsArnRegExs.cognitoIdpArnExpr.test(arn) &&
      claims &&
      claims.length > 0
    ) {
      const errorMessage = [
        'Cognito claims can only be filtered when using the lambda integration type',
      ]
      throw new ServerlessError(
        errorMessage,
        'API_GATEWAY_INVALID_COGNITO_CLAIMS',
        { stack: false },
      )
    }

    return {
      type,
      name,
      arn,
      managedExternally,
      authorizerId,
      logicalId,
      resultTtlInSeconds,
      identitySource,
      identityValidationExpression,
      claims,
      scopes,
    }
  },

  getCors(http) {
    const headers = [
      'Content-Type',
      'X-Amz-Date',
      'Authorization',
      'X-Api-Key',
      'X-Amz-Security-Token',
      'X-Amz-User-Agent',
      'X-Amzn-Trace-Id',
    ]

    const cors = {
      origin: '*',
      methods: ['OPTIONS'],
      headers,
      allowCredentials: false,
    }

    if (typeof http.cors === 'object') {
      if (http.cors.origins) {
        delete cors.origin
      }
      Object.assign(cors, http.cors)
      cors.methods = cors.methods || []
      cors.allowCredentials = Boolean(cors.allowCredentials)

      const corsHeaders = cors.headers
      if (corsHeaders) {
        if (typeof corsHeaders === 'string') {
          cors.headers = [corsHeaders]
        }
      } else {
        cors.headers = headers
      }

      if (cors.methods.indexOf('OPTIONS') === NOT_FOUND) {
        cors.methods.push('OPTIONS')
      }

      if (cors.methods.indexOf(http.method.toUpperCase()) === NOT_FOUND) {
        cors.methods.push(http.method.toUpperCase())
      }
    } else {
      cors.methods.push(http.method.toUpperCase())
    }
    return cors
  },

  getIntegration(http) {
    if (http.integration) {
      // normalize the integration for further processing
      const normalizedIntegration = http.integration
        .toUpperCase()
        .replace('-', '_')
      if (normalizedIntegration === 'LAMBDA') {
        return 'AWS'
      } else if (normalizedIntegration === 'LAMBDA_PROXY') {
        return 'AWS_PROXY'
      }
      return normalizedIntegration
    }

    if (http.async) {
      return 'AWS'
    }

    return 'AWS_PROXY'
  },

  getResponseTransferMode(responseTransferMode) {
    if (!responseTransferMode) return undefined
    if (typeof responseTransferMode === 'string') {
      return responseTransferMode.toUpperCase()
    }
    return responseTransferMode
  },

  getConnectionType(http) {
    if (http.connectionType) {
      // normalize the connection type for further processing
      return http.connectionType.toUpperCase().replace('-', '_')
    }

    return null
  },

  getRequest(http) {
    if (http.request) {
      const request = http.request

      if (request.parameters) {
        request.parameters = this.getRequestParameters(request)
      }

      return request
    }

    return {}
  },

  getRequestParameters(httpRequest) {
    const parameters = {}
    // only these locations are currently supported
    const locations = ['querystrings', 'paths', 'headers']
    locations.forEach((location) => {
      // strip the plural s
      const singular = location.substring(0, location.length - 1)
      const parameter = httpRequest.parameters[location]
      if (parameter) {
        Object.entries(parameter).forEach(([key, value]) => {
          parameters[`method.request.${singular}.${key}`] = value
        })
      }
    })
    return parameters
  },

  getRequestPassThrough(http) {
    if (http.request.passThrough) {
      return http.request.passThrough
    }

    // Validate() sets the passThrough default to NEVER. This is inappropriate
    // for HTTP and MOCK integrations, where there is no default request template defined.
    const type = http.integration || 'AWS_PROXY'
    if (type === 'AWS') {
      return 'NEVER'
    } else if (type === 'HTTP' || type === 'MOCK') {
      return undefined
    }

    return 'WHEN_NO_MATCH'
  },

  getResponse(http) {
    if (http.response) {
      const response = http.response

      if (response.statusCodes) {
        response.statusCodes = Object.assign({}, response.statusCodes)

        if (
          !Object.values(response.statusCodes).some(
            (code) => code.pattern === '',
          )
        ) {
          response.statusCodes['200'] = DEFAULT_STATUS_CODES['200']
        }
      } else {
        response.statusCodes = DEFAULT_STATUS_CODES
      }

      return response
    }

    return {}
  },

  getLambdaName(arn) {
    const splitArn = arn.split(':')
    const splitLambdaName = splitArn[splitArn.length - 1].split('-')
    return splitLambdaName[splitLambdaName.length - 1]
  },
}
