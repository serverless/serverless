import { describe, it, expect } from '@jest/globals'

const normalizeFiles = (
  await import('../../../../../../lib/plugins/aws/lib/normalize-files.js')
).default

const options = (...names) => ({ ignoredEnvironmentVariables: names })

// What two packages of one service differ in when only a release id in
// `provider.environment` changed: each function's variable, each version's
// logical id (its digest covers the environment) and every reference to it.
const functionTemplate = ({ release, versionDigest, other = 'same' }) => ({
  AWSTemplateFormatVersion: '2010-09-09',
  Resources: {
    AlphaLambdaFunction: {
      Type: 'AWS::Lambda::Function',
      Properties: {
        Code: {
          S3Bucket: 'bucket',
          S3Key: `serverless/svc/dev/${release}/a.zip`,
        },
        Environment: {
          Variables: { SENTRY_RELEASE: release, OTHER: other },
        },
      },
    },
    [`AlphaLambdaVersion${versionDigest}`]: {
      Type: 'AWS::Lambda::Version',
      DeletionPolicy: 'Retain',
      Properties: {
        FunctionName: { Ref: 'AlphaLambdaFunction' },
        CodeSha256: 'code-sha',
      },
    },
    AlphaProvConcLambdaAlias: {
      Type: 'AWS::Lambda::Alias',
      Properties: {
        FunctionName: { Ref: 'AlphaLambdaFunction' },
        FunctionVersion: {
          'Fn::GetAtt': [`AlphaLambdaVersion${versionDigest}`, 'Version'],
        },
        Name: 'provisioned',
      },
    },
  },
  Outputs: {
    AlphaLambdaFunctionQualifiedArn: {
      Value: { Ref: `AlphaLambdaVersion${versionDigest}` },
    },
  },
})

const normalizedTemplate = (template, opts) =>
  JSON.stringify(normalizeFiles.normalizeCloudFormationTemplate(template, opts))

describe('normalizeCloudFormationTemplate with ignored environment variables', () => {
  it('compares templates that differ only in an ignored value as equal', () => {
    const before = functionTemplate({ release: 'aaa111', versionDigest: 'Abc' })
    const after = functionTemplate({ release: 'bbb222', versionDigest: 'Def' })

    expect(normalizedTemplate(after, options('SENTRY_RELEASE'))).toBe(
      normalizedTemplate(before, options('SENTRY_RELEASE')),
    )
  })

  it('keeps comparing those templates as different without the option', () => {
    const before = functionTemplate({ release: 'aaa111', versionDigest: 'Abc' })
    const after = functionTemplate({ release: 'bbb222', versionDigest: 'Def' })

    expect(normalizedTemplate(after)).not.toBe(normalizedTemplate(before))
    expect(normalizedTemplate(after, options())).not.toBe(
      normalizedTemplate(before, options()),
    )
  })

  it('still compares a difference in a variable that is not listed', () => {
    const before = functionTemplate({ release: 'aaa111', versionDigest: 'Abc' })
    const after = functionTemplate({
      release: 'bbb222',
      versionDigest: 'Def',
      other: 'changed',
    })

    expect(normalizedTemplate(after, options('SENTRY_RELEASE'))).not.toBe(
      normalizedTemplate(before, options('SENTRY_RELEASE')),
    )
  })

  it('keeps the variable name, so adding or removing it still counts', () => {
    const before = functionTemplate({ release: 'aaa111', versionDigest: 'Abc' })
    const after = functionTemplate({ release: 'aaa111', versionDigest: 'Abc' })
    delete after.Resources.AlphaLambdaFunction.Properties.Environment.Variables
      .SENTRY_RELEASE

    expect(normalizedTemplate(after, options('SENTRY_RELEASE'))).not.toBe(
      normalizedTemplate(before, options('SENTRY_RELEASE')),
    )
  })

  it('gives each version a stable name and follows every reference to it', () => {
    const result = normalizeFiles.normalizeCloudFormationTemplate(
      functionTemplate({ release: 'aaa111', versionDigest: 'Abc' }),
      options('SENTRY_RELEASE'),
    )

    expect(Object.keys(result.Resources)).toContain('AlphaLambdaVersion')
    expect(Object.keys(result.Resources)).not.toContain('AlphaLambdaVersionAbc')
    expect(
      result.Resources.AlphaProvConcLambdaAlias.Properties.FunctionVersion,
    ).toEqual({ 'Fn::GetAtt': ['AlphaLambdaVersion', 'Version'] })
    expect(result.Outputs.AlphaLambdaFunctionQualifiedArn.Value).toEqual({
      Ref: 'AlphaLambdaVersion',
    })
  })

  it('does not change the template it is given', () => {
    const template = functionTemplate({
      release: 'aaa111',
      versionDigest: 'Abc',
    })
    const copy = JSON.parse(JSON.stringify(template))

    normalizeFiles.normalizeCloudFormationTemplate(
      template,
      options('SENTRY_RELEASE'),
    )

    expect(template).toEqual(copy)
  })

  it.each([
    [
      'web app revision',
      (value) => ({
        Type: 'AWS::Lambda::WebFunctionRevision',
        Properties: {
          ServiceConfig: { EnvironmentVariables: { SENTRY_RELEASE: value } },
        },
      }),
    ],
    [
      'AgentCore runtime',
      (value) => ({
        Type: 'AWS::BedrockAgentCore::Runtime',
        Properties: { EnvironmentVariables: { SENTRY_RELEASE: value } },
      }),
    ],
    [
      'sandbox image',
      (value) => ({
        Type: 'AWS::Lambda::MicrovmImage',
        Properties: {
          EnvironmentVariables: [
            { Key: 'SENTRY_RELEASE', Value: value },
            { Key: 'OTHER', Value: 'same' },
          ],
        },
      }),
    ],
  ])('ignores the listed value on a %s', (_name, resource) => {
    const template = (value) => ({ Resources: { Thing: resource(value) } })

    expect(
      normalizedTemplate(template('bbb222'), options('SENTRY_RELEASE')),
    ).toBe(normalizedTemplate(template('aaa111'), options('SENTRY_RELEASE')))
    expect(normalizedTemplate(template('bbb222'))).not.toBe(
      normalizedTemplate(template('aaa111')),
    )
  })

  it('ignores a value written as a CloudFormation intrinsic', () => {
    const before = functionTemplate({ release: 'aaa111', versionDigest: 'Abc' })
    const after = functionTemplate({
      release: { Ref: 'ReleaseParameter' },
      versionDigest: 'Def',
    })

    expect(normalizedTemplate(after, options('SENTRY_RELEASE'))).toBe(
      normalizedTemplate(before, options('SENTRY_RELEASE')),
    )
  })
})

