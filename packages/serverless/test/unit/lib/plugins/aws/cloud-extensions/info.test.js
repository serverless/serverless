import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals'
import AwsCloudExtensions from '../../../../../../lib/plugins/aws/cloud-extensions/index.js'
import AwsProvider from '../../../../../../lib/plugins/aws/provider.js'
import Serverless from '../../../../../../lib/serverless.js'

const profileArn = (id) =>
  `arn:aws:cloudextensions:us-east-1:123456789012:profiles/${id}`

const stackResource = (
  LogicalResourceId,
  ResourceType,
  PhysicalResourceId,
) => ({
  LogicalResourceId,
  ResourceType,
  PhysicalResourceId,
  ResourceStatus: 'CREATE_COMPLETE',
})

const profileResource = (logicalId, id) =>
  stackResource(logicalId, 'AWS::CloudExtensions::Profile', profileArn(id))

const entry = ({
  profileName,
  extensionId,
  resolvedVersion,
  latestVersion,
}) => ({
  id: `entry-${extensionId}`,
  name: extensionId.replace(':', '-'),
  arn: `${profileArn('p')}/entries/entry-${extensionId}`,
  profileId: 'p',
  profileName,
  extensionId,
  extensionDisplayName: extensionId,
  resolvedVersion,
  latestVersion,
  createdAt: new Date('2026-12-01T00:00:00Z'),
  updatedAt: new Date('2026-12-01T00:00:00Z'),
})

// What provider.request throws for a Cloud Extensions error response
const awsError = (code, message) =>
  Object.assign(new Error(message), {
    code: `AWS_CLOUD_EXTENSIONS_LIST_PROFILE_ENTRIES_${code
      .replace(/(?<!^)([A-Z])/g, '_$1')
      .toUpperCase()}`,
    providerError: { code, statusCode: 400 },
  })

