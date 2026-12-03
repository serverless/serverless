import { readFileSync } from 'node:fs'
import { describe, expect, it, jest } from '@jest/globals'
import { ServerlessError } from '@serverless/util'
// What provider.request throws, as lib/aws/v3/error-utils.js builds it
import AwsRequestError from '../../../../../../lib/serverless-error.js'
import { createApprovalsResolver } from '../../../../../../lib/plugins/aws/cloud-extensions/approvals.js'

// GetExtension's response for aws:parameterstore 1.0.0, as AWS returned it
const parameterStoreExtension = JSON.parse(
  readFileSync(
    new URL('./fixtures/get-extension-parameterstore.json', import.meta.url),
    'utf8',
  ),
)

const summary = (id, version) => ({
  id,
  displayName: id,
  arn: `arn:aws:cloudextensions::aws:extensions/${id}`,
  version,
  releasedAt: '2026-11-24T22:00:50.615000+00:00',
})

const extensionWith = (version, capabilities) => ({
  ...summary('example:ext', version),
  configuration: { settings: [], capabilities, interfaces: [] },
})

const capability = (id, required) => ({
  id,
  purpose: `Uses ${id}.`,
  ...(required === undefined ? {} : { required }),
  definition: { aws: { services: { ssm: ['GetParameter'] } } },
})

// The error provider.request throws for AWS's ResourceNotFoundException.
// ListExtensionVersions answers it with resourceType ExtensionVersion both
// for an unknown extension and for a selector no release matches;
// GetExtension without a version, with resourceType Extension, only for an
// unknown extension.
const resourceNotFound = (method, resourceType, identifier) =>
  Object.assign(
    new AwsRequestError(
      'Resource cannot be found',
      `AWS_CLOUD_EXTENSIONS_${method}_RESOURCE_NOT_FOUND_EXCEPTION`,
    ),
    {
      providerError: {
        code: 'ResourceNotFoundException',
        statusCode: 404,
        resourceType,
        identifier,
      },
    },
  )

const accessDenied = () =>
  Object.assign(new AwsRequestError('Access denied', 'AWS_ACCESS_DENIED'), {
    providerError: { code: 'AccessDeniedException', statusCode: 403 },
  })

/**
 * A provider answering Cloud Extensions requests.
 * @param {object} options
 * @param {object[][]} [options.pages] - ListExtensionVersions pages, in
 *   order; every page but the last carries a nextToken
 * @param {object} options.extension - GetExtension's response
 * @param {Error} [options.listError] - thrown by ListExtensionVersions
 * @param {Error} [options.getError] - thrown by GetExtension
 */
const createProvider = ({ pages, extension, listError, getError }) => ({
  getRegion: () => 'us-east-1',
  request: jest.fn(async (service, method, params, options) => {
    if (service !== 'CloudExtensions' || options?.sdkVersion !== 3) {
      throw new Error(`Unexpected request ${service}.${method}`)
    }
    if (method === 'listExtensionVersions') {
      if (listError) throw listError
      const index = params.nextToken ? Number(params.nextToken) : 0
      return {
        items: pages[index],
        ...(index < pages.length - 1 ? { nextToken: String(index + 1) } : {}),
      }
    }
    if (method === 'getExtension') {
      if (getError) throw getError
      return extension
    }
    throw new Error(`Unexpected request ${service}.${method}`)
  }),
})

const noMatchingVersion = (identifier) =>
  resourceNotFound('LIST_EXTENSION_VERSIONS', 'ExtensionVersion', identifier)

const callsTo = (provider, method) =>
  provider.request.mock.calls
    .filter(([, called]) => called === method)
    .map(([, , params]) => params)

