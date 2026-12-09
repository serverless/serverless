import { describe, expect, it, jest } from '@jest/globals'
import Prune from '../../../../../lib/plugins/prune/index.js'

const ARN = 'arn:aws:lambda:us-east-1:123456789012:network-connector:nc-api'
const SANDBOX_ARN =
  'arn:aws:lambda:us-east-1:123456789012:network-connector:nc-agent'
const vpc = { subnetIds: ['subnet-a'], securityGroupIds: ['sg-1'] }

/**
 * A service with web app `api` (its own connector, nc-api) and sandbox
 * `agent` (nc-agent). `state` holds what Lambda reports; handlers can be
 * overridden per test.
 */
const given = ({
  elasticIp = true,
  options = {},
  versions = { 'nc-api': [1, 2, 3], 'nc-agent': [1] },
  revisions = [{ revisionId: 'r3', version: 3 }],
  overrides = {},
  provider: providerConfig = {},
  extraWebApps = {},
} = {}) => {
  const deleted = []
  const handlers = {
    'CloudFormation.describeStackResource': async ({ LogicalResourceId }) => ({
      StackResourceDetail: {
        PhysicalResourceId: {
          ApiWebFunctionNetworkConnector: ARN,
          AgentConnector: SANDBOX_ARN,
        }[LogicalResourceId],
      },
    }),
    'CloudFormation.describeStacks': async () => ({
      Stacks: [
        {
          Outputs: [
            { OutputKey: 'AgentImageIdentifier', OutputValue: 'agent-image' },
          ],
        },
      ],
    }),
    'LambdaCore.getNetworkConnector': async ({ Identifier }) => {
      const id = Identifier.split(':').pop()
      return { LatestVersion: Math.max(...versions[id]) }
    },
    'LambdaCore.listNetworkConnectorVersions': async ({ Identifier }) => {
      const id = Identifier.split(':').pop()
      return {
        NetworkConnectorVersions: versions[id].map((Version) => ({
          Version,
          State: 'ACTIVE',
          LastModified: new Date('2026-12-01T00:00:00Z'),
        })),
      }
    },
    'LambdaCore.deleteNetworkConnector': async ({ Identifier }) => {
      deleted.push(Identifier)
      return {}
    },
    'LambdaWeb.listWebFunctionRevisions': async () => ({
      revisions: revisions.map(({ revisionId }) => ({ revisionId })),
    }),
    'LambdaWeb.getWebFunctionRevision': async ({ revisionId }) => ({
      serviceConfig: {
        egressNetworkConnectorArn: `${ARN}:${
          revisions.find((r) => r.revisionId === revisionId).version
        }`,
      },
    }),
    'LambdaMicrovms.listMicrovms': async () => ({ items: [] }),
    ...overrides,
  }
  const request = jest.fn(async (service, method, params) => {
    const handler = handlers[`${service}.${method}`]
    if (!handler) throw new Error(`unexpected ${service}.${method}`)
    return handler(params)
  })
  const serverless = {
    getProvider: () => ({
      request,
      getStage: () => 'dev',
      naming: { getStackName: () => 'shop-dev' },
    }),
    service: {
      service: 'shop',
      provider: providerConfig,
      custom: {},
      webApps: {
        api: { entry: 'a.js', vpc: { ...vpc, elasticIp } },
        ...extraWebApps,
      },
      sandboxes: { agent: { vpc } },
      getAllFunctions: () => [],
      getAllLayers: () => [],
    },
    configSchemaHandler: { defineCustomProperties: () => {} },
  }
  const log = {
    info: jest.fn(),
    notice: jest.fn(),
    warning: jest.fn(),
    success: jest.fn(),
    debug: jest.fn(),
  }
  const plugin = new Prune(serverless, options, { log })
  return { plugin, serverless, request, deleted, log }
}

