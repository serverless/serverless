import { describe, expect, test } from '@jest/globals'
import { buildCloudExtensionsAnalytics } from '../../../../../../lib/plugins/aws/cloud-extensions/analytics.js'
import { buildTrustPolicy } from '../../../../../../lib/plugins/aws/cloud-extensions/trust.js'

const ACCOUNT = '123456789012'
const PROVIDER_ROLE = 'CloudExtensionsAwsParameterstoreRole'
const BILLING_ROLE = 'CloudExtensionsBillingAwsParameterstoreRole'

// An ARN as trust.js writes it (an Fn::Sub with pseudo parameters) and as
// IAM counts it
const arn = (service, resource) => ({
  value: {
    'Fn::Sub': `arn:\${AWS::Partition}:${service}:${service === 'iam' ? '' : '${AWS::Region}'}:\${AWS::AccountId}:${resource}`,
  },
  measure: `arn:aws:${service}:${service === 'iam' ? '' : 'us-east-1'}:${ACCOUNT}:${resource}`,
})

// Inputs to buildTrustPolicy that land on each shape
const trustInputs = {
  functions: [
    {
      name: 'billing',
      arn: arn('lambda', 'function:myapp-dev-billing'),
      role: arn('iam', 'role/myapp-dev-billing-role'),
    },
  ],
  // Named by CloudFormation: its ARN can't be listed
  roles: [
    {
      name: 'billing',
      arn: null,
      role: arn('iam', 'role/billing-custom-role'),
    },
  ],
  // Too many roles to list exactly, all named <service>-<stage>-…
  rolePattern: Array.from({ length: 40 }, (_, i) => ({
    name: `function${i}`,
    arn: null,
    role: {
      ...arn('iam', `role/myapp-dev-function-number-${i}-lambdaRole`),
      pattern: arn('iam', 'role/myapp-dev-*'),
    },
  })),
}

// The trust policy buildTrustPolicy writes for the shape
const trustDocument = (expectedShape) => {
  const { shape, document } = buildTrustPolicy({
    partition: 'aws',
    region: 'us-east-1',
    accountId: ACCOUNT,
    functions: trustInputs[expectedShape],
    extensionId: 'aws:parameterstore',
    profileName: 'myapp-dev-billing',
  })
  expect(shape).toBe(expectedShape)
  return document
}

const roleResource = (document) => ({
  Type: 'AWS::IAM::Role',
  Properties: { Path: '/', AssumeRolePolicyDocument: document },
})

const parameterStoreRole = {
  statements: [
    {
      Effect: 'Allow',
      Action: 'ssm:GetParameter',
      Resource: `arn:aws:ssm:us-east-1:${ACCOUNT}:parameter/myapp/*`,
    },
  ],
}

// Twelve attached functions on three created profiles and one attached
// profile, one function opted out
const everyRuleExample = () => ({
  service: 'myapp',
  provider: {
    name: 'aws',
    stage: 'prod',
    cloudExtensions: {
      'aws:parameterstore': {
        version: '1.x',
        iam: { role: parameterStoreRole },
      },
    },
  },
  functions: {
    api: { handler: 'api.handler' },
    worker: { image: 'worker' },
    ...Object.fromEntries(
      ['one', 'two', 'three', 'four', 'five', 'six', 'seven'].map((name) => [
        name,
        { handler: `${name}.handler` },
      ]),
    ),
    billing: {
      handler: 'billing.handler',
      cloudExtensions: {
        'aws:parameterstore': { version: '1.2.3' },
        'aws:secretsmanager': {
          approve: ['secretsmanager:GetSecretValue'],
          settings: { secretPrefix: 'billing/' },
          iam: { role: `arn:aws:iam::${ACCOUNT}:role/billing-secrets` },
        },
      },
    },
    reports: {
      handler: 'reports.handler',
      cloudExtensions: { 'aws:parameterstore': { version: '2.x', iam: {} } },
    },
    shared: {
      handler: 'shared.handler',
      cloudExtensions: { profile: 'team-shared-profile' },
    },
    legacy: { handler: 'legacy.handler', cloudExtensions: false },
  },
})

