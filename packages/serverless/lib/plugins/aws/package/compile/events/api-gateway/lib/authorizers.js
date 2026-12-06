import _ from 'lodash'
import awsArnRegExs from '../../../../../utils/arn-regular-expressions.js'
import { ServerlessError } from '@serverless/util'

export default {
  compileAuthorizers() {
    const authorizerCredentialsByLogicalId = new Map()

    this.validated.events.forEach((event) => {
      if (event.http.authorizer && event.http.authorizer.arn) {
        const authorizer = event.http.authorizer
        const authorizerProperties = {
          AuthorizerResultTtlInSeconds: authorizer.resultTtlInSeconds,
          IdentitySource: authorizer.identitySource,
          Name: authorizer.name,
          RestApiId: this.provider.getApiGatewayRestApiId(),
        }
        if (authorizer.authorizerCredentials) {
          authorizerProperties.AuthorizerCredentials =
            authorizer.authorizerCredentials
        }

        if (typeof authorizer.identityValidationExpression === 'string') {
          Object.assign(authorizerProperties, {
            IdentityValidationExpression:
              authorizer.identityValidationExpression,
          })
        }

        const authorizerLogicalId = this.provider.naming.getAuthorizerLogicalId(
          authorizer.name,
        )
        if (authorizer.authorizerCredentials != null) {
          const existingCredentials =
            authorizerCredentialsByLogicalId.get(authorizerLogicalId)
          if (
            existingCredentials !== undefined &&
            !_.isEqual(existingCredentials, authorizer.authorizerCredentials)
          ) {
            throw new ServerlessError(
              `HTTP events sharing authorizer "${authorizer.name}" must specify the same "authorizerCredentials" value`,
              'API_GATEWAY_CONFLICTING_AUTHORIZER_CREDENTIALS',
            )
          }
          authorizerCredentialsByLogicalId.set(
            authorizerLogicalId,
            authorizer.authorizerCredentials,
          )
        }

        if (
          (authorizer.type || '').toUpperCase() === 'COGNITO_USER_POOLS' ||
          (typeof authorizer.arn === 'string' &&
            awsArnRegExs.cognitoIdpArnExpr.test(authorizer.arn))
        ) {
          authorizerProperties.Type = 'COGNITO_USER_POOLS'
          authorizerProperties.ProviderARNs = [authorizer.arn]
        } else {
          authorizerProperties.AuthorizerUri = {
            'Fn::Join': [
              '',
              [
                'arn:',
                { Ref: 'AWS::Partition' },
                ':apigateway:',
                { Ref: 'AWS::Region' },
                ':lambda:path/2015-03-31/functions/',
                authorizer.arn,
                '/invocations',
              ],
            ],
          }
          authorizerProperties.Type = authorizer.type
            ? authorizer.type.toUpperCase()
            : 'TOKEN'
        }

        _.merge(
          this.serverless.service.provider.compiledCloudFormationTemplate
            .Resources,
          {
            [authorizerLogicalId]: {
              Type: 'AWS::ApiGateway::Authorizer',
              DependsOn: authorizer.logicalId,
              Properties: authorizerProperties,
            },
          },
        )
      }
    })
  },
}
