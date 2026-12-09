import { describe, expect, it, jest } from '@jest/globals'
import {
  deleteConnectorVersion,
  describeConnectorVersions,
  listSandboxInUseVersions,
  listWebAppPinnedVersions,
  parseConnectorArn,
  selectConnectorVersionsToDelete,
  versionsPossiblyInUseSince,
} from '../../../../../lib/plugins/prune/network-connectors.js'

const ARN = 'arn:aws:lambda:us-east-1:123456789012:network-connector:nc-1'
const OTHER = 'arn:aws:lambda:us-east-1:123456789012:network-connector:nc-2'
const v = (Version, State = 'ACTIVE', LastModified) => ({
  Version,
  State,
  ...(LastModified && { LastModified: new Date(LastModified) }),
})

const providerWith = (handlers) => ({
  request: jest.fn(async (service, method, params) => {
    const handler = handlers[`${service}.${method}`]
    if (!handler) throw new Error(`unexpected ${service}.${method}`)
    return handler(params)
  }),
})

describe('parseConnectorArn', () => {
  it('reads the ID and the version of a qualified ARN', () => {
    expect(parseConnectorArn(`${ARN}:3`)).toEqual({ id: 'nc-1', version: 3 })
    expect(parseConnectorArn(ARN)).toEqual({ id: 'nc-1' })
    expect(parseConnectorArn('arn:aws:lambda:x:1:function:f')).toBeUndefined()
    expect(parseConnectorArn(undefined)).toBeUndefined()
  })
})

describe('selectConnectorVersionsToDelete', () => {
  it('never deletes the latest version', () => {
    expect(
      selectConnectorVersionsToDelete({
        versions: [v(1), v(2), v(3)],
        latestVersion: 3,
        keep: new Map(),
      }),
    ).toEqual({ candidates: [1, 2], retained: [] })
    expect(
      selectConnectorVersionsToDelete({
        versions: [v(1)],
        latestVersion: 1,
        keep: new Map(),
      }).candidates,
    ).toEqual([])
  })

  it('never deletes a version newer than the latest one it was told about', () => {
    expect(
      selectConnectorVersionsToDelete({
        versions: [v(1), v(2), v(3, 'PENDING')],
        latestVersion: 2,
        keep: new Map(),
      }).candidates,
    ).toEqual([1])
  })

  it('keeps versions in use, and versions still being created, with the reason', () => {
    expect(
      selectConnectorVersionsToDelete({
        versions: [v(1), v(2), v(3, 'PENDING'), v(4)],
        latestVersion: 4,
        keep: new Map([[2, 'revision r2 of web app api uses it']]),
      }),
    ).toEqual({
      candidates: [1],
      retained: [
        { version: 2, reason: 'revision r2 of web app api uses it' },
        { version: 3, reason: 'still being created' },
      ],
    })
  })

  it('skips versions already being deleted and deletes failed ones', () => {
    expect(
      selectConnectorVersionsToDelete({
        versions: [
          v(1, 'DELETING'),
          v(2, 'FAILED'),
          v(3, 'DELETE_FAILED'),
          v(4),
        ],
        latestVersion: 4,
        keep: new Map(),
      }).candidates,
    ).toEqual([2, 3])
  })
})

describe('describeConnectorVersions', () => {
  it('pages through every version', async () => {
    const provider = providerWith({
      'LambdaCore.getNetworkConnector': async () => ({ LatestVersion: 3 }),
      'LambdaCore.listNetworkConnectorVersions': async ({ Marker }) =>
        Marker
          ? { NetworkConnectorVersions: [v(3)] }
          : { NetworkConnectorVersions: [v(1), v(2)], NextMarker: 'm' },
    })
    expect(await describeConnectorVersions(provider, ARN)).toEqual({
      latestVersion: 3,
      versions: [v(1), v(2), v(3)],
    })
  })
})

describe('describeConnectorVersions without a latest version', () => {
  it('throws, so nothing is deleted', async () => {
    const provider = providerWith({
      'LambdaCore.getNetworkConnector': async () => ({}),
      'LambdaCore.listNetworkConnectorVersions': async () => ({
        NetworkConnectorVersions: [v(1), v(2, 'FAILED')],
      }),
    })
    await expect(describeConnectorVersions(provider, ARN)).rejects.toThrow(
      'Lambda did not report the latest version',
    )
  })
})

