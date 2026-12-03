import { TraditionalRunner } from '../../../../src/lib/runners/framework.js'

// getAnalysisEventDetails only reads instance fields — call it on a minimal
// fake `this` to avoid constructing the full runner. Mirrors
// framework-web-apps-analytics.test.js, with the compiled template the
// trust shapes are read from.
const detailsFor = (config, compiledCloudFormationTemplate) =>
  TraditionalRunner.prototype.getAnalysisEventDetails.call({
    config,
    configFilePath: undefined,
    serviceUniqueId: undefined,
    integrations: {},
    analyticsMetrics: undefined,
    compiledCloudFormationTemplate,
    command: ['deploy'],
  })

const trustedByFunctions = {
  Version: '2012-10-17',
  Statement: [
    {
      Effect: 'Allow',
      Principal: { AWS: '*' },
      Action: 'sts:AssumeRole',
      Condition: {
        StringEquals: { 'aws:PrincipalAccount': { Ref: 'AWS::AccountId' } },
        ArnLike: {
          'lambda:SourceFunctionArn': [
            {
              'Fn::Sub':
                'arn:${AWS::Partition}:lambda:${AWS::Region}:${AWS::AccountId}:function:svc-dev-api',
            },
          ],
        },
      },
    },
  ],
}

test('attaches cloudExtensions block when a function is attached', () => {
  const details = detailsFor(
    {
      service: 'svc',
      provider: {
        name: 'aws',
        cloudExtensions: {
          'aws:parameterstore': {
            version: '1.x',
            iam: { role: { statements: [] } },
          },
        },
      },
      functions: { api: { handler: 'api.handler' } },
    },
    {
      Resources: {
        CloudExtensionsAwsParameterstoreRole: {
          Type: 'AWS::IAM::Role',
          Properties: { AssumeRolePolicyDocument: trustedByFunctions },
        },
      },
    },
  )
  expect(details.cloudExtensions).toEqual({
    functionsAttached: 1,
    declaredAt: { provider: 1 },
    profiles: { created: 1 },
    entries: {
      extensions: { 'aws:parameterstore': 1 },
      version: { range: 1 },
      approve: { auto: 1 },
      iam: { role: 1 },
    },
    trust: { functions: 1 },
  })
})

test('omits cloudExtensions key entirely when no function is attached', () => {
  const details = detailsFor({ service: 'svc', provider: { name: 'aws' } })
  expect('cloudExtensions' in details).toBe(false)
})

test('a throw while reading cloudExtensions config is swallowed (defense in depth)', () => {
  const provider = { name: 'aws' }
  Object.defineProperty(provider, 'cloudExtensions', {
    enumerable: true,
    get() {
      throw new Error('boom')
    },
  })
  const details = detailsFor({ service: 'svc', provider })
  expect('cloudExtensions' in details).toBe(false)
  expect(details.providerRuntime).toBeUndefined() // rest of details intact
})