const state = ({ release, versionLogicalId, webRelease = release }) => ({
  service: {
    service: 'svc',
    provider: {
      environment: { SENTRY_RELEASE: release, OTHER: 'same' },
      changeDetection: { ignoreEnvironment: ['SENTRY_RELEASE'] },
    },
    functions: {
      alpha: {
        handler: 'a.handler',
        environment: { SENTRY_RELEASE: release },
        versionLogicalId,
      },
    },
    webApps: { api: { environment: { SENTRY_RELEASE: webRelease } } },
  },
  package: { artifactDirectoryName: 'serverless/svc/dev/1' },
})

const normalizedState = (value, opts) =>
  JSON.stringify(normalizeFiles.normalizeState(value, opts))

describe('normalizeState with ignored environment variables', () => {
  it('compares states that differ only in an ignored value as equal', () => {
    const before = state({ release: 'aaa111', versionLogicalId: 'AlphaV1' })
    const after = state({ release: 'bbb222', versionLogicalId: 'AlphaV2' })

    expect(normalizedState(after, options('SENTRY_RELEASE'))).toBe(
      normalizedState(before, options('SENTRY_RELEASE')),
    )
    expect(normalizedState(after)).not.toBe(normalizedState(before))
  })

  it("ignores the value in any environment map, such as a web app's own", () => {
    const before = state({ release: 'aaa111', versionLogicalId: 'AlphaV1' })
    const after = state({
      release: 'aaa111',
      versionLogicalId: 'AlphaV1',
      webRelease: 'bbb222',
    })

    expect(normalizedState(after, options('SENTRY_RELEASE'))).toBe(
      normalizedState(before, options('SENTRY_RELEASE')),
    )
  })

  it('ignores the value in resources the state keeps under service.resources, as the template does', () => {
    // The AppSync plugin adds its GraphQL API to service.resources, and a
    // hand-written function lives there too; both are masked in the template
    const withResources = (appSyncRelease, functionRelease, other = 'same') => {
      const value = state({ release: 'aaa111', versionLogicalId: 'AlphaV1' })
      value.service.resources = {
        Resources: {
          GraphQlApi: {
            Type: 'AWS::AppSync::GraphQLApi',
            Properties: {
              EnvironmentVariables: {
                SENTRY_RELEASE: appSyncRelease,
                OTHER: other,
              },
            },
          },
          HandWrittenFunction: {
            Type: 'AWS::Lambda::Function',
            Properties: {
              Environment: { Variables: { SENTRY_RELEASE: functionRelease } },
            },
          },
        },
      }
      return value
    }

    expect(
      normalizedState(
        withResources('bbb222', 'ccc333'),
        options('SENTRY_RELEASE'),
      ),
    ).toBe(
      normalizedState(
        withResources('aaa111', 'aaa111'),
        options('SENTRY_RELEASE'),
      ),
    )
    expect(
      normalizedState(
        withResources('aaa111', 'aaa111', 'changed'),
        options('SENTRY_RELEASE'),
      ),
    ).not.toBe(
      normalizedState(
        withResources('aaa111', 'aaa111'),
        options('SENTRY_RELEASE'),
      ),
    )
    expect(normalizedState(withResources('bbb222', 'ccc333'))).not.toBe(
      normalizedState(withResources('aaa111', 'aaa111')),
    )
  })

  it('does not change the state it is given', () => {
    const value = state({ release: 'aaa111', versionLogicalId: 'AlphaV1' })
    const copy = JSON.parse(JSON.stringify(value))

    normalizeFiles.normalizeState(value, options('SENTRY_RELEASE'))

    expect(value).toEqual(copy)
  })

  it('leaves a string named environment alone', () => {
    const value = state({ release: 'aaa111', versionLogicalId: 'AlphaV1' })
    value.service.custom = { sentry: { environment: 'production' } }

    const result = normalizeFiles.normalizeState(
      value,
      options('SENTRY_RELEASE'),
    )

    expect(result.service.custom.sentry.environment).toBe('production')
  })
})