const everyRuleTemplate = () => ({
  Resources: {
    [PROVIDER_ROLE]: roleResource(trustDocument('functions')),
    [BILLING_ROLE]: roleResource(trustDocument('roles')),
  },
})

const throwingGetter = (target, key) =>
  Object.defineProperty(target, key, {
    enumerable: true,
    get() {
      throw new Error('boom')
    },
  })

describe('buildCloudExtensionsAnalytics', () => {
  test('reports the config shape of the five-function example', () => {
    expect(
      buildCloudExtensionsAnalytics(everyRuleExample(), everyRuleTemplate()),
    ).toEqual({
      cloudExtensions: {
        functionsAttached: 12,
        functionsOptedOut: 1,
        imageFunctions: 1,
        declaredAt: { provider: 1, function: 3 },
        profiles: { created: 3, attached: 1 },
        entries: {
          extensions: { 'aws:parameterstore': 3, 'aws:secretsmanager': 1 },
          version: { range: 2, exact: 1, omitted: 1 },
          approve: { auto: 3, listed: 1 },
          iam: { role: 2, existingRole: 1, none: 1 },
          withSettings: 1,
        },
        trust: { functions: 1, roles: 1 },
      },
    })
  })

  test('never reports a function, profile, role, parameter or service name', () => {
    const json = JSON.stringify(
      buildCloudExtensionsAnalytics(everyRuleExample(), everyRuleTemplate()),
    )
    for (const name of [
      'myapp',
      'prod',
      'api',
      'worker',
      'billing',
      'reports',
      'shared',
      'legacy',
      'team-shared-profile',
      'secretPrefix',
      'secretsmanager:GetSecretValue',
      'billing-secrets',
      'ssm:GetParameter',
      ACCOUNT,
      PROVIDER_ROLE,
      BILLING_ROLE,
    ]) {
      expect(json).not.toContain(name)
    }
  })

  test('omits zero counts and empty groups', () => {
    expect(
      buildCloudExtensionsAnalytics({
        service: 'myapp',
        provider: { name: 'aws', cloudExtensions: { 'aws:appconfig': {} } },
        functions: { api: { handler: 'api.handler' } },
      }),
    ).toEqual({
      cloudExtensions: {
        functionsAttached: 1,
        declaredAt: { provider: 1 },
        profiles: { created: 1 },
        entries: {
          extensions: { 'aws:appconfig': 1 },
          version: { omitted: 1 },
          approve: { auto: 1 },
          iam: { none: 1 },
        },
      },
    })
  })

  test('counts extensions outside the known aws: IDs as other', () => {
    const result = buildCloudExtensionsAnalytics({
      service: 'myapp',
      provider: {
        name: 'aws',
        cloudExtensions: {
          'acme:vault': { version: '3.0.0' },
          'aws:futureservice': {},
          'aws:secretsmanager': {},
        },
      },
      functions: { api: { handler: 'api.handler' } },
    })
    expect(result.cloudExtensions.entries.extensions).toEqual({
      'aws:secretsmanager': 1,
      other: 2,
    })
    expect(JSON.stringify(result)).not.toContain('acme')
    expect(JSON.stringify(result)).not.toContain('futureservice')
  })

  test.each(['functions', 'roles', 'rolePattern'])(
    'reads trust shape %s from the compiled role',
    (shape) => {
      const config = everyRuleExample()
      delete config.functions.billing
      const template = {
        Resources: { [PROVIDER_ROLE]: roleResource(trustDocument(shape)) },
      }
      expect(
        buildCloudExtensionsAnalytics(config, template).cloudExtensions.trust,
      ).toEqual({ [shape]: 1 })
    },
  )

  test('counts trust only on roles the Framework creates with a written policy', () => {
    const config = everyRuleExample()
    const template = {
      Resources: {
        // Still the placeholder: trust was not written
        [PROVIDER_ROLE]: roleResource({
          Version: '2012-10-17',
          Statement: [],
        }),
        // A role of the user's, named like the Framework's for an entry with
        // an existing role
        CloudExtensionsBillingAwsSecretsmanagerRole: roleResource(
          trustDocument('functions'),
        ),
      },
    }
    expect(
      'trust' in
        buildCloudExtensionsAnalytics(config, template).cloudExtensions,
    ).toBe(false)
    expect(
      'trust' in buildCloudExtensionsAnalytics(config).cloudExtensions,
    ).toBe(false)
  })

  test('counts image and managed instance functions only when attached', () => {
    expect(
      buildCloudExtensionsAnalytics({
        service: 'myapp',
        provider: {
          name: 'aws',
          cloudExtensions: { 'aws:parameterstore': {} },
        },
        functions: {
          image: { image: 'app' },
          managed: { handler: 'a.handler', capacityProvider: 'fleet' },
          optedOutImage: { image: 'app', cloudExtensions: false },
          optedOutManaged: {
            handler: 'a.handler',
            capacityProvider: 'fleet',
            cloudExtensions: false,
          },
          edge: {
            handler: 'a.handler',
            events: [{ cloudFront: { eventType: 'viewer-request' } }],
          },
        },
      }).cloudExtensions,
    ).toMatchObject({
      functionsAttached: 2,
      functionsOptedOut: 2,
      imageFunctions: 1,
      managedInstanceFunctions: 1,
    })
  })

  test('counts each attached profile once', () => {
    expect(
      buildCloudExtensionsAnalytics({
        service: 'myapp',
        provider: { name: 'aws', cloudExtensions: { profile: 'team' } },
        functions: {
          a: { handler: 'a.handler' },
          b: { handler: 'b.handler' },
          c: {
            handler: 'c.handler',
            cloudExtensions: { profile: { Ref: 'ProfileName' } },
          },
        },
      }),
    ).toEqual({
      cloudExtensions: {
        functionsAttached: 3,
        declaredAt: { provider: 1, function: 1 },
        profiles: { attached: 2 },
      },
    })
  })

  test('returns {} when no function is attached', () => {
    expect(buildCloudExtensionsAnalytics(undefined)).toEqual({})
    expect(buildCloudExtensionsAnalytics(null)).toEqual({})
    expect(buildCloudExtensionsAnalytics({})).toEqual({})
    expect(
      buildCloudExtensionsAnalytics({
        service: 'myapp',
        provider: { name: 'aws' },
        functions: { api: { handler: 'api.handler' } },
      }),
    ).toEqual({})
    expect(
      buildCloudExtensionsAnalytics({
        service: 'myapp',
        provider: {
          name: 'aws',
          cloudExtensions: { 'aws:parameterstore': {} },
        },
        functions: { api: { handler: 'a.handler', cloudExtensions: false } },
      }),
    ).toEqual({})
  })

  test('returns {} for a config the resolver rejects', () => {
    expect(
      buildCloudExtensionsAnalytics({
        service: 'myapp',
        provider: {
          name: 'aws',
          cloudExtensions: { profile: 'team', 'aws:parameterstore': {} },
        },
        functions: { api: { handler: 'api.handler' } },
      }),
    ).toEqual({})
  })

  test('returns {} for config of any other shape and never throws', () => {
    for (const config of [
      'nope',
      42,
      [],
      { provider: 'nope', functions: 'nope' },
      { provider: { cloudExtensions: 'nope' }, functions: [] },
      { service: { name: 'myapp' }, provider: { cloudExtensions: [] } },
    ]) {
      expect(buildCloudExtensionsAnalytics(config, 'nope')).toEqual({})
    }
    const throwing = { service: 'myapp', provider: { name: 'aws' } }
    throwingGetter(throwing, 'functions')
    expect(buildCloudExtensionsAnalytics(throwing)).toEqual({})
  })

  test('reads a function without configuration and an unreadable template', () => {
    expect(
      buildCloudExtensionsAnalytics(
        {
          service: { name: 'myapp' },
          provider: { cloudExtensions: { 'aws:parameterstore': {} } },
          functions: { api: null },
        },
        'nope',
      ),
    ).toEqual({
      cloudExtensions: {
        functionsAttached: 1,
        declaredAt: { provider: 1 },
        profiles: { created: 1 },
        entries: {
          extensions: { 'aws:parameterstore': 1 },
          version: { omitted: 1 },
          approve: { auto: 1 },
          iam: { none: 1 },
        },
      },
    })
  })
})
