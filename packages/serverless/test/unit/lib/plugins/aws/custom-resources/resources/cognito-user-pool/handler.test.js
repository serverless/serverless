import { describe, beforeEach, it, expect, jest } from '@jest/globals'
import path from 'path'
import { fileURLToPath } from 'url'
import loadCommonJs from '../load-common-js.js'

const handlerPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../../../../../lib/plugins/aws/custom-resources/resources/cognito-user-pool/handler.js',
)

const context = {
  invokedFunctionArn:
    'arn:aws:lambda:us-east-1:123456789012:function:custom-resource-fn',
  logStreamName: 'log-stream',
}

describe('custom-resources cognito-user-pool handler', () => {
  let sentLambdaCommands
  let sentCognitoCommands
  let handler

  beforeEach(() => {
    sentLambdaCommands = []
    sentCognitoCommands = []

    const command = (name) =>
      class {
        constructor(input) {
          this.name = name
          this.input = input
        }
      }

    class LambdaClient {
      constructor() {
        this.config = {}
      }

      async send(cmd) {
        sentLambdaCommands.push(cmd)
        return {}
      }
    }

    class CognitoIdentityProviderClient {
      constructor() {
        this.config = {}
      }

      async send(cmd) {
        sentCognitoCommands.push(cmd)
        if (cmd.name === 'ListUserPools') {
          return { UserPools: [{ Id: 'us-east-1_abc', Name: 'my-pool' }] }
        }
        if (cmd.name === 'DescribeUserPool') {
          return {
            UserPool: {
              Id: 'us-east-1_abc',
              Name: 'my-pool',
              LambdaConfig: {},
              Policies: { PasswordPolicy: {} },
              AdminCreateUserConfig: { UnusedAccountValidityDays: 7 },
            },
          }
        }
        return {}
      }
    }

    const httpsStub = {
      request: jest.fn((options, cb) => {
        cb({ statusCode: 200, headers: {} })
        return {
          on: jest.fn(),
          write: jest.fn(),
          end: jest.fn(),
        }
      }),
    }

    ;({ handler } = loadCommonJs(handlerPath, {
      '../../utils': { MAX_AWS_REQUEST_TRY: 3 },
      '@aws-sdk/client-lambda': {
        LambdaClient,
        AddPermissionCommand: command('AddPermission'),
        RemovePermissionCommand: command('RemovePermission'),
      },
      '@aws-sdk/client-cognito-identity-provider': {
        CognitoIdentityProviderClient,
        ListUserPoolsCommand: command('ListUserPools'),
        DescribeUserPoolCommand: command('DescribeUserPool'),
        UpdateUserPoolCommand: command('UpdateUserPool'),
      },
      https: httpsStub,
    }))
  })

  it('targets the qualified alias ARN and passes Qualifier on Create', async () => {
    await handler(
      {
        RequestType: 'Create',
        ResponseURL: 'https://example.com/response',
        StackId: 'stack-1',
        RequestId: 'req-1',
        LogicalResourceId: 'CustomCognito',
        ResourceProperties: {
          FunctionName: 'my-fn',
          Qualifier: 'provisioned',
          UserPoolName: 'my-pool',
          UserPoolConfigs: [{ Trigger: 'PreTokenGeneration' }],
        },
      },
      context,
    )

    expect(sentLambdaCommands).toHaveLength(1)
    expect(sentLambdaCommands[0].name).toBe('AddPermission')
    expect(sentLambdaCommands[0].input).toMatchObject({
      FunctionName: 'my-fn',
      Qualifier: 'provisioned',
      StatementId: 'my-fn-my-pool',
    })

    const updateCmd = sentCognitoCommands.find(
      (c) => c.name === 'UpdateUserPool',
    )
    expect(updateCmd.input.LambdaConfig).toEqual({
      PreTokenGeneration:
        'arn:aws:lambda:us-east-1:123456789012:function:my-fn:provisioned',
    })
  })

  it('adds permission and updates ARN when Qualifier changes on Update', async () => {
    await handler(
      {
        RequestType: 'Update',
        ResponseURL: 'https://example.com/response',
        StackId: 'stack-1',
        RequestId: 'req-2',
        LogicalResourceId: 'CustomCognito',
        OldResourceProperties: {
          FunctionName: 'my-fn',
          UserPoolName: 'my-pool',
          UserPoolConfigs: [{ Trigger: 'PreTokenGeneration' }],
        },
        ResourceProperties: {
          FunctionName: 'my-fn',
          Qualifier: 'provisioned',
          UserPoolName: 'my-pool',
          UserPoolConfigs: [{ Trigger: 'PreTokenGeneration' }],
        },
      },
      context,
    )

    expect(sentLambdaCommands).toHaveLength(1)
    expect(sentLambdaCommands[0].name).toBe('AddPermission')
    expect(sentLambdaCommands[0].input).toMatchObject({
      FunctionName: 'my-fn',
      Qualifier: 'provisioned',
    })

    const updateCmd = sentCognitoCommands.find(
      (c) => c.name === 'UpdateUserPool',
    )
    expect(updateCmd.input.LambdaConfig).toEqual({
      PreTokenGeneration:
        'arn:aws:lambda:us-east-1:123456789012:function:my-fn:provisioned',
    })
  })

  it('passes Qualifier to RemovePermission on Delete', async () => {
    await handler(
      {
        RequestType: 'Delete',
        ResponseURL: 'https://example.com/response',
        StackId: 'stack-1',
        RequestId: 'req-3',
        LogicalResourceId: 'CustomCognito',
        ResourceProperties: {
          FunctionName: 'my-fn',
          Qualifier: 'provisioned',
          UserPoolName: 'my-pool',
        },
      },
      context,
    )

    expect(sentLambdaCommands).toHaveLength(1)
    expect(sentLambdaCommands[0].name).toBe('RemovePermission')
    expect(sentLambdaCommands[0].input).toMatchObject({
      FunctionName: 'my-fn',
      Qualifier: 'provisioned',
      StatementId: 'my-fn-my-pool',
    })
  })
})