describe('changeDetectionOptions', () => {
  it('reads provider.changeDetection.ignoreEnvironment', () => {
    expect(
      normalizeFiles.changeDetectionOptions({
        provider: {
          changeDetection: { ignoreEnvironment: ['SENTRY_RELEASE'] },
        },
      }),
    ).toEqual({ ignoredEnvironmentVariables: ['SENTRY_RELEASE'] })
  })

  it.each([
    ['no provider', {}],
    ['no changeDetection', { provider: {} }],
    ['no ignoreEnvironment', { provider: { changeDetection: {} } }],
    // `configValidationMode: warn` lets a wrong shape through
    [
      'a non-list',
      { provider: { changeDetection: { ignoreEnvironment: 'X' } } },
    ],
  ])('returns an empty list for %s', (_name, service) => {
    expect(normalizeFiles.changeDetectionOptions(service)).toEqual({
      ignoredEnvironmentVariables: [],
    })
  })
})

describe('changedIgnoredEnvironmentVariables', () => {
  it('names the listed variables whose values differ, never their values', () => {
    const previous = state({ release: 'aaa111', versionLogicalId: 'AlphaV1' })
    const current = state({ release: 'bbb222', versionLogicalId: 'AlphaV2' })

    expect(
      normalizeFiles.changedIgnoredEnvironmentVariables(
        previous,
        current,
        options('SENTRY_RELEASE', 'DD_VERSION'),
      ),
    ).toEqual(['SENTRY_RELEASE'])
  })

  it('names a listed variable that changed only in a resource of the state', () => {
    const withResources = (release) => {
      const value = state({ release: 'aaa111', versionLogicalId: 'AlphaV1' })
      value.service.resources = {
        Resources: {
          GraphQlApi: {
            Type: 'AWS::AppSync::GraphQLApi',
            Properties: { EnvironmentVariables: { SENTRY_RELEASE: release } },
          },
          Image: {
            Type: 'AWS::Lambda::MicrovmImage',
            Properties: {
              EnvironmentVariables: [{ Key: 'DD_VERSION', Value: release }],
            },
          },
        },
      }
      return value
    }

    expect(
      normalizeFiles.changedIgnoredEnvironmentVariables(
        withResources('aaa111'),
        withResources('bbb222'),
        options('SENTRY_RELEASE', 'DD_VERSION'),
      ),
    ).toEqual(['DD_VERSION', 'SENTRY_RELEASE'])
    expect(
      normalizeFiles.changedIgnoredEnvironmentVariables(
        withResources('aaa111'),
        withResources('aaa111'),
        options('SENTRY_RELEASE', 'DD_VERSION'),
      ),
    ).toEqual([])
  })

  it('returns nothing when the listed values are unchanged', () => {
    const previous = state({ release: 'aaa111', versionLogicalId: 'AlphaV1' })
    const current = state({ release: 'aaa111', versionLogicalId: 'AlphaV1' })

    expect(
      normalizeFiles.changedIgnoredEnvironmentVariables(
        previous,
        current,
        options('SENTRY_RELEASE'),
      ),
    ).toEqual([])
  })

  it("finds a difference in a web app's own environment", () => {
    const previous = state({ release: 'aaa111', versionLogicalId: 'AlphaV1' })
    const current = state({
      release: 'aaa111',
      versionLogicalId: 'AlphaV1',
      webRelease: 'bbb222',
    })

    expect(
      normalizeFiles.changedIgnoredEnvironmentVariables(
        previous,
        current,
        options('SENTRY_RELEASE'),
      ),
    ).toEqual(['SENTRY_RELEASE'])
  })

  it('returns nothing without a previous state', () => {
    const current = state({ release: 'aaa111', versionLogicalId: 'AlphaV1' })

    expect(
      normalizeFiles.changedIgnoredEnvironmentVariables(
        null,
        current,
        options('SENTRY_RELEASE'),
      ),
    ).toEqual([])
  })
})