describe('network connector pruning', () => {
  it('runs after every deploy, without custom.prune, and deletes only unused old versions', async () => {
    const { plugin, deleted, log, serverless } = given({
      revisions: [
        { revisionId: 'r2', version: 2 },
        { revisionId: 'r3', version: 3 },
      ],
    })
    await plugin.hooks['after:deploy:deploy']()
    expect(deleted).toEqual([`${ARN}:1`])
    expect(log.info).toHaveBeenCalledWith(
      'Pruned network connector version 1 of api; Lambda releases the Elastic IP addresses no other version uses.',
    )
    expect(log.notice).not.toHaveBeenCalled()
    expect(log.warning).toHaveBeenCalledWith(
      'The network connector of api keeps version 2 (revision r2 of web app api uses it); its network interfaces and Elastic IP addresses stay until it is deleted.',
    )
    // A version was kept, so its addresses are still in use
    expect(
      serverless.networkConnectorsWithLatestVersionOnly.has('webApp:api'),
    ).toBe(false)
  })

  it('records a connector left with its latest version only', async () => {
    const { plugin, deleted, serverless } = given({
      revisions: [{ revisionId: 'r3', version: 3 }],
    })
    await plugin.hooks['after:deploy:deploy']()
    expect(deleted).toEqual([`${ARN}:1`, `${ARN}:2`])
    expect(
      serverless.networkConnectorsWithLatestVersionOnly.has('webApp:api'),
    ).toBe(true)
  })

  it('does not record latest-only when a newer version appeared meanwhile', async () => {
    const { plugin, deleted, serverless } = given({
      revisions: [{ revisionId: 'r2', version: 2 }],
      overrides: {
        // Read as version 2, while the listing already has version 3
        'LambdaCore.getNetworkConnector': async ({ Identifier }) => ({
          LatestVersion: Identifier === ARN ? 2 : 1,
        }),
      },
    })
    await plugin.hooks['after:deploy:deploy']()
    expect(deleted).toEqual([`${ARN}:1`])
    expect(
      serverless.networkConnectorsWithLatestVersionOnly.has('webApp:api'),
    ).toBe(false)
  })

  it('logs pruning of a connector without Elastic IPs at info level only', async () => {
    const { plugin, deleted, log } = given({
      elasticIp: false,
      revisions: [
        { revisionId: 'r2', version: 2 },
        { revisionId: 'r3', version: 3 },
      ],
    })
    await plugin.hooks['after:deploy:deploy']()
    expect(deleted).toEqual([`${ARN}:1`])
    expect(log.notice).not.toHaveBeenCalled()
    expect(log.warning).not.toHaveBeenCalled()
  })

  it('does nothing when the deploy changed nothing', async () => {
    const { plugin, request } = given({ provider: { shouldNotDeploy: true } })
    await plugin.hooks['after:deploy:deploy']()
    expect(request).not.toHaveBeenCalled()
  })

  it('re-checks each version right before deleting it', async () => {
    let listed = 0
    const { plugin, deleted } = given({
      overrides: {
        // A revision on version 1 appears after the first check
        'LambdaWeb.listWebFunctionRevisions': async () => {
          listed += 1
          return {
            revisions:
              listed === 1
                ? [{ revisionId: 'r3' }]
                : [{ revisionId: 'r1' }, { revisionId: 'r3' }],
          }
        },
        'LambdaWeb.getWebFunctionRevision': async ({ revisionId }) => ({
          serviceConfig: {
            egressNetworkConnectorArn: `${ARN}:${revisionId.slice(1)}`,
          },
        }),
      },
    })
    await plugin.hooks['after:deploy:deploy']()
    expect(deleted).toEqual([`${ARN}:2`])
  })

  it.each([
    [true, 'warning'],
    [false, 'debug'],
  ])(
    'keeps every version when a check is denied (elasticIp: %s logs a %s)',
    async (elasticIp, level) => {
      const { plugin, deleted, log } = given({
        elasticIp,
        overrides: {
          'LambdaWeb.listWebFunctionRevisions': async () => {
            throw new Error(
              'User is not authorized to perform: lambda:ListWebFunctionRevisions.',
            )
          },
        },
      })
      await plugin.hooks['after:deploy:deploy']()
      expect(deleted).toEqual([])
      expect(log[level]).toHaveBeenCalledWith(
        expect.stringContaining(
          'Could not prune old versions of the network connector of api, so the versions not deleted yet are kept',
        ),
      )
      if (level === 'debug') expect(log.warning).not.toHaveBeenCalled()
    },
  )

  it('warns on serverless prune when a check is denied, with or without Elastic IPs', async () => {
    const { plugin, log } = given({
      elasticIp: false,
      overrides: {
        'LambdaCore.listNetworkConnectorVersions': async () => {
          throw new Error('AccessDenied')
        },
      },
    })
    await plugin.pruneNetworkConnectors()
    expect(log.warning).toHaveBeenCalledWith(
      expect.stringContaining('AccessDenied'),
    )
  })

  it('reports completion on serverless prune but not after a deploy', async () => {
    const { plugin, log } = given({
      revisions: [{ revisionId: 'r3', version: 3 }],
    })
    await plugin.pruneNetworkConnectors()
    expect(log.success).toHaveBeenCalledWith(
      'Pruning of network connector versions complete',
    )
    log.success.mockClear()
    await plugin.hooks['after:deploy:deploy']()
    expect(log.success).not.toHaveBeenCalled()
  })

  it('keeps a version that a revision of any web app of the service pins', async () => {
    // `site` has no vpc now, but a revision deployed before still uses nc-api:2
    const pins = { 'shop-dev-api': ['r3', 3], 'shop-dev-site': ['s1', 2] }
    const { plugin, deleted } = given({
      extraWebApps: { site: { entry: 's.js' } },
      overrides: {
        'LambdaWeb.listWebFunctionRevisions': async ({ functionName }) => ({
          revisions: [{ revisionId: pins[functionName][0] }],
        }),
        'LambdaWeb.getWebFunctionRevision': async ({ functionName }) => ({
          serviceConfig: {
            egressNetworkConnectorArn: `${ARN}:${pins[functionName][1]}`,
          },
        }),
      },
    })
    await plugin.hooks['after:deploy:deploy']()
    expect(deleted).toEqual([`${ARN}:1`])
  })

  it('keeps every sandbox connector version when the sandbox image is not in the stack outputs', async () => {
    const { plugin, deleted, log } = given({
      versions: { 'nc-api': [1], 'nc-agent': [1, 2] },
      overrides: {
        'CloudFormation.describeStacks': async () => ({
          Stacks: [{ Outputs: [] }],
        }),
      },
    })
    await plugin.pruneNetworkConnectors()
    expect(deleted).toEqual([])
    expect(log.warning).toHaveBeenCalledWith(
      expect.stringContaining('the network connector of agent'),
    )
  })

  it('still prunes web app connectors when the stack outputs cannot be read', async () => {
    const { plugin, deleted, log } = given({
      versions: { 'nc-api': [1, 2], 'nc-agent': [1, 2] },
      revisions: [{ revisionId: 'r2', version: 2 }],
      overrides: {
        'CloudFormation.describeStacks': async () => {
          throw new Error('Rate exceeded')
        },
      },
    })
    await plugin.hooks['after:deploy:deploy']()
    expect(deleted).toEqual([`${ARN}:1`])
    // The sandbox connector has no Elastic IPs: a debug line after a deploy
    expect(log.debug).toHaveBeenCalledWith(
      expect.stringContaining('Rate exceeded'),
    )
  })

  it('records a web app and a sandbox of the same name apart', async () => {
    const { plugin, serverless } = given({
      versions: { 'nc-api': [1, 2], 'nc-agent': [1] },
      revisions: [{ revisionId: 'r1', version: 1 }],
      overrides: {
        'CloudFormation.describeStackResource': async ({
          LogicalResourceId,
        }) => ({
          StackResourceDetail: {
            PhysicalResourceId: {
              ApiWebFunctionNetworkConnector: ARN,
              ApiConnector: SANDBOX_ARN,
            }[LogicalResourceId],
          },
        }),
        'CloudFormation.describeStacks': async () => ({
          Stacks: [
            {
              Outputs: [
                { OutputKey: 'ApiImageIdentifier', OutputValue: 'api-image' },
              ],
            },
          ],
        }),
      },
    })
    serverless.service.sandboxes = { api: { vpc } }
    await plugin.hooks['after:deploy:deploy']()
    const latestOnly = serverless.networkConnectorsWithLatestVersionOnly
    // The web app keeps version 1; the sandbox has only its latest version
    expect(latestOnly.has('webApp:api')).toBe(false)
    expect(latestOnly.has('sandbox:api')).toBe(true)
  })

  it('lists and deletes nothing on a dry run', async () => {
    const { plugin, deleted, log } = given({ options: { dryRun: true } })
    await plugin.pruneNetworkConnectors()
    expect(deleted).toEqual([])
    expect(log.info).toHaveBeenCalledWith(
      'network connector of api:1 selected for deletion.',
    )
  })

  it('prunes only the sandbox connector on a --sandbox run', async () => {
    const { plugin, deleted } = given({
      options: { sandbox: 'agent' },
      versions: { 'nc-api': [1, 2, 3], 'nc-agent': [1, 2] },
    })
    await plugin.pruneNetworkConnectors()
    expect(deleted).toEqual([`${SANDBOX_ARN}:1`])
  })

  it('keeps a sandbox version a running MicroVM may use', async () => {
    const { plugin, deleted, log } = given({
      options: { sandbox: 'agent' },
      versions: { 'nc-api': [1], 'nc-agent': [1, 2] },
      overrides: {
        'LambdaMicrovms.listMicrovms': async () => ({
          items: [{ microvmId: 'm1', state: 'RUNNING' }],
        }),
        'LambdaMicrovms.getMicrovm': async () => ({
          startedAt: new Date('2026-11-30T00:00:00Z'),
          egressNetworkConnectors: [`${SANDBOX_ARN}:1`],
        }),
      },
    })
    await plugin.pruneNetworkConnectors()
    expect(deleted).toEqual([])
    expect(log.info).toHaveBeenCalledWith(
      'The network connector of agent keeps version 1 (MicroVM m1 of sandbox agent may use it); its network interfaces stay until it is deleted.',
    )
  })

  it('skips a connector the stack does not hold yet', async () => {
    const { plugin, request } = given({
      options: { sandbox: 'agent' },
      overrides: {
        'CloudFormation.describeStackResource': async () => {
          throw new Error(
            'Resource AgentConnector does not exist for stack shop-dev',
          )
        },
      },
    })
    await plugin.pruneNetworkConnectors()
    expect(request.mock.calls.map(([s, m]) => `${s}.${m}`)).toEqual([
      'CloudFormation.describeStacks',
      'CloudFormation.describeStackResource',
    ])
  })
})