describe('test/unit/lib/plugins/aws/cloud-extensions/info.test.js', () => {
  let serverless
  let provider
  let tempDir

  /**
   * Answers listStackResources with the given pages, and listProfileEntries
   * from `entries` by profile identifier: an array of pages, or an error to
   * throw.
   */
  const answerWith =
    ({ stackPages = [{ StackResourceSummaries: [] }], entries = {} }) =>
    async (service, method, params) => {
      if (service === 'CloudFormation' && method === 'listStackResources') {
        if (stackPages instanceof Error) throw stackPages
        const index = params.NextToken ? Number(params.NextToken) : 0
        return stackPages[index]
      }
      if (service === 'CloudExtensions' && method === 'listProfileEntries') {
        const pages = entries[params.profileIdentifier]
        if (pages instanceof Error) throw pages
        if (!pages) {
          throw awsError(
            'ResourceNotFoundException',
            'Resource cannot be found',
          )
        }
        const index = params.nextToken ? Number(params.nextToken) : 0
        return pages[index]
      }
      throw new Error(`Unexpected request ${service}.${method}`)
    }

  const runInfo = async ({ cloudExtensions, functions, answer }) => {
    serverless.service.provider.cloudExtensions = cloudExtensions
    serverless.service.functions = functions
    provider.request = jest.fn(answer)
    const plugin = new AwsCloudExtensions(serverless, {})
    await plugin.hooks['after:aws:info:gatherData']()
    await plugin.hooks['after:aws:info:displayLayers']()
    return serverless.serviceOutputs.get('cloud extensions')
  }

  const requests = (service) =>
    provider.request.mock.calls
      .filter(([called]) => called === service)
      .map(([, method, params]) => [method, params])

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sls-cloud-extensions-'))
    serverless = new Serverless({
      commands: ['info'],
      options: {},
      serviceDir: null,
    })
    serverless.credentialProviders = { aws: { resolve: jest.fn() } }
    serverless.serviceDir = tempDir
    // Set by serverless.run(), before any command
    serverless.serviceOutputs = new Map()
    serverless.service = {
      service: 'myapp',
      getServiceName: () => 'myapp',
      provider: {
        name: 'aws',
        compiledCloudFormationTemplate: { Resources: {}, Outputs: {} },
      },
      functions: {},
      getFunction: (name) => serverless.service.functions[name],
      getAllFunctions: () => Object.keys(serverless.service.functions),
    }
    provider = new AwsProvider(serverless, {
      stage: 'dev',
      region: 'us-east-1',
    })
    serverless.setProvider('aws', provider)
  })

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  it('shows the running and newest version of each entry of a created profile, by extension ID', async () => {
    const lines = await runInfo({
      cloudExtensions: {
        'aws:secretsmanager': {},
        'aws:parameterstore': { version: '1.x.x' },
      },
      functions: { api: {} },
      answer: answerWith({
        stackPages: [
          {
            StackResourceSummaries: [
              stackResource(
                'ApiLambdaFunction',
                'AWS::Lambda::Function',
                'myapp-dev-api',
              ),
              profileResource('CloudExtensionsProfile', 'hyyg9z3oixy'),
            ],
          },
        ],
        entries: {
          hyyg9z3oixy: [
            {
              items: [
                entry({
                  profileName: 'myapp-dev',
                  extensionId: 'aws:secretsmanager',
                  resolvedVersion: '1.2.0',
                  latestVersion: '1.2.0',
                }),
                entry({
                  profileName: 'myapp-dev',
                  extensionId: 'aws:parameterstore',
                  resolvedVersion: '1.4.1',
                  latestVersion: '2.0.0',
                }),
              ],
            },
          ],
        },
      }),
    })

    expect(lines).toEqual([
      'myapp-dev: aws:parameterstore 1.4.1 (latest 2.0.0)',
      'myapp-dev: aws:secretsmanager 1.2.0',
    ])
    expect(requests('CloudFormation')).toEqual([
      ['listStackResources', { StackName: 'myapp-dev' }],
    ])
    // The profile's id: the stack's physical ID is its ARN
    expect(requests('CloudExtensions')).toEqual([
      ['listProfileEntries', { profileIdentifier: 'hyyg9z3oixy' }],
    ])
  })

  it('shows the created profiles in plan order, then the attached ones by the value written, skipping intrinsic ones', async () => {
    const lines = await runInfo({
      cloudExtensions: { 'aws:parameterstore': {} },
      functions: {
        api: {},
        worker: { cloudExtensions: { 'aws:secretsmanager': {} } },
        reports: { cloudExtensions: { profile: 'shared-tools' } },
        audit: { cloudExtensions: { profile: { Ref: 'AuditProfile' } } },
        billing: { cloudExtensions: { profile: 'shared-tools' } },
      },
      answer: answerWith({
        stackPages: [
          {
            StackResourceSummaries: [
              profileResource('CloudExtensionsWorkerProfile', 'workerid001'),
              profileResource('CloudExtensionsProfile', 'providerid01'),
            ],
          },
        ],
        entries: {
          providerid01: [
            {
              items: [
                entry({
                  profileName: 'myapp-dev',
                  extensionId: 'aws:parameterstore',
                  resolvedVersion: '1.4.1',
                  latestVersion: '1.4.1',
                }),
              ],
            },
          ],
          workerid001: [
            {
              items: [
                entry({
                  profileName: 'myapp-dev-worker',
                  extensionId: 'aws:secretsmanager',
                  resolvedVersion: '1.2.0',
                }),
              ],
            },
          ],
          'shared-tools': [
            {
              items: [
                entry({
                  profileName: 'shared-tools',
                  extensionId: 'aws:appconfig',
                  resolvedVersion: '1.0.0',
                  latestVersion: '1.1.0',
                }),
              ],
            },
          ],
        },
      }),
    })

    expect(lines).toEqual([
      'myapp-dev: aws:parameterstore 1.4.1',
      'myapp-dev-worker: aws:secretsmanager 1.2.0',
      'shared-tools: aws:appconfig 1.0.0 (latest 1.1.0)',
    ])
    expect(requests('CloudExtensions')).toHaveLength(3)
    expect(requests('CloudExtensions')).toContainEqual([
      'listProfileEntries',
      { profileIdentifier: 'shared-tools' },
    ])
  })

  it.each([
    ['name', 'myapp-dev'],
    ['id', 'providerid01'],
  ])(
    'shows a created profile a function also attaches by its %s once',
    async (_, attached) => {
      const lines = await runInfo({
        cloudExtensions: { 'aws:parameterstore': {} },
        functions: {
          api: {},
          reports: { cloudExtensions: { profile: attached } },
        },
        answer: answerWith({
          stackPages: [
            {
              StackResourceSummaries: [
                profileResource('CloudExtensionsProfile', 'providerid01'),
              ],
            },
          ],
          entries: {
            providerid01: [
              {
                items: [
                  entry({
                    profileName: 'myapp-dev',
                    extensionId: 'aws:parameterstore',
                    resolvedVersion: '1.4.1',
                  }),
                ],
              },
            ],
          },
        }),
      })

      expect(lines).toEqual(['myapp-dev: aws:parameterstore 1.4.1'])
      expect(requests('CloudExtensions')).toHaveLength(1)
    },
  )

  it('shows a stack profile the plan no longer has, attached by its name, once', async () => {
    const lines = await runInfo({
      cloudExtensions: { profile: 'myapp-dev-old' },
      functions: { api: {} },
      answer: answerWith({
        stackPages: [
          {
            StackResourceSummaries: [
              profileResource('CloudExtensionsOldProfile', 'oldid000001'),
            ],
          },
        ],
        entries: {
          oldid000001: [
            {
              items: [
                entry({
                  profileName: 'myapp-dev-old',
                  extensionId: 'aws:parameterstore',
                  resolvedVersion: '1.0.0',
                }),
              ],
            },
          ],
        },
      }),
    })

    expect(lines).toEqual(['myapp-dev-old: aws:parameterstore 1.0.0'])
  })

  it('reads every page of the stack resources and of the profile entries', async () => {
    const lines = await runInfo({
      cloudExtensions: { 'aws:parameterstore': {}, 'aws:secretsmanager': {} },
      functions: { api: {} },
      answer: answerWith({
        stackPages: [
          {
            StackResourceSummaries: [
              stackResource(
                'ApiLambdaFunction',
                'AWS::Lambda::Function',
                'myapp-dev-api',
              ),
            ],
            NextToken: '1',
          },
          {
            StackResourceSummaries: [
              profileResource('CloudExtensionsProfile', 'providerid01'),
            ],
          },
        ],
        entries: {
          providerid01: [
            {
              items: [
                entry({
                  profileName: 'myapp-dev',
                  extensionId: 'aws:secretsmanager',
                  resolvedVersion: '1.2.0',
                  latestVersion: '1.2.0',
                }),
              ],
              nextToken: '1',
            },
            {
              items: [
                entry({
                  profileName: 'myapp-dev',
                  extensionId: 'aws:parameterstore',
                  resolvedVersion: '1.4.1',
                  latestVersion: '1.4.1',
                }),
              ],
            },
          ],
        },
      }),
    })

    expect(lines).toEqual([
      'myapp-dev: aws:parameterstore 1.4.1',
      'myapp-dev: aws:secretsmanager 1.2.0',
    ])
    expect(requests('CloudFormation')).toEqual([
      ['listStackResources', { StackName: 'myapp-dev' }],
      ['listStackResources', { StackName: 'myapp-dev', NextToken: '1' }],
    ])
    expect(requests('CloudExtensions')).toEqual([
      ['listProfileEntries', { profileIdentifier: 'providerid01' }],
      [
        'listProfileEntries',
        { profileIdentifier: 'providerid01', nextToken: '1' },
      ],
    ])
  })

  it('shows a profile it cannot read as not readable, with the error code, and still shows the others', async () => {
    const lines = await runInfo({
      cloudExtensions: { 'aws:parameterstore': {} },
      functions: {
        api: {},
        reports: { cloudExtensions: { profile: 'other-team' } },
        billing: { cloudExtensions: { profile: 'gone-profile' } },
        search: { cloudExtensions: { profile: 'shared-tools' } },
      },
      answer: answerWith({
        stackPages: [
          {
            StackResourceSummaries: [
              profileResource('CloudExtensionsProfile', 'providerid01'),
            ],
          },
        ],
        entries: {
          providerid01: [
            {
              items: [
                entry({
                  profileName: 'myapp-dev',
                  extensionId: 'aws:parameterstore',
                  resolvedVersion: '1.4.1',
                  latestVersion: '1.4.1',
                }),
              ],
            },
          ],
          'other-team': awsError(
            'AccessDeniedException',
            'User is not authorized to perform: cloudextensions:ListProfileEntries',
          ),
          'shared-tools': [
            {
              items: [
                entry({
                  profileName: 'shared-tools',
                  extensionId: 'aws:appconfig',
                  resolvedVersion: '1.0.0',
                  latestVersion: '1.0.0',
                }),
              ],
            },
          ],
        },
      }),
    })

    expect(lines).toEqual([
      'myapp-dev: aws:parameterstore 1.4.1',
      'gone-profile: not readable (ResourceNotFoundException)',
      'other-team: not readable (AccessDeniedException)',
      'shared-tools: aws:appconfig 1.0.0',
    ])
  })

  it('still shows the attached profiles when the stack resources cannot be read', async () => {
    const lines = await runInfo({
      cloudExtensions: { 'aws:parameterstore': {} },
      functions: {
        api: {},
        reports: { cloudExtensions: { profile: 'shared-tools' } },
      },
      answer: answerWith({
        stackPages: Object.assign(new Error('Access denied'), {
          providerError: { code: 'AccessDenied' },
        }),
        entries: {
          'shared-tools': [
            {
              items: [
                entry({
                  profileName: 'shared-tools',
                  extensionId: 'aws:appconfig',
                  resolvedVersion: '1.0.0',
                  latestVersion: '1.0.0',
                }),
              ],
            },
          ],
        },
      }),
    })

    expect(lines).toEqual(['shared-tools: aws:appconfig 1.0.0'])
  })

  it('adds no section and makes no request when the configuration cannot be resolved', async () => {
    const lines = await runInfo({
      cloudExtensions: {
        profile: 'shared-tools',
        'aws:parameterstore': {},
      },
      functions: { api: {} },
      answer: answerWith({
        stackPages: [
          {
            StackResourceSummaries: [
              profileResource('CloudExtensionsProfile', 'providerid01'),
            ],
          },
        ],
      }),
    })

    expect(lines).toBeUndefined()
    expect(provider.request).not.toHaveBeenCalled()
  })

  it('adds no section and makes no request when the configuration has no Cloud Extensions, even with profiles left in the stack', async () => {
    const lines = await runInfo({
      functions: { api: {}, nightly: { cloudExtensions: false } },
      answer: answerWith({
        stackPages: [
          {
            StackResourceSummaries: [
              stackResource(
                'ApiLambdaFunction',
                'AWS::Lambda::Function',
                'myapp-dev-api',
              ),
              profileResource('CloudExtensionsProfile', 'providerid01'),
            ],
          },
        ],
      }),
    })

    expect(lines).toBeUndefined()
    expect(serverless.serviceOutputs.has('cloud extensions')).toBe(false)
    expect(requests('CloudFormation')).toEqual([])
    expect(requests('CloudExtensions')).toEqual([])
  })

  it('names a stack profile the configuration no longer plans by its profile name, or by its id when it cannot be read', async () => {
    const lines = await runInfo({
      cloudExtensions: { 'aws:parameterstore': {} },
      functions: { api: {} },
      answer: answerWith({
        stackPages: [
          {
            StackResourceSummaries: [
              profileResource('CloudExtensionsOldworkerProfile', 'oldid00001'),
              profileResource('CloudExtensionsReportsProfile', 'deniedid01'),
            ],
          },
        ],
        entries: {
          oldid00001: [
            {
              items: [
                entry({
                  profileName: 'myapp-dev-oldworker',
                  extensionId: 'aws:secretsmanager',
                  resolvedVersion: '1.2.0',
                  latestVersion: '1.3.0',
                }),
              ],
            },
          ],
          deniedid01: awsError('AccessDeniedException', 'Access denied'),
        },
      }),
    })

    expect(lines).toEqual([
      'myapp-dev-oldworker: aws:secretsmanager 1.2.0 (latest 1.3.0)',
      'deniedid01: not readable (AccessDeniedException)',
    ])
  })

  it('names a stack profile by its deployed name when the plan has renamed it', async () => {
    // a-b sorts first and takes myapp-dev-a-b, so the plan renames a_b's
    // profile, which the stack still holds under that name
    const lines = await runInfo({
      functions: {
        a_b: { cloudExtensions: { 'aws:secretsmanager': {} } },
        'a-b': { cloudExtensions: { 'aws:parameterstore': {} } },
      },
      answer: answerWith({
        stackPages: [
          {
            StackResourceSummaries: [
              profileResource(
                provider.naming.getCloudExtensionsProfileLogicalId('a_b'),
                'abid000001',
              ),
            ],
          },
        ],
        entries: {
          abid000001: [
            {
              items: [
                entry({
                  profileName: 'myapp-dev-a-b',
                  extensionId: 'aws:secretsmanager',
                  resolvedVersion: '1.2.0',
                }),
              ],
            },
          ],
        },
      }),
    })

    expect(lines).toEqual(['myapp-dev-a-b: aws:secretsmanager 1.2.0'])
  })
})