describe('change detection never hides a change it does not ignore', () => {
  const fn = {
    Type: 'AWS::Lambda::Function',
    Properties: {
      Code: { S3Key: 'k' },
      Environment: { Variables: { SENTRY_RELEASE: 'a' } },
    },
  }
  const differs = (a, b) =>
    normalizedTemplate(a, options('SENTRY_RELEASE')) !==
    normalizedTemplate(b, options('SENTRY_RELEASE'))

  it('keeps the ids of versions declared by hand', () => {
    const twoVersions = (concurrency) => ({
      Resources: {
        AlphaLambdaFunction: fn,
        MyVersionA: {
          Type: 'AWS::Lambda::Version',
          Properties: {
            FunctionName: { Ref: 'AlphaLambdaFunction' },
            ProvisionedConcurrencyConfig: {
              ProvisionedConcurrentExecutions: concurrency,
            },
          },
        },
        MyVersionB: {
          Type: 'AWS::Lambda::Version',
          Properties: { FunctionName: { Ref: 'AlphaLambdaFunction' } },
        },
      },
    })
    expect(differs(twoVersions(1), twoVersions(50))).toBe(true)
    expect(
      Object.keys(
        normalizeFiles.normalizeCloudFormationTemplate(
          twoVersions(1),
          options('SENTRY_RELEASE'),
        ).Resources,
      ),
    ).toEqual(['AlphaLambdaFunction', 'MyVersionA', 'MyVersionB'])
  })

  it('leaves text that only contains a version id unchanged', () => {
    const template = (description) => ({
      Resources: {
        AlphaLambdaFunction: fn,
        Live: {
          Type: 'AWS::Lambda::Version',
          Properties: { FunctionName: { Ref: 'AlphaLambdaFunction' } },
        },
        LiveAlias: {
          Type: 'AWS::Lambda::Alias',
          Properties: { Name: 'Live', Description: description },
        },
      },
    })
    expect(differs(template('Live'), template('AlphaLambdaVersion'))).toBe(true)
    expect(
      normalizeFiles.normalizeCloudFormationTemplate(
        template('Deliver Live traffic'),
        options('SENTRY_RELEASE'),
      ).Resources.LiveAlias.Properties.Description,
    ).toBe('Deliver Live traffic')
  })

  it('renames references to a version but not a literal equal to its id', () => {
    const template = (digest, description) => ({
      Resources: {
        AlphaLambdaFunction: {
          ...fn,
          Properties: { ...fn.Properties, Description: description },
        },
        [`AlphaLambdaVersion${digest}`]: {
          Type: 'AWS::Lambda::Version',
          Properties: { FunctionName: { Ref: 'AlphaLambdaFunction' } },
        },
        Waiter: {
          Type: 'AWS::SSM::Parameter',
          DependsOn: [`AlphaLambdaVersion${digest}`],
          Properties: {
            Value: { 'Fn::GetAtt': [`AlphaLambdaVersion${digest}`, 'Version'] },
          },
        },
      },
    })
    // A literal that equals the generated id is compared as written
    expect(
      differs(
        template('Abc', 'AlphaLambdaVersionAbc'),
        template('Abc', 'AlphaLambdaVersion'),
      ),
    ).toBe(true)
    // References in DependsOn and Fn::GetAtt follow the rename
    expect(differs(template('Abc', 'same'), template('Def', 'same'))).toBe(
      false,
    )
  })

  it('keeps a version id whose stable name another resource already has', () => {
    const template = (value) => ({
      Resources: {
        AlphaLambdaFunction: fn,
        AlphaLambdaVersionAbc: {
          Type: 'AWS::Lambda::Version',
          Properties: { FunctionName: { Ref: 'AlphaLambdaFunction' } },
        },
        AlphaLambdaVersion: {
          Type: 'AWS::SSM::Parameter',
          Properties: { Value: value },
        },
      },
    })
    expect(differs(template('1'), template('2'))).toBe(true)
  })

  it('renames a version id inside Fn::Sub and the string form of Fn::GetAtt', () => {
    const template = (digest) => ({
      Resources: {
        AlphaLambdaFunction: fn,
        [`AlphaLambdaVersion${digest}`]: {
          Type: 'AWS::Lambda::Version',
          Properties: { FunctionName: { Ref: 'AlphaLambdaFunction' } },
        },
      },
      Outputs: {
        Sub: { Value: { 'Fn::Sub': `\${AlphaLambdaVersion${digest}}:live` } },
        SubList: {
          Value: {
            'Fn::Sub': [`\${AlphaLambdaVersion${digest}.Version}`, {}],
          },
        },
        Attribute: {
          Value: { 'Fn::GetAtt': `AlphaLambdaVersion${digest}.Version` },
        },
      },
    })
    expect(differs(template('Abc'), template('Def'))).toBe(false)
    expect(
      normalizeFiles.normalizeCloudFormationTemplate(
        template('Abc'),
        options('SENTRY_RELEASE'),
      ).Outputs,
    ).toEqual({
      Attribute: { Value: { 'Fn::GetAtt': 'AlphaLambdaVersion.Version' } },
      Sub: { Value: { 'Fn::Sub': '${AlphaLambdaVersion}:live' } },
      SubList: { Value: { 'Fn::Sub': ['${AlphaLambdaVersion.Version}', {}] } },
    })
  })

  it('masks the environment variables of an AppSync API', () => {
    const template = (release) => ({
      Resources: {
        GraphQlApi: {
          Type: 'AWS::AppSync::GraphQLApi',
          Properties: { EnvironmentVariables: { SENTRY_RELEASE: release } },
        },
      },
    })
    expect(differs(template('a'), template('b'))).toBe(false)
  })

  it('does not throw on sandbox environment written as an intrinsic or with an empty entry', () => {
    for (const variables of [{ 'Fn::If': ['c', [], []] }, [null]]) {
      expect(() =>
        normalizeFiles.normalizeCloudFormationTemplate(
          {
            Resources: {
              Image: {
                Type: 'AWS::Lambda::MicrovmImage',
                Properties: { EnvironmentVariables: variables },
              },
            },
          },
          options('SENTRY_RELEASE'),
        ),
      ).not.toThrow()
    }
  })

  it('compares an `environment` map under custom or resources', () => {
    const state = (custom) => ({
      service: { service: 'svc', provider: {}, functions: {}, custom },
      package: {},
    })
    const normalized = (custom) =>
      JSON.stringify(
        normalizeFiles.normalizeState(state(custom), options('SENTRY_RELEASE')),
      )
    expect(
      normalized({ environment: { SENTRY_RELEASE: 'a' } }) ===
        normalized({ environment: { SENTRY_RELEASE: 'b' } }),
    ).toBe(false)
    expect(
      normalized({ plugin: { environment: { SENTRY_RELEASE: 'a' } } }) ===
        normalized({ plugin: { environment: { SENTRY_RELEASE: 'b' } } }),
    ).toBe(false)
    const withResources = (release) => ({
      service: {
        service: 'svc',
        provider: {},
        functions: {},
        resources: { environment: { SENTRY_RELEASE: release } },
      },
      package: {},
    })
    expect(
      JSON.stringify(
        normalizeFiles.normalizeState(
          withResources('a'),
          options('SENTRY_RELEASE'),
        ),
      ) ===
        JSON.stringify(
          normalizeFiles.normalizeState(
            withResources('b'),
            options('SENTRY_RELEASE'),
          ),
        ),
    ).toBe(false)
    expect(
      normalizeFiles.changedIgnoredEnvironmentVariables(
        state({ environment: { SENTRY_RELEASE: 'a' } }),
        state({ environment: { SENTRY_RELEASE: 'b' } }),
        options('SENTRY_RELEASE'),
      ),
    ).toEqual([])
  })
})
