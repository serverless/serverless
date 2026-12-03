import { describe, expect, it, jest } from '@jest/globals'
import { ServerlessError } from '@serverless/util'
import {
  TRUST_POLICY_LIMIT,
  applyTrust,
} from '../../../../../../lib/plugins/aws/cloud-extensions/trust.js'
import AwsProvider from '../../../../../../lib/plugins/aws/provider.js'
import Serverless from '../../../../../../lib/serverless.js'
import mergeIamTemplatesMixin from '../../../../../../lib/plugins/aws/package/lib/merge-iam-templates.js'
import rolesPerFunctionMixin from '../../../../../../lib/plugins/aws/package/lib/roles-per-function.js'

// An unexpected plan or template stops with a ServerlessError, which prints
// without a stack trace
const expectInternalError = (run) => {
  let error
  try {
    run()
  } catch (caught) {
    error = caught
  }
  expect(error).toBeInstanceOf(ServerlessError)
  expect(error.code).toBe('CLOUD_EXTENSIONS_INTERNAL_ERROR')
}

const ACCOUNT = '123456789012'
const LAMBDA = `arn:aws:lambda:us-east-1:${ACCOUNT}:function:`
const IAM = `arn:aws:iam::${ACCOUNT}:role`
const EXTENSION_ID = 'aws:parameterstore'

const context = (naming) => ({
  partition: 'aws',
  region: 'us-east-1',
  accountId: ACCOUNT,
  service: 'myapp',
  stage: 'dev',
  naming,
})

// The provider's naming, for logical IDs
const createNaming = () => {
  const serverless = new Serverless({ commands: [], options: {} })
  serverless.credentialProviders = { aws: { getCredentials: jest.fn() } }
  serverless.service.service = 'myapp'
  serverless.service.provider.name = 'aws'
  const provider = new AwsProvider(serverless, {
    stage: 'dev',
    region: 'us-east-1',
  })
  serverless.setProvider('aws', provider)
  return provider.naming
}

const naming = createNaming()

const placeholderRole = (placeholder, properties = {}) => ({
  Type: 'AWS::IAM::Role',
  Properties: {
    Path: '/',
    AssumeRolePolicyDocument: placeholder,
    ...properties,
  },
})

const statement = (arnLike) => ({
  Version: '2012-10-17',
  Statement: [
    {
      Effect: 'Allow',
      Principal: { AWS: '*' },
      Action: 'sts:AssumeRole',
      Condition: {
        StringEquals: { 'aws:PrincipalAccount': ACCOUNT },
        ArnLike: arnLike,
      },
    },
  ],
})

const roleArnOf = (name, path = '/') => `${IAM}${path}${name}`

const PSEUDO_VALUES = {
  'AWS::AccountId': ACCOUNT,
  'AWS::Partition': 'aws',
  'AWS::Region': 'us-east-1',
}

/**
 * A policy as CloudFormation deploys it: the pseudo parameters substituted,
 * other intrinsics as written.
 */
const resolve = (value, pseudo = PSEUDO_VALUES) => {
  if (Array.isArray(value)) return value.map((item) => resolve(item, pseudo))
  if (value === null || typeof value !== 'object') return value
  const [key, ...more] = Object.keys(value)
  if (more.length === 0 && key === 'Ref' && value.Ref in pseudo) {
    return pseudo[value.Ref]
  }
  if (
    more.length === 0 &&
    key === 'Fn::Sub' &&
    typeof value['Fn::Sub'] === 'string'
  ) {
    return value['Fn::Sub'].replace(
      /\$\{(!?)([^}]*)\}/g,
      (match, literal, name) =>
        literal ? `\${${name}}` : (pseudo[name] ?? match),
    )
  }
  return Object.fromEntries(
    Object.entries(value).map(([k, item]) => [k, resolve(item, pseudo)]),
  )
}

const sharedRoleResource = () => ({
  Type: 'AWS::IAM::Role',
  Properties: {
    Path: '/',
    RoleName: {
      'Fn::Join': ['-', ['myapp', 'dev', { Ref: 'AWS::Region' }, 'lambdaRole']],
    },
  },
})

/**
 * A template with one extension role and a Lambda resource per function, and
 * the roles entry compile.js returns for it.
 *
 * @param {Object<string, object>} functions - by name: the resource's
 *   Properties (FunctionName defaults to `myapp-dev-<name>`; Role to the
 *   shared role)
 * @param {object} [resources] - more resources
 */