describe('listWebAppPinnedVersions', () => {
  const revisions = {
    'shop-dev-api': [
      { revisionId: 'r1', arn: `${ARN}:1` },
      { revisionId: 'r2', arn: `${ARN}:2` },
    ],
    'shop-dev-site': [
      { revisionId: 's1', arn: `${ARN}:1` },
      { revisionId: 's2', arn: `${OTHER}:7` },
      { revisionId: 's3', arn: undefined },
    ],
  }
  const handlers = {
    'LambdaWeb.listWebFunctionRevisions': async ({
      functionName,
      nextToken,
    }) => {
      const all = revisions[functionName]
      return nextToken
        ? { revisions: all.slice(1).map(({ revisionId }) => ({ revisionId })) }
        : {
            revisions: all
              .slice(0, 1)
              .map(({ revisionId }) => ({ revisionId })),
            ...(all.length > 1 && { nextToken: 't' }),
          }
    },
    'LambdaWeb.getWebFunctionRevision': async ({
      functionName,
      revisionId,
    }) => ({
      serviceConfig: {
        egressNetworkConnectorArn: revisions[functionName].find(
          (r) => r.revisionId === revisionId,
        ).arn,
      },
    }),
  }

  it('keeps every version any revision of any web app on the connector pins', async () => {
    const keep = await listWebAppPinnedVersions(
      providerWith(handlers),
      'nc-1',
      [
        { name: 'api', functionName: 'shop-dev-api' },
        { name: 'site', functionName: 'shop-dev-site' },
      ],
    )
    expect([...keep.keys()].sort()).toEqual([1, 2])
    expect(keep.get(2)).toBe('revision r2 of web app api uses it')
  })

  it('throws when a web function is not found, so nothing is deleted', async () => {
    // A web app renamed or added locally: its deployed revisions can't be read
    const notFound = Object.assign(new Error('Function not found'), {
      providerError: { code: 'ResourceNotFoundException' },
    })
    await expect(
      listWebAppPinnedVersions(
        providerWith({
          'LambdaWeb.listWebFunctionRevisions': async () => {
            throw notFound
          },
        }),
        'nc-1',
        [{ name: 'api', functionName: 'shop-dev-api' }],
      ),
    ).rejects.toThrow('Function not found')
  })

  it('throws when revisions cannot be listed, so nothing is deleted', async () => {
    await expect(
      listWebAppPinnedVersions(
        providerWith({
          'LambdaWeb.listWebFunctionRevisions': async () => {
            throw new Error('AccessDenied')
          },
        }),
        'nc-1',
        [{ name: 'api', functionName: 'shop-dev-api' }],
      ),
    ).rejects.toThrow('AccessDenied')
  })
})

describe('versionsPossiblyInUseSince', () => {
  const versions = [
    v(1, 'ACTIVE', '2026-12-01T00:00:00Z'),
    v(2, 'ACTIVE', '2026-12-02T00:00:00Z'),
    v(3, 'ACTIVE', '2026-12-03T00:00:00Z'),
  ]

  it('keeps the version latest at the start and every later one', () => {
    expect(
      versionsPossiblyInUseSince(versions, '2026-12-02T12:00:00Z'),
    ).toEqual([2, 3])
    expect(
      versionsPossiblyInUseSince(versions, '2026-12-04T00:00:00Z'),
    ).toEqual([3])
  })

  it('keeps the version before one modified moments before the start', () => {
    expect(
      versionsPossiblyInUseSince(versions, '2026-12-02T00:05:00Z'),
    ).toEqual([1, 2, 3])
  })

  it('never takes a failed version for the one a MicroVM started on', () => {
    // v2 failed and never ran anything: MicroVMs started after it run on v1
    const withFailed = [
      v(1, 'ACTIVE', '2026-12-01T00:00:00Z'),
      v(2, 'FAILED', '2026-12-02T00:00:00Z'),
      v(3, 'ACTIVE', '2026-12-03T00:00:00Z'),
    ]
    expect(
      versionsPossiblyInUseSince(withFailed, '2026-12-02T12:00:00Z'),
    ).toEqual([1, 3])
  })

  it('keeps every version when a time is missing', () => {
    expect(
      versionsPossiblyInUseSince([v(1), v(2)], '2026-12-02T00:00:00Z'),
    ).toEqual([1, 2])
    expect(versionsPossiblyInUseSince(versions, undefined)).toEqual([1, 2, 3])
  })
})