describe('Cloud Extensions required approvals', () => {
  it("approves the latest release's required capabilities when version is omitted", async () => {
    const provider = createProvider({
      pages: [[summary('aws:parameterstore', '1.0.0')]],
      extension: parameterStoreExtension,
    })
    const { getRequiredApprovals } = createApprovalsResolver(provider)

    await expect(getRequiredApprovals('aws:parameterstore')).resolves.toEqual([
      'parameterStoreRead',
    ])
    expect(provider.request.mock.calls).toEqual([
      [
        'CloudExtensions',
        'listExtensionVersions',
        { identifier: 'aws:parameterstore' },
        { sdkVersion: 3 },
      ],
      [
        'CloudExtensions',
        'getExtension',
        { identifier: 'aws:parameterstore', extensionVersion: '1.0.0' },
        { sdkVersion: 3 },
      ],
    ])
  })

  it('lists the releases matching the version selector', async () => {
    const provider = createProvider({
      pages: [[summary('aws:parameterstore', '1.0.0')]],
      extension: parameterStoreExtension,
    })
    const { getRequiredApprovals } = createApprovalsResolver(provider)

    await getRequiredApprovals('aws:parameterstore', '1.x.x')

    expect(callsTo(provider, 'listExtensionVersions')).toEqual([
      { identifier: 'aws:parameterstore', versionSelector: '1.x.x' },
    ])
  })

  it('picks the newest release by semantic version', async () => {
    const provider = createProvider({
      pages: [
        [
          summary('example:ext', '1.0.0'),
          summary('example:ext', '1.10.0'),
          summary('example:ext', '1.2.0'),
        ],
      ],
      extension: extensionWith('1.10.0', [capability('read', true)]),
    })
    const { getRequiredApprovals } = createApprovalsResolver(provider)

    await getRequiredApprovals('example:ext', '1')

    expect(callsTo(provider, 'getExtension')).toEqual([
      { identifier: 'example:ext', extensionVersion: '1.10.0' },
    ])
  })

  it('reads every page of releases', async () => {
    const provider = createProvider({
      pages: [
        [summary('example:ext', '1.2.0')],
        [summary('example:ext', '1.10.0'), summary('example:ext', '1.0.0')],
        [],
      ],
      extension: extensionWith('1.10.0', [capability('read', true)]),
    })
    const { getRequiredApprovals } = createApprovalsResolver(provider)

    await getRequiredApprovals('example:ext', '1.x')

    expect(callsTo(provider, 'listExtensionVersions')).toEqual([
      { identifier: 'example:ext', versionSelector: '1.x' },
      { identifier: 'example:ext', versionSelector: '1.x', nextToken: '1' },
      { identifier: 'example:ext', versionSelector: '1.x', nextToken: '2' },
    ])
    expect(callsTo(provider, 'getExtension')).toEqual([
      { identifier: 'example:ext', extensionVersion: '1.10.0' },
    ])
  })

  it('returns only required capabilities, sorted by id', async () => {
    const provider = createProvider({
      pages: [[summary('example:ext', '2.0.0')]],
      extension: extensionWith('2.0.0', [
        capability('write', true),
        capability('audit', false),
        capability('read', true),
        capability('trace'),
      ]),
    })
    const { getRequiredApprovals } = createApprovalsResolver(provider)

    await expect(getRequiredApprovals('example:ext')).resolves.toEqual([
      'read',
      'write',
    ])
  })

  it('returns no approvals for a release without capabilities', async () => {
    const provider = createProvider({
      pages: [[summary('example:ext', '1.0.0')]],
      extension: summary('example:ext', '1.0.0'),
    })
    const { getRequiredApprovals } = createApprovalsResolver(provider)

    await expect(getRequiredApprovals('example:ext')).resolves.toEqual([])
  })

  it('names the extension and version when no release matches', async () => {
    const provider = createProvider({ pages: [[]], extension: {} })
    const { getRequiredApprovals } = createApprovalsResolver(provider)

    const error = await getRequiredApprovals(
      'aws:parameterstore',
      '9.x.x',
    ).catch((caught) => caught)
    expect(error).toBeInstanceOf(ServerlessError)
    expect(error.code).toBe('CLOUD_EXTENSIONS_NO_MATCHING_RELEASE')
    expect(error.message).toBe(
      "Cloud Extensions lists no release of aws:parameterstore that matches version 9.x.x. Set cloudExtensions['aws:parameterstore'].version to a released version or a range that includes one.",
    )
    expect(callsTo(provider, 'getExtension')).toEqual([])
  })

  it('names the extension when it has no release', async () => {
    const provider = createProvider({ pages: [[]], extension: {} })
    const { getRequiredApprovals } = createApprovalsResolver(provider)

    await expect(getRequiredApprovals('example:ext')).rejects.toThrow(
      "Cloud Extensions lists no release of example:ext. List the capabilities in cloudExtensions['example:ext'].approve.",
    )
  })

  it('names the configuration path it is given', async () => {
    const provider = createProvider({ pages: [[]], extension: {} })
    const { getRequiredApprovals } = createApprovalsResolver(provider)

    await expect(
      getRequiredApprovals(
        'aws:secretsmanager',
        '2.x',
        "functions.billing.cloudExtensions['aws:secretsmanager']",
      ),
    ).rejects.toThrow(
      "Cloud Extensions lists no release of aws:secretsmanager that matches version 2.x. Set functions.billing.cloudExtensions['aws:secretsmanager'].version to a released version or a range that includes one.",
    )
    await expect(
      getRequiredApprovals(
        'aws:secretsmanager',
        undefined,
        "provider.cloudExtensions['aws:secretsmanager']",
      ),
    ).rejects.toThrow(
      "Cloud Extensions lists no release of aws:secretsmanager. List the capabilities in provider.cloudExtensions['aws:secretsmanager'].approve.",
    )
  })

  it("names each caller's path for a release it read once", async () => {
    const provider = createProvider({ pages: [[]], extension: {} })
    const { getRequiredApprovals } = createApprovalsResolver(provider)

    const messages = await Promise.all(
      ['provider', 'functions.billing'].map((level) =>
        getRequiredApprovals(
          'example:ext',
          '1.x',
          `${level}.cloudExtensions['example:ext']`,
        ).catch((error) => error.message),
      ),
    )

    expect(messages).toEqual([
      expect.stringContaining("Set provider.cloudExtensions['example:ext']"),
      expect.stringContaining(
        "Set functions.billing.cloudExtensions['example:ext']",
      ),
    ])
    expect(callsTo(provider, 'listExtensionVersions')).toHaveLength(1)
  })

  it('reads each extension and version once', async () => {
    const provider = createProvider({
      pages: [[summary('aws:parameterstore', '1.0.0')]],
      extension: parameterStoreExtension,
    })
    const { getRequiredApprovals } = createApprovalsResolver(provider)

    await Promise.all([
      getRequiredApprovals('aws:parameterstore', '1.x.x'),
      getRequiredApprovals('aws:parameterstore', '1.x.x'),
    ])
    await getRequiredApprovals('aws:parameterstore', '1.x.x')
    await getRequiredApprovals('aws:parameterstore')

    expect(callsTo(provider, 'listExtensionVersions')).toEqual([
      { identifier: 'aws:parameterstore', versionSelector: '1.x.x' },
      { identifier: 'aws:parameterstore' },
    ])
    expect(callsTo(provider, 'getExtension')).toHaveLength(2)
  })

  it('returns a copy callers can change without affecting later reads', async () => {
    const provider = createProvider({
      pages: [[summary('aws:parameterstore', '1.0.0')]],
      extension: parameterStoreExtension,
    })
    const { getRequiredApprovals } = createApprovalsResolver(provider)

    ;(await getRequiredApprovals('aws:parameterstore')).push('extra')

    await expect(getRequiredApprovals('aws:parameterstore')).resolves.toEqual([
      'parameterStoreRead',
    ])
  })

  it('keeps each resolver separate', async () => {
    const provider = createProvider({
      pages: [[summary('aws:parameterstore', '1.0.0')]],
      extension: parameterStoreExtension,
    })

    await createApprovalsResolver(provider).getRequiredApprovals(
      'aws:parameterstore',
    )
    await createApprovalsResolver(provider).getRequiredApprovals(
      'aws:parameterstore',
    )

    expect(callsTo(provider, 'listExtensionVersions')).toHaveLength(2)
  })
  describe('a selector AWS answers with ResourceNotFoundException', () => {
    it('names the version when the extension exists', async () => {
      const provider = createProvider({
        listError: noMatchingVersion('aws:parameterstore'),
        extension: parameterStoreExtension,
      })
      const { getRequiredApprovals } = createApprovalsResolver(provider)

      const error = await getRequiredApprovals(
        'aws:parameterstore',
        '1.2',
        "provider.cloudExtensions['aws:parameterstore']",
      ).catch((caught) => caught)

      expect(error).toBeInstanceOf(ServerlessError)
      expect(error.code).toBe('CLOUD_EXTENSIONS_NO_MATCHING_RELEASE')
      expect(error.message).toBe(
        "Cloud Extensions lists no release of aws:parameterstore that matches version 1.2. Set provider.cloudExtensions['aws:parameterstore'].version to a released version or a range that includes one.",
      )
      expect(callsTo(provider, 'getExtension')).toEqual([
        { identifier: 'aws:parameterstore' },
      ])
    })

    it('names the extension when AWS has no extension with that ID', async () => {
      const provider = createProvider({
        listError: noMatchingVersion('aws:parameterstor'),
        getError: resourceNotFound(
          'GET_EXTENSION',
          'Extension',
          'aws:parameterstor',
        ),
      })
      const { getRequiredApprovals } = createApprovalsResolver(provider)

      for (const version of ['1.x.x', undefined]) {
        const error = await getRequiredApprovals(
          'aws:parameterstor',
          version,
          "functions.billing.cloudExtensions['aws:parameterstor']",
        ).catch((caught) => caught)

        expect(error).toBeInstanceOf(ServerlessError)
        expect(error.code).toBe('CLOUD_EXTENSIONS_UNKNOWN_EXTENSION')
        expect(error.message).toBe(
          'Cloud Extensions lists no extension aws:parameterstor in us-east-1. Check the extension ID in functions.billing.cloudExtensions[\'aws:parameterstor\']: "aws cloudextensions list-extensions" lists the available ones.',
        )
      }
    })

    it('keeps the error when the extension check is refused', async () => {
      const listError = noMatchingVersion('aws:parameterstore')
      const provider = createProvider({ listError, getError: accessDenied() })
      const { getRequiredApprovals } = createApprovalsResolver(provider)

      await expect(
        getRequiredApprovals('aws:parameterstore', '1.2'),
      ).rejects.toBe(listError)
    })

    it('keeps any other error from ListExtensionVersions', async () => {
      const listError = accessDenied()
      const provider = createProvider({ listError, extension: {} })
      const { getRequiredApprovals } = createApprovalsResolver(provider)

      await expect(
        getRequiredApprovals('aws:parameterstore', '1.2'),
      ).rejects.toBe(listError)
      expect(callsTo(provider, 'getExtension')).toEqual([])
    })
  })

  describe('checking a version for an entry that lists approve', () => {
    it('lists the releases once and reads no capabilities', async () => {
      const provider = createProvider({
        pages: [[summary('aws:parameterstore', '1.0.0')]],
        extension: parameterStoreExtension,
      })
      const { checkVersion, getRequiredApprovals } =
        createApprovalsResolver(provider)

      await expect(
        checkVersion('aws:parameterstore', '1.x.x'),
      ).resolves.toBeUndefined()
      await checkVersion('aws:parameterstore', '1.x.x')
      await getRequiredApprovals('aws:parameterstore', '1.x.x')

      expect(callsTo(provider, 'listExtensionVersions')).toEqual([
        { identifier: 'aws:parameterstore', versionSelector: '1.x.x' },
      ])
      expect(callsTo(provider, 'getExtension')).toEqual([
        { identifier: 'aws:parameterstore', extensionVersion: '1.0.0' },
      ])
    })

    it('stops with the same error when no release matches', async () => {
      const provider = createProvider({
        listError: noMatchingVersion('aws:parameterstore'),
        extension: parameterStoreExtension,
      })
      const { checkVersion } = createApprovalsResolver(provider)

      await expect(
        checkVersion(
          'aws:parameterstore',
          '1.2.x',
          "provider.cloudExtensions['aws:parameterstore']",
        ),
      ).rejects.toThrow(
        expect.objectContaining({
          code: 'CLOUD_EXTENSIONS_NO_MATCHING_RELEASE',
          message:
            "Cloud Extensions lists no release of aws:parameterstore that matches version 1.2.x. Set provider.cloudExtensions['aws:parameterstore'].version to a released version or a range that includes one.",
        }),
      )
    })

    it('stops when AWS has no extension with that ID', async () => {
      const provider = createProvider({
        listError: noMatchingVersion('aws:parameterstor'),
        getError: resourceNotFound(
          'GET_EXTENSION',
          'Extension',
          'aws:parameterstor',
        ),
      })
      const { checkVersion } = createApprovalsResolver(provider)

      await expect(
        checkVersion(
          'aws:parameterstor',
          '1.x.x',
          "provider.cloudExtensions['aws:parameterstor']",
        ),
      ).rejects.toThrow(
        expect.objectContaining({
          code: 'CLOUD_EXTENSIONS_UNKNOWN_EXTENSION',
          message:
            'Cloud Extensions lists no extension aws:parameterstor in us-east-1. Check the extension ID in provider.cloudExtensions[\'aws:parameterstor\']: "aws cloudextensions list-extensions" lists the available ones.',
        }),
      )
    })

    const awsError = (code, statusCode) =>
      Object.assign(new AwsRequestError(code, `AWS_${code}`), {
        providerError: { code, statusCode },
      })

    it.each([
      ['access is denied', awsError('AccessDeniedException', 403)],
      ['the request is throttled', awsError('ThrottlingException', 400)],
      ['AWS answers with a 5xx', awsError('InternalServerException', 500)],
      ['the request has no AWS error code', new Error('socket hang up')],
    ])('skips the check when %s', async (_, listError) => {
      const provider = createProvider({ listError, extension: {} })
      const { checkVersion } = createApprovalsResolver(provider)

      await expect(
        checkVersion('aws:parameterstore', '1.x.x'),
      ).resolves.toBeUndefined()
    })

    it('skips the check when the extension check is refused', async () => {
      const provider = createProvider({
        listError: noMatchingVersion('aws:parameterstore'),
        getError: accessDenied(),
      })
      const { checkVersion } = createApprovalsResolver(provider)

      await expect(
        checkVersion('aws:parameterstore', '1.2'),
      ).resolves.toBeUndefined()
    })

    it('keeps the error for approvals read with the same version', async () => {
      const listError = accessDenied()
      const provider = createProvider({ listError, extension: {} })
      const { checkVersion, getRequiredApprovals } =
        createApprovalsResolver(provider)

      await checkVersion('aws:parameterstore', '1.x.x')
      await expect(
        getRequiredApprovals('aws:parameterstore', '1.x.x'),
      ).rejects.toBe(listError)
    })
  })
})