const scenario = (functions, resources = {}) => {
  const placeholder = { Version: '2012-10-17', Statement: [] }
  const template = {
    Resources: {
      IamRoleLambdaExecution: sharedRoleResource(),
      CloudExtensionsAwsParameterstoreRole: placeholderRole(placeholder),
      ...resources,
    },
  }
  for (const [name, properties] of Object.entries(functions)) {
    template.Resources[naming.getLambdaLogicalId(name)] = {
      Type: 'AWS::Lambda::Function',
      Properties: {
        FunctionName: `myapp-dev-${name}`,
        Role: { 'Fn::GetAtt': ['IamRoleLambdaExecution', 'Arn'] },
        ...properties,
      },
    }
  }
  const roles = [
    {
      logicalId: 'CloudExtensionsAwsParameterstoreRole',
      profile: {
        key: '$provider',
        name: 'myapp-dev',
        ownerFunction: null,
        functions: Object.keys(functions).sort(),
        extensions: {},
      },
      extensionId: EXTENSION_ID,
      placeholder,
    },
  ]
  const rawTrustOf = () =>
    template.Resources.CloudExtensionsAwsParameterstoreRole.Properties
      .AssumeRolePolicyDocument
  const trustOf = () => resolve(rawTrustOf())
  return { template, roles, trustOf, rawTrustOf }
}

const pad = (n) => String(n).padStart(2, '0')

// `count` functions whose names are `length` characters long
const longNamedFunctions = (count, length = 40, properties = () => ({})) =>
  Object.fromEntries(
    Array.from({ length: count }, (_, i) => {
      const name = `f${pad(i + 1)}`
      const functionName = `myapp-dev-${name}-`.padEnd(length, 'x')
      return [name, { FunctionName: functionName, ...properties(name, i) }]
    }),
  )

// 20 functions whose names, each within Lambda's limit of 64 characters,
// make the functions shape exactly `length` characters long
const functionsOfLength = (length) => {
  const count = 20
  const measure = (names) =>
    JSON.stringify(
      statement({
        'lambda:SourceFunctionArn': names.map((name) => `${LAMBDA}${name}`),
      }),
    ).length
  const budget = length - measure(Array(count).fill(''))
  const functions = Object.fromEntries(
    Array.from({ length: count }, (_, i) => {
      const name = `f${pad(i + 1)}`
      const nameLength =
        Math.floor(budget / count) + (i < budget % count ? 1 : 0)
      return [
        name,
        { FunctionName: `myapp-dev-${name}-`.padEnd(nameLength, 'x') },
      ]
    }),
  )
  const names = Object.values(functions).map(({ FunctionName }) => FunctionName)
  for (const name of names) expect(name.length).toBeLessThanOrEqual(64)
  expect(measure(names)).toBe(length)
  return functions
}

