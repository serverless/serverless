import { describe, expect, it } from '@jest/globals'
import { getCloudExtensionsFailureContext } from '../../../../../../lib/plugins/aws/cloud-extensions/hints.js'
import naming from '../../../../../../lib/plugins/aws/lib/naming.js'

const REQUEST_ID = '00000000-0000-0000-0000-000000000000'

// Reasons as CloudFormation reports them, with request IDs and account IDs
// replaced
const missingApprovalReason = `Resource handler returned message: "Invalid request Response body: {"errors":[{"semanticError":{"item":"approve","problem":"REQUIRED_CAPABILITY_REQUIRES_APPROVAL","value":"parameterStoreRead"}}],"reason":"FIELD_VALIDATION_FAILED"} (Service: CloudExtensions; Operation: CreateProfileEntry; Status Code: 400; Error Code: ValidationException; Request ID: ${REQUEST_ID})" (RequestToken: ${REQUEST_ID}, HandlerErrorCode: InvalidRequest)`
const unknownCapabilityReason = `Resource handler returned message: "Invalid request Response body: {"errors":[{"semanticError":{"item":"approve","problem":"UNKNOWN_CAPABILITY","value":"notACapability"}}],"reason":"FIELD_VALIDATION_FAILED"} (Service: CloudExtensions; Operation: CreateProfileEntry; Status Code: 400; Error Code: ValidationException; Request ID: ${REQUEST_ID})" (RequestToken: ${REQUEST_ID}, HandlerErrorCode: InvalidRequest)`
const integerSettingReason = `Resource handler returned message: "Invalid request Response body: {"errors":[{"fieldConstraint":{"constraint":"type(integer)","field":"settings.ttlSeconds","value":"30"}}],"reason":"FIELD_VALIDATION_FAILED"} (Service: CloudExtensions; Operation: CreateProfileEntry; Status Code: 400; Error Code: ValidationException; Request ID: ${REQUEST_ID})" (RequestToken: ${REQUEST_ID}, HandlerErrorCode: InvalidRequest)`
const booleanSettingAndSsrfTokenReason = `"Invalid request Response body: {"errors":[{"fieldConstraint":{"constraint":"type(boolean)","field":"settings.security.ssrfHeadersEnabled","value":"false"}},{"fieldConstraint":{"constraint":"required","field":"settings.security.ssrfToken"}}],"reason":"FIELD_VALIDATION_FAILED"} (Service: CloudExtensions; Operation: CreateProfileEntry; Status Code: 400; Error Code: ValidationException; Request ID: ${REQUEST_ID})"`
const ssrfTokenReason = `"Invalid request Response body: {"errors":[{"fieldConstraint":{"constraint":"required","field":"settings.security.ssrfToken"}}],"reason":"FIELD_VALIDATION_FAILED"} (Service: CloudExtensions; Operation: CreateProfileEntry; Status Code: 400; Error Code: ValidationException; Request ID: ${REQUEST_ID})"`
const securityGroupReason = `Resource handler returned message: "Invalid request Response body: {"errors":[{"fieldConstraint":{"constraint":"required","field":"settings.security"}}],"reason":"FIELD_VALIDATION_FAILED"} (Service: CloudExtensions; Operation: UpdateProfileEntry; Status Code: 400; Error Code: ValidationException; Request ID: ${REQUEST_ID})" (RequestToken: ${REQUEST_ID}, HandlerErrorCode: InvalidRequest)`
const noMatchingVersionReason = (selector) =>
  `Resource handler returned message: "Resource cannot be found Response body: {"identifier":"${selector}","resourceType":"ExtensionVersion"} (Service: CloudExtensions; Operation: UpdateProfileEntry; Status Code: 404; Error Code: ResourceNotFoundException; Request ID: ${REQUEST_ID})" (RequestToken: ${REQUEST_ID}, HandlerErrorCode: NotFound)`