describe('listSandboxInUseVersions', () => {
  const versions = [
    v(1, 'ACTIVE', '2026-12-01T00:00:00Z'),
    v(2, 'ACTIVE', '2026-12-02T00:00:00Z'),
    v(3, 'ACTIVE', '2026-12-03T00:00:00Z'),
    v(4, 'ACTIVE', '2026-12-04T00:00:00Z'),
  ]
  const microvms = {
    running: {
      state: 'RUNNING',
      startedAt: '2026-12-02T12:00:00Z',
      egress: [ARN],
    },
    suspended: {
      state: 'SUSPENDED',
      startedAt: '2026-12-01T12:00:00Z',
      egress: [`${ARN}:1`],
    },
    other: {
      state: 'RUNNING',
      startedAt: '2026-12-01T12:00:00Z',
      egress: [OTHER],
    },
    gone: {
      state: 'TERMINATED',
      startedAt: '2026-12-01T12:00:00Z',
      egress: [ARN],
    },
  }
  const provider = () =>
    providerWith({
      'LambdaMicrovms.listMicrovms': async () => ({
        items: Object.entries(microvms).map(([microvmId, m]) => ({
          microvmId,
          state: m.state,
          startedAt: new Date(m.startedAt),
        })),
      }),
      'LambdaMicrovms.getMicrovm': async ({ microvmIdentifier }) => ({
        startedAt: new Date(microvms[microvmIdentifier].startedAt),
        egressNetworkConnectors: microvms[microvmIdentifier].egress,
      }),
    })

  it('keeps what in-use MicroVMs of this connector may run on', async () => {
    const p = provider()
    const keep = await listSandboxInUseVersions(p, {
      connectorId: 'nc-1',
      imageArn: 'image-arn',
      name: 'agent',
      versions,
    })
    expect([...keep.keys()].sort()).toEqual([1, 2, 3, 4])
    expect(keep.get(1)).toBe('MicroVM suspended of sandbox agent may use it')
    expect(p.request).not.toHaveBeenCalledWith(
      'LambdaMicrovms',
      'getMicrovm',
      { microvmIdentifier: 'gone' },
      { sdkVersion: 3 },
    )
  })

  it('counts a MicroVM in any state but terminated, skips one that is gone, and keeps every version for a connector it names without an ARN', async () => {
    const notFound = Object.assign(new Error('MicroVM not found'), {
      providerError: { code: 'ResourceNotFoundException' },
    })
    const items = {
      resuming: { state: 'RESUMING', egress: [`${ARN}:2`] },
      vanished: { state: 'RUNNING' },
      named: { state: 'RUNNING', egress: ['my-connector'] },
    }
    const keep = await listSandboxInUseVersions(
      providerWith({
        'LambdaMicrovms.listMicrovms': async () => ({
          items: Object.entries(items).map(([microvmId, m]) => ({
            microvmId,
            state: m.state,
          })),
        }),
        'LambdaMicrovms.getMicrovm': async ({ microvmIdentifier }) => {
          if (microvmIdentifier === 'vanished') throw notFound
          return {
            startedAt: new Date('2026-12-04T12:00:00Z'),
            egressNetworkConnectors: items[microvmIdentifier].egress,
          }
        },
      }),
      { connectorId: 'nc-1', imageArn: 'x', name: 'agent', versions },
    )
    expect([...keep.keys()].sort()).toEqual([1, 2, 3, 4])
    expect(keep.get(2)).toBe('MicroVM resuming of sandbox agent may use it')
    expect(keep.get(1)).toBe('MicroVM named of sandbox agent may use it')
  })

  it('throws when MicroVMs cannot be listed, so nothing is deleted', async () => {
    await expect(
      listSandboxInUseVersions(
        providerWith({
          'LambdaMicrovms.listMicrovms': async () => {
            throw new Error('AccessDenied')
          },
        }),
        { connectorId: 'nc-1', imageArn: 'x', name: 'agent', versions },
      ),
    ).rejects.toThrow('AccessDenied')
  })
})

describe('deleteConnectorVersion', () => {
  it('deletes by the version-qualified ARN', async () => {
    const provider = providerWith({
      'LambdaCore.deleteNetworkConnector': async () => ({}),
    })
    await deleteConnectorVersion(provider, ARN, 2)
    expect(provider.request).toHaveBeenCalledWith(
      'LambdaCore',
      'deleteNetworkConnector',
      { Identifier: `${ARN}:2` },
      { sdkVersion: 3 },
    )
  })
})