describe('test/unit/lib/plugins/aws/cloud-extensions/trust.test.js', () => {
  describe('shapes', () => {
    it('lists each function of the profile by its ARN while the list fits', () => {
      const { template, roles, trustOf } = scenario({
        api: {},
        billing: {},
        worker: {},
      })

      const result = applyTrust(template, roles, context(naming))

      expect(trustOf()).toEqual(
        statement({
          'lambda:SourceFunctionArn': [
            `${LAMBDA}myapp-dev-api`,
            `${LAMBDA}myapp-dev-billing`,
            `${LAMBDA}myapp-dev-worker`,
          ],
        }),
      )
      expect(result).toEqual([
        {
          logicalId: 'CloudExtensionsAwsParameterstoreRole',
          shape: 'functions',
        },
      ])
    })

    it('trusts the shared role of the functions when their list is too long', () => {
      const { template, roles, trustOf } = scenario(longNamedFunctions(40))

      const [{ shape }] = applyTrust(template, roles, context(naming))

      expect(shape).toBe('roles')
      expect(trustOf()).toEqual(
        statement({
          'lambda:SourceFunctionArn': `${LAMBDA}*`,
          'aws:PrincipalArn': [roleArnOf('myapp-dev-us-east-1-lambdaRole')],
        }),
      )
    })

    it('lists a custom function name and a custom role name with its path exactly', () => {
      const { template, roles, trustOf } = scenario(
        {
          ...longNamedFunctions(40),
          reader: {
            FunctionName: 'my-custom-reader',
            Role: { 'Fn::GetAtt': ['CustomRole', 'Arn'] },
          },
        },
        {
          CustomRole: {
            Type: 'AWS::IAM::Role',
            Properties: { RoleName: 'cx-p23-custom-role', Path: '/cx/p23/' },
          },
        },
      )

      applyTrust(template, roles, context(naming))

      expect(trustOf()).toEqual(
        statement({
          'lambda:SourceFunctionArn': `${LAMBDA}*`,
          'aws:PrincipalArn': [
            roleArnOf('myapp-dev-us-east-1-lambdaRole'),
            roleArnOf('cx-p23-custom-role', '/cx/p23/'),
          ],
        }),
      )
    })

    it('lists a custom function name exactly while the functions fit', () => {
      const { template, roles, trustOf } = scenario(
        {
          api: {},
          reader: {
            FunctionName: 'my-custom-reader',
            Role: { 'Fn::GetAtt': ['CustomRole', 'Arn'] },
          },
        },
        {
          CustomRole: {
            Type: 'AWS::IAM::Role',
            Properties: { RoleName: 'cx-p23-custom-role', Path: '/cx/p23/' },
          },
        },
      )

      applyTrust(template, roles, context(naming))

      expect(trustOf()).toEqual(
        statement({
          'lambda:SourceFunctionArn': [
            `${LAMBDA}myapp-dev-api`,
            `${LAMBDA}my-custom-reader`,
          ],
        }),
      )
    })

    it('uses a role ARN given as a string as is', () => {
      const arn = `${IAM}/team/shared-reader`
      const { template, roles, trustOf } = scenario({
        ...longNamedFunctions(40),
        reader: { Role: arn },
      })

      applyTrust(template, roles, context(naming))

      expect(trustOf().Statement[0].Condition.ArnLike).toEqual({
        'lambda:SourceFunctionArn': `${LAMBDA}*`,
        'aws:PrincipalArn': [roleArnOf('myapp-dev-us-east-1-lambdaRole'), arn],
      })
    })

    it('collapses the Framework-generated roles into a pattern per path and keeps custom-named roles exact', () => {
      const functions = longNamedFunctions(40, 40, (name) => ({
        Role: {
          'Fn::GetAtt': [
            `${naming.getNormalizedFunctionName(name)}IamRoleLambdaExecution`,
            'Arn',
          ],
        },
      }))
      const resources = {}
      for (const name of Object.keys(functions)) {
        resources[
          `${naming.getNormalizedFunctionName(name)}IamRoleLambdaExecution`
        ] = {
          Type: 'AWS::IAM::Role',
          Properties: {
            Path: name === 'f40' ? '/team/' : '/',
            RoleName: {
              'Fn::Join': [
                '-',
                ['myapp', 'dev', name, { Ref: 'AWS::Region' }, 'lambdaRole'],
              ],
            },
          },
        }
      }
      functions.custom = { Role: { 'Fn::GetAtt': ['CustomRole', 'Arn'] } }
      resources.CustomRole = {
        Type: 'AWS::IAM::Role',
        Properties: { RoleName: 'team-reader' },
      }
      // A role of the user's, named like the Framework's
      functions.lookalike = { Role: { 'Fn::GetAtt': ['UserRole', 'Arn'] } }
      resources.UserRole = {
        Type: 'AWS::IAM::Role',
        Properties: { RoleName: 'myapp-dev-reader' },
      }
      const { template, roles, trustOf } = scenario(functions, resources)

      const [{ shape }] = applyTrust(template, roles, context(naming))

      expect(shape).toBe('rolePattern')
      expect(trustOf()).toEqual(
        statement({
          'lambda:SourceFunctionArn': `${LAMBDA}*`,
          'aws:PrincipalArn': [
            roleArnOf('team-reader'),
            roleArnOf('myapp-dev-*'),
            roleArnOf('myapp-dev-*', '/team/'),
            roleArnOf('myapp-dev-reader'),
          ],
        }),
      )
    })

    it('keeps a role the Framework names after another service exact', () => {
      const functions = longNamedFunctions(40)
      const { template, roles, trustOf } = scenario(functions)
      template.Resources.IamRoleLambdaExecution.Properties.RoleName =
        'other-dev-reader'

      applyTrust(template, roles, context(naming))

      expect(trustOf().Statement[0].Condition.ArnLike).toEqual({
        'lambda:SourceFunctionArn': `${LAMBDA}*`,
        'aws:PrincipalArn': [roleArnOf('other-dev-reader')],
      })
    })

    it('names the functions on custom roles when no shape fits', () => {
      const functions = longNamedFunctions(60, 40, (name) => ({
        Role: { 'Fn::GetAtt': [`Role${name}`, 'Arn'] },
      }))
      functions.api = {}
      const resources = {}
      for (const name of Object.keys(functions)) {
        if (name === 'api') continue
        resources[`Role${name}`] = {
          Type: 'AWS::IAM::Role',
          Properties: { RoleName: `team-reader-role-${name}` },
        }
      }
      const { template, roles } = scenario(functions, resources)
      const list = Array.from({ length: 60 }, (_, i) => `f${pad(i + 1)}`)

      expect(() => applyTrust(template, roles, context(naming))).toThrow(
        expect.objectContaining({
          code: 'CLOUD_EXTENSIONS_TOO_MANY_ROLES',
          message: `The role for cloudExtensions['aws:parameterstore'] on profile myapp-dev must trust 60 different custom roles, more than an IAM trust policy holds. For functions ${list.join(', ')}: remove role to use the Framework's role, let them share one role, or move some to another profile.`,
        }),
      )
    })
  })

  describe('dependency cycles', () => {
    // reader runs with UserRole and gets a name from CloudFormation, so the
    // trust names roles; writer depends on the profile through its entry
    const cycleScenario = (roleProperties) => {
      const functions = {
        reader: {
          FunctionName: undefined,
          Role: { 'Fn::GetAtt': ['UserRole', 'Arn'] },
        },
        writer: {},
      }
      const resources = {
        UserRole: {
          Type: 'AWS::IAM::Role',
          Properties: {
            Policies: [
              {
                PolicyDocument: {
                  Statement: [
                    {
                      Effect: 'Allow',
                      Action: 'lambda:InvokeFunction',
                      Resource: {
                        'Fn::GetAtt': [
                          naming.getLambdaLogicalId('writer'),
                          'Arn',
                        ],
                      },
                    },
                  ],
                },
              },
            ],
            ...roleProperties,
          },
        },
        Profile: {
          Type: 'AWS::CloudExtensions::Profile',
          Properties: {
            RoleArn: {
              'Fn::GetAtt': ['CloudExtensionsAwsParameterstoreRole', 'Arn'],
            },
          },
        },
        Entry: {
          Type: 'AWS::CloudExtensions::ProfileEntry',
          Properties: { ProfileId: { Ref: 'Profile' } },
        },
      }
      const built = scenario(functions, resources)
      built.template.Resources[naming.getLambdaLogicalId('writer')].DependsOn =
        ['Entry']
      return built
    }

    it('stops when a trusted role depends on the extension role', () => {
      const { template, roles } = cycleScenario({})

      expect(() => applyTrust(template, roles, context(naming))).toThrow(
        expect.objectContaining({
          code: 'CLOUD_EXTENSIONS_TRUST_CYCLE',
          message: `The role for cloudExtensions['aws:parameterstore'] on profile myapp-dev must trust role UserRole of functions reader, but UserRole depends on that profile, a dependency cycle CloudFormation doesn't deploy. Set RoleName on UserRole, so the trust policy names the role without depending on it.`,
        }),
      )
    })

    it('stops when a trusted role named through Fn::Sub depends on the extension role', () => {
      const { template, roles } = cycleScenario({})
      template.Resources[naming.getLambdaLogicalId('reader')].Properties.Role =
        { 'Fn::Sub': '${UserRole.Arn}' }

      expect(() => applyTrust(template, roles, context(naming))).toThrow(
        expect.objectContaining({ code: 'CLOUD_EXTENSIONS_TRUST_CYCLE' }),
      )
    })

    it('names a role with a RoleName without depending on it', () => {
      const { template, roles, trustOf } = cycleScenario({
        RoleName: 'team-reader',
      })

      const [{ shape }] = applyTrust(template, roles, context(naming))

      expect(shape).toBe('roles')
      expect(trustOf().Statement[0].Condition.ArnLike).toEqual({
        'lambda:SourceFunctionArn': `${LAMBDA}*`,
        'aws:PrincipalArn': [
          roleArnOf('team-reader'),
          roleArnOf('myapp-dev-us-east-1-lambdaRole'),
        ],
      })
    })

    it('trusts a role by Fn::GetAtt when it does not depend on the extension role', () => {
      const { template, roles, trustOf } = cycleScenario({})
      delete template.Resources[naming.getLambdaLogicalId('writer')].DependsOn

      const [{ shape }] = applyTrust(template, roles, context(naming))

      expect(shape).toBe('roles')
      expect(
        trustOf().Statement[0].Condition.ArnLike['aws:PrincipalArn'],
      ).toContainEqual({ 'Fn::GetAtt': ['UserRole', 'Arn'] })
    })
  })

  describe('measuring', () => {
    it('keeps a policy of exactly the limit in its shape', () => {
      const { template, roles, trustOf } = scenario(
        functionsOfLength(TRUST_POLICY_LIMIT),
      )

      const [{ shape }] = applyTrust(template, roles, context(naming))

      expect(shape).toBe('functions')
      expect(JSON.stringify(trustOf())).toHaveLength(2048)
    })

    it('moves a policy one character over the limit to the next shape', () => {
      const { template, roles } = scenario(
        functionsOfLength(TRUST_POLICY_LIMIT + 1),
      )

      const [{ shape }] = applyTrust(template, roles, context(naming))

      expect(shape).toBe('roles')
    })

    it('lists a function whose name is an intrinsic by a Sub of its name and counts it at 64 characters', () => {
      const name = { Ref: 'FunctionNameParameter' }
      const few = scenario({ api: {}, reader: { FunctionName: name } })

      applyTrust(few.template, few.roles, context(naming))

      expect(few.trustOf().Statement[0].Condition.ArnLike).toEqual({
        'lambda:SourceFunctionArn': [
          `${LAMBDA}myapp-dev-api`,
          {
            'Fn::Sub': [
              'arn:${AWS::Partition}:lambda:${AWS::Region}:${AWS::AccountId}:function:${Name}',
              { Name: name },
            ],
          },
        ],
      })

      // 18 such ARNs at 64 characters pass the limit; as written they are short
      const many = scenario(
        Object.fromEntries(
          Array.from({ length: 18 }, (_, i) => [
            `f${pad(i)}`,
            { FunctionName: { Ref: `Name${i}` } },
          ]),
        ),
      )
      const [{ shape }] = applyTrust(many.template, many.roles, context(naming))
      expect(shape).toBe('roles')
    })

    it('trusts the roles when a function name refers to a resource of the template', () => {
      // Listing such a name would make the extension role depend on that
      // resource, here a function that depends on the profile's entries and,
      // through them, on the extension role
      const names = [
        { 'Fn::Sub': '${WorkerLambdaFunction}-reader' },
        { 'Fn::Sub': '${WorkerLambdaFunction.Arn}-reader' },
        {
          'Fn::Sub': [
            '${Prefix}-reader',
            { Prefix: { Ref: 'WorkerLambdaFunction' } },
          ],
        },
        { 'Fn::Join': ['-', [{ Ref: 'WorkerLambdaFunction' }, 'reader']] },
        { 'Fn::GetAtt': ['WorkerLambdaFunction', 'Arn'] },
      ]
      for (const name of names) {
        const { template, roles, rawTrustOf } = scenario({
          worker: {},
          reader: { FunctionName: name },
        })

        const [{ shape }] = applyTrust(template, roles, context(naming))

        expect(shape).toBe('roles')
        expect(JSON.stringify(rawTrustOf())).not.toContain(
          'WorkerLambdaFunction',
        )
      }
    })

    it('lists a function whose name refers only to parameters and pseudo parameters', () => {
      const name = {
        'Fn::Sub': [
          '${AWS::StackName}-${Prefix}-${NameParameter}-${!Literal}',
          { Prefix: { Ref: 'PrefixParameter' } },
        ],
      }
      const { template, roles, rawTrustOf } = scenario({
        worker: {},
        reader: { FunctionName: name },
      })

      const [{ shape }] = applyTrust(template, roles, context(naming))

      expect(shape).toBe('functions')
      expect(
        rawTrustOf().Statement[0].Condition.ArnLike['lambda:SourceFunctionArn'],
      ).toContainEqual({
        'Fn::Sub': [
          'arn:${AWS::Partition}:lambda:${AWS::Region}:${AWS::AccountId}:function:${Name}',
          { Name: name },
        ],
      })
    })

    it('counts a role ARN written as a Sub of text and pseudo parameters as it deploys', () => {
      const withSubRoles = (count, path) =>
        scenario(
          longNamedFunctions(40, 40, (name, i) =>
            i < count
              ? {
                  Role: {
                    'Fn::Sub': `arn:\${AWS::Partition}:iam::\${AWS::AccountId}:role${path}r${i}`,
                  },
                }
              : {},
          ),
        )

      // Short ARNs, counted as written: 20 of them fit
      const short = withSubRoles(20, '/')
      const [{ shape }] = applyTrust(
        short.template,
        short.roles,
        context(naming),
      )
      expect(shape).toBe('roles')

      // A long path is counted: five such roles pass the limit
      const long = withSubRoles(5, `/${'p'.repeat(400)}/`)
      expect(() =>
        applyTrust(long.template, long.roles, context(naming)),
      ).toThrow(
        expect.objectContaining({ code: 'CLOUD_EXTENSIONS_TOO_MANY_ROLES' }),
      )
    })

    it('counts an imported role at 64 characters', () => {
      const withImports = (count) =>
        scenario(
          longNamedFunctions(40, 40, (name, i) =>
            i < count ? { Role: { 'Fn::ImportValue': `r${i}` } } : {},
          ),
        )

      const fits = withImports(15)
      const [{ shape }] = applyTrust(fits.template, fits.roles, context(naming))
      expect(shape).toBe('roles')
      expect(
        fits.trustOf().Statement[0].Condition.ArnLike['aws:PrincipalArn'],
      ).toEqual([
        ...Array.from({ length: 15 }, (_, i) => ({
          'Fn::ImportValue': `r${i}`,
        })),
        roleArnOf('myapp-dev-us-east-1-lambdaRole'),
      ])

      // As written, 20 imports fit; counted at 64 characters, they don't
      const tooMany = withImports(20)
      expect(() =>
        applyTrust(tooMany.template, tooMany.roles, context(naming)),
      ).toThrow(
        expect.objectContaining({ code: 'CLOUD_EXTENSIONS_TOO_MANY_ROLES' }),
      )
    })

    it('emits a role whose name is unknown by its Fn::GetAtt and counts the name at 64 characters', () => {
      const functions = longNamedFunctions(40)
      const { template, roles, trustOf } = scenario(functions)
      delete template.Resources.IamRoleLambdaExecution.Properties.RoleName

      applyTrust(template, roles, context(naming))

      expect(trustOf().Statement[0].Condition.ArnLike).toEqual({
        'lambda:SourceFunctionArn': `${LAMBDA}*`,
        'aws:PrincipalArn': [
          { 'Fn::GetAtt': ['IamRoleLambdaExecution', 'Arn'] },
        ],
      })

      // 20 roles named by CloudFormation pass the limit at 64 characters
      const unnamed = longNamedFunctions(40, 40, (name, i) =>
        i < 20 ? { Role: { 'Fn::GetAtt': [`Role${name}`, 'Arn'] } } : {},
      )
      const resources = {}
      for (const name of Object.keys(unnamed).slice(0, 20)) {
        resources[`Role${name}`] = { Type: 'AWS::IAM::Role', Properties: {} }
      }
      const many = scenario(unnamed, resources)
      expect(() =>
        applyTrust(many.template, many.roles, context(naming)),
      ).toThrow(
        expect.objectContaining({ code: 'CLOUD_EXTENSIONS_TOO_MANY_ROLES' }),
      )
    })

    it('evaluates a role name joined from strings and pseudo parameters', () => {
      const functions = longNamedFunctions(40)
      const { template, roles, trustOf } = scenario(functions)
      template.Resources.IamRoleLambdaExecution.Properties.RoleName = {
        'Fn::Join': [
          '_',
          [
            'r',
            { Ref: 'AWS::Partition' },
            { Ref: 'AWS::AccountId' },
            { Ref: 'AWS::Region' },
          ],
        ],
      }

      applyTrust(template, roles, context(naming))

      expect(
        trustOf().Statement[0].Condition.ArnLike['aws:PrincipalArn'],
      ).toEqual([roleArnOf(`r_aws_${ACCOUNT}_us-east-1`)])
    })

    it('measures with the partition and Region it is given', () => {
      const functions = functionsOfLength(TRUST_POLICY_LIMIT)
      const inAws = scenario(structuredClone(functions))
      const inGovCloud = scenario(structuredClone(functions))

      const [{ shape: aws }] = applyTrust(
        inAws.template,
        inAws.roles,
        context(naming),
      )
      const [{ shape: govCloud }] = applyTrust(
        inGovCloud.template,
        inGovCloud.roles,
        {
          ...context(naming),
          partition: 'aws-us-gov',
          region: 'us-gov-west-1',
        },
      )

      expect(aws).toBe('functions')
      expect(govCloud).toBe('roles')
    })
  })

  describe('account, partition and Region', () => {
    const SUB_LAMBDA =
      'arn:${AWS::Partition}:lambda:${AWS::Region}:${AWS::AccountId}:function:'
    const SUB_IAM = 'arn:${AWS::Partition}:iam::${AWS::AccountId}:role'

    const rawStatement = (arnLike) => ({
      Version: '2012-10-17',
      Statement: [
        {
          Effect: 'Allow',
          Principal: { AWS: '*' },
          Action: 'sts:AssumeRole',
          Condition: {
            StringEquals: { 'aws:PrincipalAccount': { Ref: 'AWS::AccountId' } },
            ArnLike: arnLike,
          },
        },
      ],
    })

    it('writes them as pseudo parameters in the functions shape', () => {
      const { template, roles, rawTrustOf } = scenario({ api: {}, worker: {} })

      applyTrust(template, roles, context(naming))

      expect(rawTrustOf()).toEqual(
        rawStatement({
          'lambda:SourceFunctionArn': [
            { 'Fn::Sub': `${SUB_LAMBDA}myapp-dev-api` },
            { 'Fn::Sub': `${SUB_LAMBDA}myapp-dev-worker` },
          ],
        }),
      )
    })

    it('writes them as pseudo parameters in the role shapes, the Region of a role name included', () => {
      const exact = scenario(longNamedFunctions(40))
      applyTrust(exact.template, exact.roles, context(naming))

      expect(exact.rawTrustOf()).toEqual(
        rawStatement({
          'lambda:SourceFunctionArn': { 'Fn::Sub': `${SUB_LAMBDA}*` },
          'aws:PrincipalArn': [
            { 'Fn::Sub': `${SUB_IAM}/myapp-dev-\${AWS::Region}-lambdaRole` },
          ],
        }),
      )

      const generated = (name) =>
        `${naming.getNormalizedFunctionName(name)}IamRoleLambdaExecution`
      const functions = longNamedFunctions(40, 40, (name) => ({
        Role: { 'Fn::GetAtt': [generated(name), 'Arn'] },
      }))
      const resources = {}
      for (const name of Object.keys(functions)) {
        resources[generated(name)] = {
          Type: 'AWS::IAM::Role',
          Properties: { RoleName: `myapp-dev-${name}-reader` },
        }
      }
      const pattern = scenario(functions, resources)
      applyTrust(pattern.template, pattern.roles, context(naming))

      expect(pattern.rawTrustOf()).toEqual(
        rawStatement({
          'lambda:SourceFunctionArn': { 'Fn::Sub': `${SUB_LAMBDA}*` },
          'aws:PrincipalArn': [{ 'Fn::Sub': `${SUB_IAM}/myapp-dev-*` }],
        }),
      )
    })

    it('writes no account, partition or Region as text', () => {
      const shapes = [scenario({ api: {} }), scenario(longNamedFunctions(40))]
      for (const { template, roles, rawTrustOf } of shapes) {
        applyTrust(template, roles, context(naming))
        const written = JSON.stringify(rawTrustOf())
        expect(written).not.toContain(ACCOUNT)
        expect(written).not.toContain('us-east-1')
        expect(written).not.toContain('arn:aws:')
      }
    })

    it('deploys as the policy it measured', () => {
      const { template, roles, rawTrustOf } = scenario(
        functionsOfLength(TRUST_POLICY_LIMIT),
      )

      applyTrust(template, roles, context(naming))

      const deployed = resolve(rawTrustOf())
      expect(JSON.stringify(deployed)).toHaveLength(TRUST_POLICY_LIMIT)
      expect(deployed).toEqual(
        statement({
          'lambda:SourceFunctionArn': Object.keys(template.Resources)
            .filter((id) => id.endsWith('LambdaFunction'))
            .map(
              (id) =>
                `${LAMBDA}${template.Resources[id].Properties.FunctionName}`,
            ),
        }),
      )
      // In another account, partition and Region, the same text trusts that
      // account's functions
      expect(
        resolve(rawTrustOf(), {
          'AWS::AccountId': '210987654321',
          'AWS::Partition': 'aws-cn',
          'AWS::Region': 'cn-north-1',
        }).Statement[0].Condition.StringEquals,
      ).toEqual({ 'aws:PrincipalAccount': '210987654321' })
    })

    it('escapes ${ in a role path for Fn::Sub', () => {
      const { template, roles, trustOf, rawTrustOf } = scenario(
        {
          ...longNamedFunctions(40),
          reader: { Role: { 'Fn::GetAtt': ['CustomRole', 'Arn'] } },
        },
        {
          CustomRole: {
            Type: 'AWS::IAM::Role',
            Properties: { RoleName: 'reader', Path: '/a${b}/' },
          },
        },
      )

      applyTrust(template, roles, context(naming))

      expect(
        rawTrustOf().Statement[0].Condition.ArnLike['aws:PrincipalArn'][1],
      ).toEqual({ 'Fn::Sub': `${SUB_IAM}/a\${!b}/reader` })
      expect(
        trustOf().Statement[0].Condition.ArnLike['aws:PrincipalArn'][1],
      ).toBe(roleArnOf('reader', '/a${b}/'))
    })

    it('counts a role path only known at deploy at the longest path', () => {
      // Roles on the first `unknown` functions have a path set by a parameter
      const withPaths = (unknown) => {
        const functions = longNamedFunctions(40, 40, (name, i) =>
          i < 14 ? { Role: { 'Fn::GetAtt': [`Role${name}`, 'Arn'] } } : {},
        )
        const resources = {}
        Object.keys(functions)
          .slice(0, 14)
          .forEach((name, i) => {
            resources[`Role${name}`] = {
              Type: 'AWS::IAM::Role',
              Properties: {
                RoleName: `reader-${name}`,
                Path: i < unknown ? { Ref: 'RolePath' } : '/',
              },
            }
          })
        return scenario(functions, resources)
      }

      const known = withPaths(0)
      expect(applyTrust(known.template, known.roles, context(naming))).toEqual([
        expect.objectContaining({ shape: 'roles' }),
      ])

      // Counted at 512 characters, three such paths pass the limit
      const unknown = withPaths(3)
      expect(() =>
        applyTrust(unknown.template, unknown.roles, context(naming)),
      ).toThrow(
        expect.objectContaining({ code: 'CLOUD_EXTENSIONS_TOO_MANY_ROLES' }),
      )
    })
  })

  describe('user trust', () => {
    it('keeps a trust policy that replaced the placeholder', () => {
      const { template, roles, rawTrustOf } = scenario({ api: {} })
      const own = statement({ 'lambda:SourceFunctionArn': `${LAMBDA}team-*` })
      template.Resources.CloudExtensionsAwsParameterstoreRole.Properties.AssumeRolePolicyDocument =
        own

      expect(applyTrust(template, roles, context(naming))).toEqual([])
      expect(rawTrustOf()).toBe(own)
    })

    it('keeps statements merged into the placeholder', () => {
      const { template, roles, rawTrustOf } = scenario({ api: {} })
      const own = { Effect: 'Allow', Principal: { AWS: ACCOUNT } }
      rawTrustOf().Statement.push(own)

      applyTrust(template, roles, context(naming))

      expect(rawTrustOf()).toEqual({
        Version: '2012-10-17',
        Statement: [own],
      })
    })

    it('leaves a removed role alone', () => {
      const { template, roles } = scenario({ api: {} })
      delete template.Resources.CloudExtensionsAwsParameterstoreRole

      expect(applyTrust(template, roles, context(naming))).toEqual([])
      expect(template.Resources.CloudExtensionsAwsParameterstoreRole).toBe(
        undefined,
      )
    })
  })

  describe('with the roles the Framework creates', () => {
    // A service with real IAM compilation, its functions compiled as the
    // functions compiler leaves them
    const buildService = ({ functions, iam }) => {
      const serverless = new Serverless({ commands: [], options: {} })
      serverless.cli = { log: jest.fn() }
      serverless.credentialProviders = { aws: { getCredentials: jest.fn() } }
      serverless.service.service = 'myapp'
      serverless.service.provider.name = 'aws'
      serverless.service.provider.compiledCloudFormationTemplate = {
        Resources: {},
        Outputs: {},
      }
      if (iam) serverless.service.provider.iam = iam
      serverless.setProvider(
        'aws',
        new AwsProvider(serverless, { stage: 'dev', region: 'us-east-1' }),
      )
      serverless.service.functions = functions
      const provider = serverless.getProvider('aws')
      const template =
        serverless.service.provider.compiledCloudFormationTemplate
      for (const [name, functionObject] of Object.entries(functions)) {
        template.Resources[provider.naming.getLambdaLogicalId(name)] = {
          Type: 'AWS::Lambda::Function',
          Properties: {
            FunctionName: functionObject.name ?? `myapp-dev-${name}`,
            Role: { 'Fn::GetAtt': ['IamRoleLambdaExecution', 'Arn'] },
          },
        }
      }
      const ctx = {
        serverless,
        provider,
        ...mergeIamTemplatesMixin,
        ...rolesPerFunctionMixin,
      }
      ctx.mergeIamTemplates()
      ctx.createRolesPerFunction()

      const placeholder = { Version: '2012-10-17', Statement: [] }
      template.Resources.CloudExtensionsAwsParameterstoreRole =
        placeholderRole(placeholder)
      const roles = [
        {
          logicalId: 'CloudExtensionsAwsParameterstoreRole',
          profile: { name: 'myapp-dev', functions: Object.keys(functions) },
          extensionId: EXTENSION_ID,
          placeholder,
        },
      ]
      return {
        template,
        roles,
        naming: provider.naming,
        trustOf: () =>
          resolve(
            template.Resources.CloudExtensionsAwsParameterstoreRole.Properties
              .AssumeRolePolicyDocument,
          ),
      }
    }

    const handlers = (count) =>
      Object.fromEntries(
        Array.from({ length: count }, (_, i) => [
          `function${pad(i + 1)}WithALongerName`,
          { handler: 'handler.handler' },
        ]),
      )

    it('trusts the shared role by its default name', () => {
      const service = buildService({ functions: handlers(40) })

      const [{ shape }] = applyTrust(
        service.template,
        service.roles,
        context(service.naming),
      )

      expect(shape).toBe('roles')
      expect(service.trustOf().Statement[0].Condition.ArnLike).toEqual({
        'lambda:SourceFunctionArn': `${LAMBDA}*`,
        'aws:PrincipalArn': [roleArnOf('myapp-dev-us-east-1-lambdaRole')],
      })
    })

    it('trusts the shared role by its custom name and path', () => {
      const service = buildService({
        functions: handlers(40),
        iam: { role: { name: 'team-reader', path: '/team/' } },
      })

      applyTrust(service.template, service.roles, context(service.naming))

      expect(
        service.trustOf().Statement[0].Condition.ArnLike['aws:PrincipalArn'],
      ).toEqual([roleArnOf('team-reader', '/team/')])
    })

    it('trusts the per-function roles by a pattern in perFunction mode', () => {
      const service = buildService({
        functions: handlers(40),
        iam: { role: { mode: 'perFunction' } },
      })
      expect(service.template.Resources.IamRoleLambdaExecution).toBe(undefined)

      const [{ shape }] = applyTrust(
        service.template,
        service.roles,
        context(service.naming),
      )

      expect(shape).toBe('rolePattern')
      expect(service.trustOf().Statement[0].Condition.ArnLike).toEqual({
        'lambda:SourceFunctionArn': `${LAMBDA}*`,
        'aws:PrincipalArn': [roleArnOf('myapp-dev-*')],
      })
    })

    it('lists the per-function roles exactly while they fit', () => {
      // Function names too long to list, roles few enough to
      const functions = handlers(18)
      for (const [name, functionObject] of Object.entries(functions)) {
        functionObject.name = `myapp-dev-${name}-`.padEnd(64, 'x')
      }
      const service = buildService({
        functions,
        iam: { role: { mode: 'perFunction' } },
      })

      const [{ shape }] = applyTrust(
        service.template,
        service.roles,
        context(service.naming),
      )

      expect(shape).toBe('roles')
      expect(
        service.trustOf().Statement[0].Condition.ArnLike['aws:PrincipalArn'],
      ).toContain(
        roleArnOf('myapp-dev-function01WithALongerName-us-east-1-lambdaRole'),
      )
    })

    it('trusts a dedicated role next to the shared one', () => {
      const functions = handlers(40)
      functions.reader = {
        handler: 'handler.handler',
        iam: { role: { statements: [] } },
      }
      const service = buildService({ functions })

      applyTrust(service.template, service.roles, context(service.naming))

      expect(
        service.trustOf().Statement[0].Condition.ArnLike['aws:PrincipalArn'],
      ).toEqual([
        roleArnOf('myapp-dev-us-east-1-lambdaRole'),
        roleArnOf('myapp-dev-reader-us-east-1-lambdaRole'),
      ])
    })
  })
})

describe('applyTrust on a template it did not expect', () => {
  it('stops with a ServerlessError when a function has no role', () => {
    const { template, roles } = scenario({ api: { Role: undefined } })

    expectInternalError(() => applyTrust(template, roles, context(naming)))
  })

  it('stops with a ServerlessError when no function of the profile is in the template', () => {
    const { template, roles } = scenario({ api: {} })
    delete template.Resources[naming.getLambdaLogicalId('api')]

    expectInternalError(() => applyTrust(template, roles, context(naming)))
  })
})