const nameExistsReason = (name) =>
  `Resource handler returned message: "Conflicting request Response body: {"conflict":{"duplicateValue":{"conflictsWith":"exampleid00","field":"name","value":"${name}"}}} (Service: CloudExtensions; Operation: CreateProfile; Status Code: 409; Error Code: ConflictException; …)" (…, HandlerErrorCode: AlreadyExists)`
const profileLimitReason =
  'Resource handler returned message: "Service limit reached Response body: {"resourceId":"123456789012","resourceType":"Account"} (Service: CloudExtensions; Operation: CreateProfile; Status Code: 402; Error Code: ServiceQuotaExceededException; …)" (…, HandlerErrorCode: ServiceLimitExceeded)'
const extensionInitReason =
  'failed to stabilize since it is in Failed state due to FunctionError.ExtensionInitError(The function failed to initialize due to an extension error. Check the function logs for detailed error information.) (HandlerErrorCode: NotStabilized)'

const PARAMETER_STORE_ENTRY = 'CloudExtensionsAwsParameterstoreEntry'
const SECRETS_MANAGER_ENTRY = 'CloudExtensionsBillingAwsSecretsmanagerEntry'
const BILLING_PARAMETER_STORE_ENTRY =
  'CloudExtensionsBillingAwsParameterstoreEntry'

// The provider's Parameter Store with an approve list of its own
const withApprove = { 'aws:parameterstore': { approve: ['other'] } }

const entryResource = (extensionId) => ({
  Type: 'AWS::CloudExtensions::ProfileEntry',
  Properties: {
    ProfileId: { 'Fn::GetAtt': ['CloudExtensionsProfile', 'Id'] },
    ExtensionId: extensionId,
  },
})

const profileResource = (name) => ({
  Type: 'AWS::CloudExtensions::Profile',
  Properties: { Name: name },
})

// A service with Parameter Store on the provider's profile and Secrets
// Manager on a second profile owned by `billing`, as the compiled template
// writes them
const serverlessFor = ({
  service = 'myapp',
  stage = 'dev',
  cloudExtensions = { 'aws:parameterstore': {} },
  functions = {
    api: { handler: 'api.handler' },
    billing: {
      handler: 'billing.handler',
      cloudExtensions: { 'aws:secretsmanager': {} },
    },
  },
  resources = {
    CloudExtensionsProfile: profileResource(`${service}-${stage}`),
    [PARAMETER_STORE_ENTRY]: entryResource('aws:parameterstore'),
    CloudExtensionsBillingProfile: profileResource(
      `${service}-${stage}-billing`,
    ),
    [SECRETS_MANAGER_ENTRY]: entryResource('aws:secretsmanager'),
  },
} = {}) => {
  const provider = { getStage: () => stage, naming }
  return {
    service: {
      getServiceName: () => service,
      provider: {
        name: 'aws',
        cloudExtensions,
        compiledCloudFormationTemplate: { Resources: resources },
      },
      functions,
      getAllFunctions: () => Object.keys(functions),
      getFunction: (name) => functions[name],
    },
    getProvider: () => provider,
  }
}

const failure = (logicalId, resourceType, reason) => ({
  LogicalResourceId: logicalId,
  ResourceType: resourceType,
  ResourceStatus: 'CREATE_FAILED',
  ResourceStatusReason: reason,
})

const entryFailure = (logicalId, reason) =>
  failure(logicalId, 'AWS::CloudExtensions::ProfileEntry', reason)
const profileFailure = (logicalId, reason) =>
  failure(logicalId, 'AWS::CloudExtensions::Profile', reason)
const functionFailure = (logicalId, reason = extensionInitReason) =>
  failure(logicalId, 'AWS::Lambda::Function', reason)

describe('test/unit/lib/plugins/aws/cloud-extensions/hints.test.js', () => {
  describe('profile entries', () => {
    it('names a required capability the approvals miss', () => {
      expect(
        getCloudExtensionsFailureContext(
          serverlessFor({ cloudExtensions: withApprove }),
          entryFailure(PARAMETER_STORE_ENTRY, missingApprovalReason),
        ),
      ).toBe(
        "Add parameterStoreRead to provider.cloudExtensions['aws:parameterstore'].approve, or remove approve to have the Framework approve required capabilities.",
      )
    })

    it('names an approval that is not a capability of the extension', () => {
      expect(
        getCloudExtensionsFailureContext(
          serverlessFor({ cloudExtensions: withApprove }),
          entryFailure(PARAMETER_STORE_ENTRY, unknownCapabilityReason),
        ),
      ).toBe(
        "notACapability is not a capability of aws:parameterstore. Remove it from provider.cloudExtensions['aws:parameterstore'].approve, or remove approve to have the Framework approve required capabilities.",
      )
    })

    it('asks for an approve list, without suggesting to remove it, when approve is not set', () => {
      const serverless = serverlessFor()
      expect(
        getCloudExtensionsFailureContext(
          serverless,
          entryFailure(PARAMETER_STORE_ENTRY, missingApprovalReason),
        ),
      ).toBe(
        "Set provider.cloudExtensions['aws:parameterstore'].approve to the capabilities aws:parameterstore requires, including parameterStoreRead.",
      )
      expect(
        getCloudExtensionsFailureContext(
          serverless,
          entryFailure(PARAMETER_STORE_ENTRY, unknownCapabilityReason),
        ),
      ).toBe(
        "notACapability is not a capability of aws:parameterstore. Set provider.cloudExtensions['aws:parameterstore'].approve to the capabilities aws:parameterstore requires.",
      )
    })

    it('names the function that sets approve, and the provider for a version it inherits', () => {
      const serverless = serverlessFor({
        cloudExtensions: { 'aws:parameterstore': { version: '1.2' } },
        functions: {
          api: { handler: 'api.handler' },
          billing: {
            handler: 'billing.handler',
            cloudExtensions: { 'aws:parameterstore': { approve: ['other'] } },
          },
        },
        resources: {
          CloudExtensionsProfile: profileResource('myapp-dev'),
          [PARAMETER_STORE_ENTRY]: entryResource('aws:parameterstore'),
          CloudExtensionsBillingProfile: profileResource('myapp-dev-billing'),
          [BILLING_PARAMETER_STORE_ENTRY]: {
            ...entryResource('aws:parameterstore'),
            Properties: {
              ...entryResource('aws:parameterstore').Properties,
              VersionPolicy: {
                UpdateStrategy: 'AUTOMATIC',
                VersionSelector: '1.2',
              },
            },
          },
        },
      })
      expect(
        getCloudExtensionsFailureContext(
          serverless,
          entryFailure(BILLING_PARAMETER_STORE_ENTRY, missingApprovalReason),
        ),
      ).toBe(
        "Add parameterStoreRead to functions.billing.cloudExtensions['aws:parameterstore'].approve, or remove approve to have the Framework approve required capabilities.",
      )
      expect(
        getCloudExtensionsFailureContext(
          serverless,
          entryFailure(
            BILLING_PARAMETER_STORE_ENTRY,
            noMatchingVersionReason('1.2'),
          ),
        ),
      ).toBe(
        "No release of aws:parameterstore matches version 1.2. Set provider.cloudExtensions['aws:parameterstore'].version to a released version or a range that includes one.",
      )
    })

    it('does not suggest removing a function approve list that would bring back the provider list', () => {
      const serverless = serverlessFor({
        cloudExtensions: { 'aws:parameterstore': { approve: [] } },
        functions: {
          api: { handler: 'api.handler' },
          billing: {
            handler: 'billing.handler',
            cloudExtensions: { 'aws:parameterstore': { approve: ['other'] } },
          },
        },
        resources: {
          CloudExtensionsProfile: profileResource('myapp-dev'),
          [PARAMETER_STORE_ENTRY]: entryResource('aws:parameterstore'),
          CloudExtensionsBillingProfile: profileResource('myapp-dev-billing'),
          [BILLING_PARAMETER_STORE_ENTRY]: entryResource('aws:parameterstore'),
        },
      })
      expect(
        getCloudExtensionsFailureContext(
          serverless,
          entryFailure(BILLING_PARAMETER_STORE_ENTRY, unknownCapabilityReason),
        ),
      ).toBe(
        "notACapability is not a capability of aws:parameterstore. Remove it from functions.billing.cloudExtensions['aws:parameterstore'].approve.",
      )
      expect(
        getCloudExtensionsFailureContext(
          serverless,
          entryFailure(BILLING_PARAMETER_STORE_ENTRY, missingApprovalReason),
        ),
      ).toBe(
        "Add parameterStoreRead to functions.billing.cloudExtensions['aws:parameterstore'].approve.",
      )
      // The provider's own entry: removing its list leaves the approvals to
      // the Framework
      expect(
        getCloudExtensionsFailureContext(
          serverless,
          entryFailure(PARAMETER_STORE_ENTRY, missingApprovalReason),
        ),
      ).toBe(
        "Add parameterStoreRead to provider.cloudExtensions['aws:parameterstore'].approve, or remove approve to have the Framework approve required capabilities.",
      )
    })

    it('names a number setting CloudFormation sent as a string', () => {
      expect(
        getCloudExtensionsFailureContext(
          serverlessFor(),
          entryFailure(PARAMETER_STORE_ENTRY, integerSettingReason),
        ),
      ).toBe(
        "CloudFormation sent settings.ttlSeconds to Cloud Extensions as a string. Remove the setting to use the extension's default, or set it with the AWS CLI until AWS accepts it through CloudFormation.",
      )
    })

    it('asks for the SSRF token Secrets Manager requires', () => {
      expect(
        getCloudExtensionsFailureContext(
          serverlessFor(),
          entryFailure(SECRETS_MANAGER_ENTRY, ssrfTokenReason),
        ),
      ).toBe(
        "Set functions.billing.cloudExtensions['aws:secretsmanager'].settings.security.ssrfToken. The SDK path doesn't use it; it guards Secrets Manager's raw HTTP routes.",
      )
    })

    it('asks for the SSRF token when the whole security group is missing', () => {
      expect(
        getCloudExtensionsFailureContext(
          serverlessFor(),
          entryFailure(SECRETS_MANAGER_ENTRY, securityGroupReason),
        ),
      ).toBe(
        "Set functions.billing.cloudExtensions['aws:secretsmanager'].settings.security.ssrfToken. The SDK path doesn't use it; it guards Secrets Manager's raw HTTP routes.",
      )
    })

    it('leaves a missing security group of another extension alone', () => {
      expect(
        getCloudExtensionsFailureContext(
          serverlessFor(),
          entryFailure(PARAMETER_STORE_ENTRY, securityGroupReason),
        ),
      ).toBeUndefined()
    })

    it('names the version no release matches, from the entry', () => {
      const serverless = serverlessFor()
      serverless.service.provider.compiledCloudFormationTemplate.Resources[
        PARAMETER_STORE_ENTRY
      ].Properties.VersionPolicy = {
        UpdateStrategy: 'AUTOMATIC',
        VersionSelector: '1.2',
      }
      expect(
        getCloudExtensionsFailureContext(
          serverless,
          entryFailure(PARAMETER_STORE_ENTRY, noMatchingVersionReason('1.2')),
        ),
      ).toBe(
        "No release of aws:parameterstore matches version 1.2. Set provider.cloudExtensions['aws:parameterstore'].version to a released version or a range that includes one.",
      )
    })

    it('adds no version hint when the entry sets the version with an intrinsic', () => {
      const serverless = serverlessFor()
      serverless.service.provider.compiledCloudFormationTemplate.Resources[
        PARAMETER_STORE_ENTRY
      ].Properties.VersionPolicy = {
        UpdateStrategy: 'AUTOMATIC',
        VersionSelector: { Ref: 'ExtensionVersion' },
      }
      expect(
        getCloudExtensionsFailureContext(
          serverless,
          entryFailure(PARAMETER_STORE_ENTRY, noMatchingVersionReason('3.x')),
        ),
      ).toBeUndefined()
    })

    it('adds no version hint when the entry sets no version', () => {
      expect(
        getCloudExtensionsFailureContext(
          serverlessFor(),
          entryFailure(
            SECRETS_MANAGER_ENTRY,
            noMatchingVersionReason('aws:secretsmanager'),
          ),
        ),
      ).toBeUndefined()
    })

    it('leaves another resource AWS cannot find alone', () => {
      expect(
        getCloudExtensionsFailureContext(
          serverlessFor(),
          entryFailure(
            PARAMETER_STORE_ENTRY,
            noMatchingVersionReason('1.2').replace(
              'ExtensionVersion',
              'Profile',
            ),
          ),
        ),
      ).toBeUndefined()
    })

    it('gives one line per error, in the order AWS lists them', () => {
      expect(
        getCloudExtensionsFailureContext(
          serverlessFor(),
          entryFailure(SECRETS_MANAGER_ENTRY, booleanSettingAndSsrfTokenReason),
        ),
      ).toBe(
        "CloudFormation sent settings.security.ssrfHeadersEnabled to Cloud Extensions as a string. Remove the setting to use the extension's default, or set it with the AWS CLI until AWS accepts it through CloudFormation.\n" +
          "Set functions.billing.cloudExtensions['aws:secretsmanager'].settings.security.ssrfToken. The SDK path doesn't use it; it guards Secrets Manager's raw HTTP routes.",
      )
    })

    it('gives a repeated error once', () => {
      const repeated = missingApprovalReason.replace(
        /"errors":\[(\{.*?\}\})\]/,
        '"errors":[$1,$1]',
      )
      expect(repeated).not.toBe(missingApprovalReason)
      expect(
        getCloudExtensionsFailureContext(
          serverlessFor({ cloudExtensions: withApprove }),
          entryFailure(PARAMETER_STORE_ENTRY, repeated),
        ),
      ).toBe(
        "Add parameterStoreRead to provider.cloudExtensions['aws:parameterstore'].approve, or remove approve to have the Framework approve required capabilities.",
      )
    })

    it('leaves other entry failures alone', () => {
      expect(
        getCloudExtensionsFailureContext(
          serverlessFor(),
          entryFailure(PARAMETER_STORE_ENTRY, 'Internal Failure'),
        ),
      ).toBeUndefined()
    })

    it('leaves an entry the service writes in resources alone', () => {
      const serverless = serverlessFor()
      serverless.service.provider.compiledCloudFormationTemplate.Resources.HandWrittenEntry =
        entryResource('aws:parameterstore')
      expect(
        getCloudExtensionsFailureContext(
          serverless,
          entryFailure('HandWrittenEntry', missingApprovalReason),
        ),
      ).toBeUndefined()
    })
  })

  describe('profiles', () => {
    it('names a profile that already exists', () => {
      expect(
        getCloudExtensionsFailureContext(
          serverlessFor(),
          profileFailure(
            'CloudExtensionsProfile',
            nameExistsReason('myapp-dev'),
          ),
        ),
      ).toBe(
        'A Cloud Extensions profile named myapp-dev already exists in this account and Region, made by hand or by another service. Deploy under another service or stage name, attach it with cloudExtensions.profile: myapp-dev if it is meant to be shared, or delete it once nothing uses it.',
      )
    })

    it('names the profile when another service normalizes to the same name', () => {
      // my_app and my-app both name their provider profile my-app-dev
      const serverless = serverlessFor({
        service: 'my_app',
        resources: {
          CloudExtensionsProfile: profileResource('my-app-dev'),
          [PARAMETER_STORE_ENTRY]: entryResource('aws:parameterstore'),
        },
      })
      expect(
        getCloudExtensionsFailureContext(
          serverless,
          profileFailure(
            'CloudExtensionsProfile',
            nameExistsReason('my-app-dev'),
          ),
        ),
      ).toBe(
        'A Cloud Extensions profile named my-app-dev already exists in this account and Region, made by hand or by another service. Deploy under another service or stage name, attach it with cloudExtensions.profile: my-app-dev if it is meant to be shared, or delete it once nothing uses it.',
      )
    })

    it('counts the profiles this service adds when the limit is reached', () => {
      expect(
        getCloudExtensionsFailureContext(
          serverlessFor(),
          profileFailure('CloudExtensionsBillingProfile', profileLimitReason),
        ),
      ).toBe(
        'AWS allows 25 Cloud Extensions profiles per account and Region, and this service adds 2. Functions with the same cloudExtensions share a profile: give more functions the same set, attach an existing profile with cloudExtensions.profile, or deploy to another account or Region.',
      )
    })

    it('leaves other profile failures alone', () => {
      expect(
        getCloudExtensionsFailureContext(
          serverlessFor(),
          profileFailure('CloudExtensionsProfile', 'Internal Failure'),
        ),
      ).toBeUndefined()
    })
  })

  describe('functions on Lambda Managed Instances', () => {
    const managedInstanceFunctions = (overrides = {}) => ({
      reader: { handler: 'reader.handler', capacityProvider: 'default' },
      ...overrides,
    })

    it('suggests turning extensions off for the function', () => {
      expect(
        getCloudExtensionsFailureContext(
          serverlessFor({ functions: managedInstanceFunctions() }),
          functionFailure('ReaderLambdaFunction'),
        ),
      ).toBe(
        "The Cloud Extensions runtime doesn't start on Lambda Managed Instances yet. Set functions.reader.cloudExtensions: false, or run the function without a capacity provider.",
      )
    })

    it('leaves a function without extensions alone', () => {
      expect(
        getCloudExtensionsFailureContext(
          serverlessFor({
            functions: managedInstanceFunctions({
              reader: {
                handler: 'reader.handler',
                capacityProvider: 'default',
                cloudExtensions: false,
              },
            }),
          }),
          functionFailure('ReaderLambdaFunction'),
        ),
      ).toBeUndefined()
    })

    it('leaves a function without a capacity provider alone', () => {
      expect(
        getCloudExtensionsFailureContext(
          serverlessFor({
            functions: { reader: { handler: 'reader.handler' } },
          }),
          functionFailure('ReaderLambdaFunction'),
        ),
      ).toBeUndefined()
    })

    it('leaves other function failures alone', () => {
      expect(
        getCloudExtensionsFailureContext(
          serverlessFor({ functions: managedInstanceFunctions() }),
          functionFailure('ReaderLambdaFunction', 'Internal Failure'),
        ),
      ).toBeUndefined()
    })
  })

  it('leaves failures of other resource types alone', () => {
    expect(
      getCloudExtensionsFailureContext(
        serverlessFor(),
        failure(
          'ServerlessDeploymentBucket',
          'AWS::S3::Bucket',
          'Internal Failure',
        ),
      ),
    ).toBeUndefined()
  })

  it('adds nothing when the configuration does not resolve', () => {
    const serverless = serverlessFor({
      cloudExtensions: {
        profile: 'shared',
        'aws:parameterstore': {},
      },
    })
    expect(
      getCloudExtensionsFailureContext(
        serverless,
        entryFailure(PARAMETER_STORE_ENTRY, missingApprovalReason),
      ),
    ).toBeUndefined()
  })

  it('adds nothing without a compiled template', () => {
    const serverless = serverlessFor()
    delete serverless.service.provider.compiledCloudFormationTemplate
    expect(
      getCloudExtensionsFailureContext(
        serverless,
        entryFailure(PARAMETER_STORE_ENTRY, missingApprovalReason),
      ),
    ).toBeUndefined()
  })
})
