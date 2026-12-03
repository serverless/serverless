import {
  getResolvedCloudExtensions,
  resolveCloudExtensions,
} from '../../../../../../lib/plugins/aws/cloud-extensions/resolve.js'

const parameterStoreRole = {
  statements: [
    {
      Effect: 'Allow',
      Action: ['ssm:GetParameter', 'ssm:GetParameters'],
      Resource: 'arn:aws:ssm:us-east-1:123456789012:parameter/myapp/*',
    },
  ],
}

const secretsManagerRole = {
  statements: [
    {
      Effect: 'Allow',
      Action: 'secretsmanager:GetSecretValue',
      Resource:
        'arn:aws:secretsmanager:us-east-1:123456789012:secret:billing/*',
    },
  ],
}

// A serverless.yml that uses every merge rule: five functions, three profiles
const everyRuleExample = () => ({
  service: 'myapp',
  stage: 'dev',
  provider: {
    name: 'aws',
    runtime: 'python3.12',
    cloudExtensions: {
      'aws:parameterstore': {
        version: '1.x.x',
        iam: { role: parameterStoreRole },
      },
    },
  },
  functions: {
    api: { handler: 'api.handler' },
    billing: {
      handler: 'billing.handler',
      cloudExtensions: {
        'aws:secretsmanager': {
          approve: ['secretsmanager'],
          settings: { security: { ssrfToken: 'token-value' } },
          iam: { role: secretsManagerRole },
        },
      },
    },
    legacy: {
      handler: 'legacy.handler',
      cloudExtensions: { 'aws:parameterstore': { version: '1.0.0' } },
    },
    report: {
      handler: 'report.handler',
      cloudExtensions: { profile: 'platform-shared' },
    },
    nightly: { handler: 'nightly.handler', cloudExtensions: false },
  },
})

// A service with one provider-level extension and the given functions
const withProvider = (functions, providerExtras = {}) => ({
  service: 'myapp',
  stage: 'dev',
  provider: {
    name: 'aws',
    cloudExtensions: { 'aws:parameterstore': {} },
    ...providerExtras,
  },
  functions,
})

const createdProfileName = (attachment) =>
  attachment.mode === 'created' ? attachment.profile.name : undefined

describe('test/unit/lib/plugins/aws/cloud-extensions/resolve.test.js', () => {
  describe('the five-function example', () => {
    it('creates three profiles and attaches one existing profile', () => {
      const { attachments, profiles } =
        resolveCloudExtensions(everyRuleExample())

      expect(profiles).toEqual([
        {
          key: '$provider',
          name: 'myapp-dev',
          ownerFunction: null,
          functions: ['api'],
          extensions: {
            'aws:parameterstore': {
              version: '1.x.x',
              iam: { role: parameterStoreRole },
            },
          },
        },
        {
          key: 'billing',
          name: 'myapp-dev-billing',
          ownerFunction: 'billing',
          functions: ['billing'],
          extensions: {
            'aws:parameterstore': {
              version: '1.x.x',
              iam: { role: parameterStoreRole },
            },
            'aws:secretsmanager': {
              approve: ['secretsmanager'],
              settings: { security: { ssrfToken: 'token-value' } },
              iam: { role: secretsManagerRole },
            },
          },
        },
        {
          key: 'legacy',
          name: 'myapp-dev-legacy',
          ownerFunction: 'legacy',
          functions: ['legacy'],
          extensions: {
            'aws:parameterstore': {
              version: '1.0.0',
              iam: { role: parameterStoreRole },
            },
          },
        },
      ])

      expect([...attachments.keys()].sort()).toEqual([
        'api',
        'billing',
        'legacy',
        'report',
      ])
      expect(attachments.get('api')).toEqual({
        mode: 'created',
        profile: profiles[0],
      })
      expect(attachments.get('api').profile).toBe(profiles[0])
      expect(attachments.get('billing').profile).toBe(profiles[1])
      expect(attachments.get('legacy').profile).toBe(profiles[2])
      expect(attachments.get('report')).toEqual({
        mode: 'attached',
        profileName: 'platform-shared',
      })
      expect(attachments.has('nightly')).toBe(false)
    })

    it('sorts extension IDs in each profile', () => {
      const { profiles } = resolveCloudExtensions(everyRuleExample())
      for (const profile of profiles) {
        const ids = Object.keys(profile.extensions)
        expect(ids).toEqual([...ids].sort())
      }
    })

    it('leaves the configuration as it was', () => {
      const config = everyRuleExample()
      const before = JSON.parse(JSON.stringify(config))
      const { profiles } = resolveCloudExtensions(config)

      expect(config).toEqual(before)
      profiles[0].extensions['aws:parameterstore'].version = '9.9.9'
      expect(
        config.provider.cloudExtensions['aws:parameterstore'].version,
      ).toBe('1.x.x')
    })
  })

  describe('merge', () => {
    it('applies the provider set to every function', () => {
      const { attachments, profiles } = resolveCloudExtensions(
        withProvider({ a: {}, b: {} }),
      )
      expect(profiles).toHaveLength(1)
      expect(profiles[0]).toMatchObject({
        key: '$provider',
        name: 'myapp-dev',
        ownerFunction: null,
        functions: ['a', 'b'],
      })
      expect(createdProfileName(attachments.get('a'))).toBe('myapp-dev')
      expect(createdProfileName(attachments.get('b'))).toBe('myapp-dev')
    })

    it('replaces each field the function sets and inherits the rest', () => {
      const { profiles } = resolveCloudExtensions({
        service: 'myapp',
        stage: 'dev',
        provider: {
          cloudExtensions: {
            'aws:appconfig': {
              version: '1.x.x',
              approve: ['appConfigRead'],
              settings: { prefetchList: [{ application: 'app' }], ttl: 30 },
              iam: { role: parameterStoreRole },
            },
          },
        },
        functions: {
          fn: {
            cloudExtensions: {
              'aws:appconfig': {
                approve: ['appConfigRead', 'appConfigFlags'],
                settings: { ttl: 60 },
              },
            },
          },
        },
      })

      expect(profiles).toHaveLength(1)
      expect(profiles[0].extensions).toEqual({
        'aws:appconfig': {
          version: '1.x.x',
          approve: ['appConfigRead', 'appConfigFlags'],
          // settings replace the provider's settings as a whole
          settings: { ttl: 60 },
          iam: { role: parameterStoreRole },
        },
      })
    })

    it('adds an extension the provider does not list', () => {
      const { profiles } = resolveCloudExtensions(
        withProvider({ fn: { cloudExtensions: { 'aws:appconfig': {} } } }),
      )
      expect(profiles[0].extensions).toEqual({
        'aws:appconfig': {},
        'aws:parameterstore': {},
      })
    })

    it('drops one extension set to false', () => {
      const { profiles } = resolveCloudExtensions({
        service: 'myapp',
        stage: 'dev',
        provider: {
          cloudExtensions: {
            'aws:parameterstore': {},
            'aws:secretsmanager': {},
          },
        },
        functions: {
          fn: { cloudExtensions: { 'aws:secretsmanager': false } },
        },
      })
      expect(profiles).toEqual([
        expect.objectContaining({
          key: 'fn',
          name: 'myapp-dev-fn',
          extensions: { 'aws:parameterstore': {} },
        }),
      ])
    })

    it('gives no entry to a function whose every extension is set to false', () => {
      const { attachments, profiles } = resolveCloudExtensions(
        withProvider({
          fn: { cloudExtensions: { 'aws:parameterstore': false } },
          other: {},
        }),
      )
      expect(attachments.has('fn')).toBe(false)
      expect(profiles.map((profile) => profile.functions)).toEqual([['other']])
    })

    it('gives no entry to a function with cloudExtensions: false', () => {
      const { attachments } = resolveCloudExtensions(
        withProvider({ fn: { cloudExtensions: false }, other: {} }),
      )
      expect(attachments.has('fn')).toBe(false)
      expect(attachments.has('other')).toBe(true)
    })

    it('attaches the profile a function names instead of its set', () => {
      const { attachments, profiles } = resolveCloudExtensions(
        withProvider({ fn: { cloudExtensions: { profile: 'shared' } } }),
      )
      expect(attachments.get('fn')).toEqual({
        mode: 'attached',
        profileName: 'shared',
      })
      expect(profiles).toEqual([])
    })

    it('passes a profile Id or a CloudFormation intrinsic through as profileName', () => {
      const importValue = { 'Fn::ImportValue': 'shared-profile-id' }
      const { attachments } = resolveCloudExtensions(
        withProvider({
          byId: { cloudExtensions: { profile: 'a1b2c3d4e5f6a7b8c9d0' } },
          byImport: { cloudExtensions: { profile: importValue } },
        }),
      )
      expect(attachments.get('byId').profileName).toBe('a1b2c3d4e5f6a7b8c9d0')
      expect(attachments.get('byImport').profileName).toEqual(importValue)
    })

    it('passes version through as written', () => {
      const { profiles } = resolveCloudExtensions({
        service: 'myapp',
        stage: 'dev',
        provider: {},
        functions: {
          fn: { cloudExtensions: { 'aws:parameterstore': { version: '1.*' } } },
        },
      })
      expect(profiles[0].extensions['aws:parameterstore'].version).toBe('1.*')
    })
  })

  describe('provider profile', () => {
    it('attaches every function unless it opts out or names its own profile', () => {
      const { attachments, profiles } = resolveCloudExtensions({
        service: 'myapp',
        stage: 'dev',
        provider: { cloudExtensions: { profile: 'platform-shared' } },
        functions: {
          a: {},
          b: { cloudExtensions: {} },
          off: { cloudExtensions: false },
          own: { cloudExtensions: { profile: 'other-profile' } },
        },
      })
      expect(profiles).toEqual([])
      expect(attachments.get('a')).toEqual({
        mode: 'attached',
        profileName: 'platform-shared',
      })
      expect(attachments.get('b')).toEqual({
        mode: 'attached',
        profileName: 'platform-shared',
      })
      expect(attachments.has('off')).toBe(false)
      expect(attachments.get('own')).toEqual({
        mode: 'attached',
        profileName: 'other-profile',
      })
    })

    it('rejects a function that lists extension IDs', () => {
      expect(() =>
        resolveCloudExtensions({
          service: 'myapp',
          stage: 'dev',
          provider: { cloudExtensions: { profile: 'platform-shared' } },
          functions: {
            billing: { cloudExtensions: { 'aws:secretsmanager': {} } },
          },
        }),
      ).toThrow(
        expect.objectContaining({
          code: 'CLOUD_EXTENSIONS_ATTACHED_PROFILE_EXTENDED',
          message:
            "functions.billing.cloudExtensions lists extensions, but provider.cloudExtensions attaches the existing profile platform-shared, which the Framework can't extend. Attach another profile with functions.billing.cloudExtensions.profile, or list the extensions at provider level instead of profile.",
        }),
      )
    })

    it('shows an intrinsic provider profile as JSON in that error', () => {
      expect(() =>
        resolveCloudExtensions({
          service: 'myapp',
          stage: 'dev',
          provider: {
            cloudExtensions: {
              profile: { 'Fn::ImportValue': 'shared-profile' },
            },
          },
          functions: {
            billing: { cloudExtensions: { 'aws:secretsmanager': {} } },
          },
        }),
      ).toThrow(
        expect.objectContaining({
          code: 'CLOUD_EXTENSIONS_ATTACHED_PROFILE_EXTENDED',
          message:
            'functions.billing.cloudExtensions lists extensions, but provider.cloudExtensions attaches the existing profile {"Fn::ImportValue":"shared-profile"}, which the Framework can\'t extend. Attach another profile with functions.billing.cloudExtensions.profile, or list the extensions at provider level instead of profile.',
        }),
      )
    })

    it('rejects a function that sets an extension ID to false', () => {
      expect(() =>
        resolveCloudExtensions({
          service: 'myapp',
          stage: 'dev',
          provider: { cloudExtensions: { profile: 'platform-shared' } },
          functions: {
            fn: { cloudExtensions: { 'aws:parameterstore': false } },
          },
        }),
      ).toThrow(
        "functions.fn.cloudExtensions lists extensions, but provider.cloudExtensions attaches the existing profile platform-shared, which the Framework can't extend.",
      )
    })
  })

  describe('profile beside extension IDs', () => {
    it('rejects it at provider level', () => {
      expect(() =>
        resolveCloudExtensions({
          service: 'myapp',
          stage: 'dev',
          provider: {
            cloudExtensions: {
              profile: 'platform-shared',
              'aws:parameterstore': {},
            },
          },
          functions: { fn: {} },
        }),
      ).toThrow(
        expect.objectContaining({
          code: 'CLOUD_EXTENSIONS_PROFILE_WITH_EXTENSIONS',
          message:
            'provider.cloudExtensions sets profile and extensions together. Use profile to attach a profile that already exists, or list extensions to have the Framework create one.',
        }),
      )
    })

    it('rejects it at function level', () => {
      expect(() =>
        resolveCloudExtensions({
          service: 'myapp',
          stage: 'dev',
          provider: {},
          functions: {
            fn: {
              cloudExtensions: {
                profile: 'platform-shared',
                'aws:parameterstore': false,
              },
            },
          },
        }),
      ).toThrow(
        expect.objectContaining({
          code: 'CLOUD_EXTENSIONS_PROFILE_WITH_EXTENSIONS',
          message:
            'functions.fn.cloudExtensions sets profile and extensions together. Use profile to attach a profile that already exists, or list extensions to have the Framework create one.',
        }),
      )
    })
  })

  describe('Lambda@Edge functions', () => {
    const edgeEvents = [{ cloudFront: { eventType: 'viewer-request' } }]

    it("doesn't apply the provider's extensions to a function with a cloudFront event", () => {
      const { attachments, profiles } = resolveCloudExtensions(
        withProvider({
          api: {},
          edge: { events: edgeEvents },
        }),
      )

      expect([...attachments.keys()]).toEqual(['api'])
      expect(profiles.map(({ functions }) => functions)).toEqual([['api']])
    })

    it("doesn't attach the provider's existing profile to it", () => {
      const { attachments } = resolveCloudExtensions({
        service: 'myapp',
        stage: 'dev',
        provider: { cloudExtensions: { profile: 'platform-shared' } },
        functions: { edge: { events: [{ http: 'GET /' }, ...edgeEvents] } },
      })

      expect(attachments.size).toBe(0)
    })

    it('accepts cloudExtensions: false on it', () => {
      const { attachments } = resolveCloudExtensions(
        withProvider({ edge: { events: edgeEvents, cloudExtensions: false } }),
      )

      expect(attachments.size).toBe(0)
    })

    it.each([
      ['extensions', { 'aws:parameterstore': {} }],
      ['a profile', { profile: 'platform-shared' }],
    ])('rejects function-level %s on it', (_, cloudExtensions) => {
      expect(() =>
        resolveCloudExtensions({
          service: 'myapp',
          stage: 'dev',
          provider: {},
          functions: { edge: { events: edgeEvents, cloudExtensions } },
        }),
      ).toThrow(
        expect.objectContaining({
          code: 'CLOUD_EXTENSIONS_LAMBDA_EDGE',
          message:
            'functions.edge runs on Lambda@Edge, which takes no layers or environment variables. Remove functions.edge.cloudExtensions, or move the code to a function without a cloudFront event.',
        }),
      )
    })
  })

  describe('profiles shared by set', () => {
    it('shares one profile between functions with the same set, owned by the alphabetically first', () => {
      const secrets = { 'aws:secretsmanager': { approve: ['secretsmanager'] } }
      const { attachments, profiles } = resolveCloudExtensions(
        withProvider({
          zeta: { cloudExtensions: secrets },
          api: {},
          beta: { cloudExtensions: secrets },
        }),
      )
      expect(
        profiles.map(({ key, name, ownerFunction, functions }) => ({
          key,
          name,
          ownerFunction,
          functions,
        })),
      ).toEqual([
        {
          key: '$provider',
          name: 'myapp-dev',
          ownerFunction: null,
          functions: ['api'],
        },
        {
          key: 'beta',
          name: 'myapp-dev-beta',
          ownerFunction: 'beta',
          functions: ['beta', 'zeta'],
        },
      ])
      expect(attachments.get('zeta').profile).toBe(profiles[1])
      expect(attachments.get('beta').profile).toBe(profiles[1])
    })

    it('treats a set written out like the provider set, keys in any order, as the provider set', () => {
      const { attachments, profiles } = resolveCloudExtensions({
        service: 'myapp',
        stage: 'dev',
        provider: {
          cloudExtensions: {
            'aws:parameterstore': {
              version: '1.x.x',
              settings: { cache: { ttl: 30, size: 10 } },
            },
          },
        },
        functions: {
          inherits: {},
          writesItOut: {
            cloudExtensions: {
              'aws:parameterstore': {
                settings: { cache: { size: 10, ttl: 30 } },
                version: '1.x.x',
              },
            },
          },
        },
      })
      expect(profiles).toHaveLength(1)
      expect(profiles[0]).toMatchObject({
        key: '$provider',
        functions: ['inherits', 'writesItOut'],
      })
      expect(attachments.get('writesItOut').profile).toBe(profiles[0])
    })

    it('keys every set by its owner function when no provider set exists', () => {
      const { profiles } = resolveCloudExtensions({
        service: 'myapp',
        stage: 'dev',
        provider: {},
        functions: {
          b: { cloudExtensions: { 'aws:parameterstore': {} } },
          a: { cloudExtensions: { 'aws:secretsmanager': {} } },
        },
      })
      expect(
        profiles.map(({ key, name, ownerFunction }) => ({
          key,
          name,
          ownerFunction,
        })),
      ).toEqual([
        { key: 'a', name: 'myapp-dev-a', ownerFunction: 'a' },
        { key: 'b', name: 'myapp-dev-b', ownerFunction: 'b' },
      ])
    })

    it('normalizes profile names', () => {
      const { profiles } = resolveCloudExtensions({
        service: 'My_App',
        stage: 'dev',
        provider: { cloudExtensions: { 'aws:parameterstore': {} } },
        functions: {
          api: {},
          Billing_Handler: { cloudExtensions: { 'aws:secretsmanager': {} } },
        },
      })
      expect(profiles.map((profile) => profile.name)).toEqual([
        'my-app-dev',
        'my-app-dev-billing-handler',
      ])
    })

    it('shares one profile between sets that list the same approvals in another order', () => {
      const { profiles } = resolveCloudExtensions({
        service: 'myapp',
        stage: 'dev',
        provider: {},
        functions: {
          b: {
            cloudExtensions: {
              'aws:appconfig': { approve: ['appConfigRead', 'appConfigFlags'] },
            },
          },
          a: {
            cloudExtensions: {
              'aws:appconfig': { approve: ['appConfigFlags', 'appConfigRead'] },
            },
          },
        },
      })
      expect(profiles).toHaveLength(1)
      expect(profiles[0]).toMatchObject({ key: 'a', functions: ['a', 'b'] })
      // The list as the owner function wrote it
      expect(profiles[0].extensions['aws:appconfig'].approve).toEqual([
        'appConfigFlags',
        'appConfigRead',
      ])
    })

    it('gives a profile whose name another owner takes a name hashed from its owner function', () => {
      const { attachments, profiles } = resolveCloudExtensions(
        withProvider({
          a_b: { cloudExtensions: { 'aws:secretsmanager': {} } },
          'a-b': { cloudExtensions: { 'aws:appconfig': {} } },
        }),
      )
      expect(profiles.map(({ key, name }) => ({ key, name }))).toEqual([
        // a-b sorts before a_b, so it keeps the name
        { key: 'a-b', name: 'myapp-dev-a-b' },
        // md5('a_b') starts with dbf08e
        { key: 'a_b', name: 'myapp-dev-a-b-dbf08e' },
      ])
      expect(attachments.get('a_b').profile.name).toBe('myapp-dev-a-b-dbf08e')
    })

    it('keeps the provider profile name when an owner function name normalizes to nothing', () => {
      const { profiles } = resolveCloudExtensions(
        withProvider({
          api: {},
          _: { cloudExtensions: { 'aws:secretsmanager': {} } },
        }),
      )
      expect(profiles.map(({ key, name }) => ({ key, name }))).toEqual([
        { key: '$provider', name: 'myapp-dev' },
        // md5('_') starts with b14a7b
        { key: '_', name: 'myapp-dev-b14a7b' },
      ])
    })

    it('cuts a clashing name to 25 characters before the hash', () => {
      const { profiles } = resolveCloudExtensions({
        service: 'a-very-long-service-name',
        stage: 'dev',
        provider: {},
        functions: {
          x_y: { cloudExtensions: { 'aws:secretsmanager': {} } },
          'x-y': { cloudExtensions: { 'aws:appconfig': {} } },
        },
      })
      expect(profiles.map((profile) => profile.name)).toEqual([
        'avery-long-service-name-dev-x-y',
        // md5('x_y') starts with 52102d
        'avery-long-service-name-d-52102d',
      ])
    })

    it('keys the provider set apart from a function named provider', () => {
      const { profiles } = resolveCloudExtensions(
        withProvider({
          api: {},
          provider: { cloudExtensions: { 'aws:secretsmanager': {} } },
        }),
      )
      expect(
        profiles.map(({ key, name, ownerFunction }) => ({
          key,
          name,
          ownerFunction,
        })),
      ).toEqual([
        { key: '$provider', name: 'myapp-dev', ownerFunction: null },
        {
          key: 'provider',
          name: 'myapp-dev-provider',
          ownerFunction: 'provider',
        },
      ])
    })
  })

  describe('empty sets', () => {
    it('treats a function-level {} as inheriting the provider set', () => {
      const { attachments, profiles } = resolveCloudExtensions(
        withProvider({ fn: { cloudExtensions: {} } }),
      )
      expect(profiles).toHaveLength(1)
      expect(attachments.get('fn').profile).toBe(profiles[0])
      expect(profiles[0].key).toBe('$provider')
    })

    it('makes no provider profile for a provider-level {}', () => {
      const { attachments, profiles } = resolveCloudExtensions({
        service: 'myapp',
        stage: 'dev',
        provider: { cloudExtensions: {} },
        functions: {
          plain: {},
          withOwn: { cloudExtensions: { 'aws:parameterstore': {} } },
        },
      })
      expect(attachments.has('plain')).toBe(false)
      expect(profiles).toEqual([
        expect.objectContaining({ key: 'withOwn', name: 'myapp-dev-withown' }),
      ])
    })

    it('gives no entry when both levels are {}', () => {
      const { attachments, profiles } = resolveCloudExtensions({
        service: 'myapp',
        stage: 'dev',
        provider: { cloudExtensions: {} },
        functions: { fn: { cloudExtensions: {} } },
      })
      expect(attachments.size).toBe(0)
      expect(profiles).toEqual([])
    })
  })

  describe('version written as a number', () => {
    it.each([
      [
        'provider',
        { cloudExtensions: { 'aws:parameterstore': { version: 1.1 } } },
        {},
        "provider.cloudExtensions['aws:parameterstore'].version must be a string. Quote the version as you wrote it, such as version: '1.10'.",
      ],
      [
        'function',
        {},
        {
          billing: {
            cloudExtensions: { 'aws:secretsmanager': { version: 2 } },
          },
        },
        "functions.billing.cloudExtensions['aws:secretsmanager'].version must be a string. Quote the version as you wrote it, such as version: '1.10'.",
      ],
    ])(
      'stops at %s level, naming the path',
      (_, provider, functions, message) => {
        expect(() =>
          resolveCloudExtensions({
            service: 'myapp',
            stage: 'dev',
            provider,
            functions: { api: {}, ...functions },
          }),
        ).toThrow(
          expect.objectContaining({
            code: 'CLOUD_EXTENSIONS_INVALID_VERSION',
            message,
          }),
        )
      },
    )

    it.each([[true], [['1.x.x']]])(
      'stops for a version that is neither a string nor a number (%j)',
      (version) => {
        expect(() =>
          resolveCloudExtensions({
            service: 'myapp',
            stage: 'dev',
            provider: {
              cloudExtensions: { 'aws:parameterstore': { version } },
            },
            functions: { api: {} },
          }),
        ).toThrow(
          expect.objectContaining({
            code: 'CLOUD_EXTENSIONS_INVALID_VERSION',
            message:
              "provider.cloudExtensions['aws:parameterstore'].version must be a string, such as '1.x.x' or '1.2.3'.",
          }),
        )
      },
    )

    it.each([[1.1], [1], [10]])(
      'never offers the number YAML read (%j) as the version to write',
      (version) => {
        let error
        try {
          resolveCloudExtensions({
            service: 'myapp',
            stage: 'dev',
            provider: {
              cloudExtensions: { 'aws:parameterstore': { version } },
            },
            functions: { api: {} },
          })
        } catch (caught) {
          error = caught
        }
        expect(error.message).not.toContain(`'${version}'`)
      },
    )

    it('checks an extension no function uses', () => {
      expect(() =>
        resolveCloudExtensions({
          service: 'myapp',
          stage: 'dev',
          provider: {
            cloudExtensions: { 'aws:parameterstore': { version: 1 } },
          },
          functions: { api: { cloudExtensions: false } },
        }),
      ).toThrow(
        expect.objectContaining({ code: 'CLOUD_EXTENSIONS_INVALID_VERSION' }),
      )
    })

    it('leaves a version set with a CloudFormation intrinsic to CloudFormation', () => {
      const version = { Ref: 'ExtensionVersion' }
      const { profiles } = resolveCloudExtensions({
        service: 'myapp',
        stage: 'dev',
        provider: { cloudExtensions: { 'aws:parameterstore': { version } } },
        functions: { api: {} },
      })
      expect(profiles[0].extensions['aws:parameterstore'].version).toEqual(
        version,
      )
    })
  })

  describe('an extension ID with an empty value', () => {
    it('uses the default settings at provider level', () => {
      const { profiles } = resolveCloudExtensions({
        service: 'myapp',
        stage: 'dev',
        provider: { cloudExtensions: { 'aws:parameterstore': null } },
        functions: { api: {} },
      })
      expect(profiles).toEqual([
        expect.objectContaining({
          key: '$provider',
          functions: ['api'],
          extensions: { 'aws:parameterstore': {} },
        }),
      ])
    })

    it('adds the extension with the default settings at function level', () => {
      const { attachments, profiles } = resolveCloudExtensions({
        service: 'myapp',
        stage: 'dev',
        provider: {},
        functions: {
          api: { cloudExtensions: { 'aws:parameterstore': null } },
        },
      })
      expect(profiles).toEqual([
        expect.objectContaining({
          key: 'api',
          extensions: { 'aws:parameterstore': {} },
        }),
      ])
      expect(createdProfileName(attachments.get('api'))).toBe('myapp-dev-api')
    })

    it('inherits the provider fields at function level, as {} does', () => {
      const provider = {
        cloudExtensions: { 'aws:parameterstore': { version: '1.x.x' } },
      }
      const { attachments, profiles } = resolveCloudExtensions({
        service: 'myapp',
        stage: 'dev',
        provider,
        functions: {
          api: {},
          other: { cloudExtensions: { 'aws:parameterstore': null } },
        },
      })
      expect(profiles).toHaveLength(1)
      expect(attachments.get('other').profile).toBe(profiles[0])
      expect(profiles[0].extensions).toEqual({
        'aws:parameterstore': { version: '1.x.x' },
      })
    })
  })

  describe('keys that are not extension IDs', () => {
    it.each([
      [
        'provider',
        { cloudExtensions: { 'aws:parameterstore': {}, iam: { role: {} } } },
        {},
        'provider.cloudExtensions.iam is not an extension ID. Extension IDs contain a colon, such as aws:parameterstore, and profile is the only other key. Check the indentation of provider.cloudExtensions.',
      ],
      [
        'function',
        {},
        { api: { cloudExtensions: { parameterstore: {} } } },
        'functions.api.cloudExtensions.parameterstore is not an extension ID. Extension IDs contain a colon, such as aws:parameterstore, and profile is the only other key. Check the indentation of functions.api.cloudExtensions.',
      ],
    ])(
      'stop at %s level, naming the path',
      (_, provider, functions, message) => {
        expect(() =>
          resolveCloudExtensions({
            service: 'myapp',
            stage: 'dev',
            provider,
            functions: { other: {}, ...functions },
          }),
        ).toThrow(
          expect.objectContaining({
            code: 'CLOUD_EXTENSIONS_UNKNOWN_KEY',
            message,
          }),
        )
      },
    )

    it('stop whatever their value', () => {
      for (const value of [false, null, 'on', 1]) {
        expect(() =>
          resolveCloudExtensions(
            withProvider({ api: { cloudExtensions: { version: value } } }),
          ),
        ).toThrow(
          expect.objectContaining({ code: 'CLOUD_EXTENSIONS_UNKNOWN_KEY' }),
        )
      }
    })

    it('accept profile at either level', () => {
      expect(() =>
        resolveCloudExtensions({
          service: 'myapp',
          stage: 'dev',
          provider: { cloudExtensions: { profile: 'platform-shared' } },
          functions: {
            api: {},
            own: { cloudExtensions: { profile: 'other-shared' } },
          },
        }),
      ).not.toThrow()
    })
  })

  describe('absent and unreadable values', () => {
    it('treats null cloudExtensions at either level as absent', () => {
      expect(
        resolveCloudExtensions({
          service: 'myapp',
          stage: 'dev',
          provider: { cloudExtensions: null },
          functions: { fn: { cloudExtensions: null } },
        }),
      ).toEqual({ attachments: new Map(), profiles: [] })

      const { attachments } = resolveCloudExtensions(
        withProvider({ fn: { cloudExtensions: null } }),
      )
      expect(createdProfileName(attachments.get('fn'))).toBe('myapp-dev')
    })

    it('treats a null profile value as absent', () => {
      const { attachments } = resolveCloudExtensions(
        withProvider({ b: { cloudExtensions: { profile: null } } }),
      )
      expect(attachments.get('b').mode).toBe('created')
    })

    it('skips a profile that is neither a name nor an intrinsic', () => {
      for (const profile of [false, 42, '', ['shared']]) {
        // At function level: the function keeps the provider set
        const functionLevel = resolveCloudExtensions(
          withProvider({ fn: { cloudExtensions: { profile } } }),
        )
        expect(functionLevel.attachments.get('fn')).toEqual({
          mode: 'created',
          profile: functionLevel.profiles[0],
        })

        // At provider level: no profile to attach, and the provider's
        // extensions beside it apply
        const providerLevel = resolveCloudExtensions({
          service: 'myapp',
          stage: 'dev',
          provider: {
            cloudExtensions: { profile, 'aws:parameterstore': {} },
          },
          functions: { fn: {} },
        })
        expect(providerLevel.attachments.get('fn').mode).toBe('created')
        expect(providerLevel.profiles[0].name).toBe('myapp-dev')
      }
    })

    it('skips unreadable shapes without throwing', () => {
      const { attachments, profiles } = resolveCloudExtensions(
        withProvider({
          number: { cloudExtensions: 42 },
          list: { cloudExtensions: ['aws:parameterstore'] },
          text: { cloudExtensions: 'yes' },
          badEntry: { cloudExtensions: { 'aws:appconfig': 'on' } },
        }),
      )
      expect(profiles).toHaveLength(1)
      expect(profiles[0].functions).toEqual([
        'badEntry',
        'list',
        'number',
        'text',
      ])

      expect(
        resolveCloudExtensions({
          service: 'myapp',
          stage: 'dev',
          provider: { cloudExtensions: 'yes' },
          functions: { fn: {} },
        }),
      ).toEqual({ attachments: new Map(), profiles: [] })
      expect(attachments.size).toBe(4)
    })

    it('resolves a service without functions', () => {
      expect(
        resolveCloudExtensions({
          service: 'myapp',
          stage: 'dev',
          provider: { cloudExtensions: { 'aws:parameterstore': {} } },
          functions: undefined,
        }),
      ).toEqual({ attachments: new Map(), profiles: [] })
    })
  })

  describe('AWS_CLOUDEXTENSIONS_PROFILE set by the user', () => {
    it('accepts a function value equal to the profile name', () => {
      const { attachments } = resolveCloudExtensions(
        withProvider({
          fn: { environment: { AWS_CLOUDEXTENSIONS_PROFILE: 'myapp-dev' } },
        }),
      )
      expect(attachments.has('fn')).toBe(true)
    })

    it('rejects a function value naming another profile', () => {
      expect(() =>
        resolveCloudExtensions(
          withProvider({
            fn: { environment: { AWS_CLOUDEXTENSIONS_PROFILE: 'other' } },
          }),
        ),
      ).toThrow(
        expect.objectContaining({
          code: 'CLOUD_EXTENSIONS_PROFILE_VARIABLE_MISMATCH',
          message:
            'functions.fn.environment.AWS_CLOUDEXTENSIONS_PROFILE names other, but cloudExtensions attaches myapp-dev. Remove the variable, or attach other with cloudExtensions.profile: other.',
        }),
      )
    })

    it('rejects a provider value naming another profile than the function attaches', () => {
      expect(() =>
        resolveCloudExtensions(
          withProvider(
            {
              api: {},
              billing: {
                cloudExtensions: { 'aws:secretsmanager': {} },
              },
            },
            { environment: { AWS_CLOUDEXTENSIONS_PROFILE: 'myapp-dev' } },
          ),
        ),
      ).toThrow(
        expect.objectContaining({
          code: 'CLOUD_EXTENSIONS_PROFILE_VARIABLE_MISMATCH',
          message:
            'provider.environment.AWS_CLOUDEXTENSIONS_PROFILE names myapp-dev, but functions.billing.cloudExtensions attaches myapp-dev-billing. Remove the variable, or attach myapp-dev with cloudExtensions.profile: myapp-dev.',
        }),
      )
    })

    it('compares the function value over the provider value', () => {
      const { attachments } = resolveCloudExtensions(
        withProvider(
          {
            fn: { environment: { AWS_CLOUDEXTENSIONS_PROFILE: 'myapp-dev' } },
          },
          { environment: { AWS_CLOUDEXTENSIONS_PROFILE: 'other' } },
        ),
      )
      expect(attachments.has('fn')).toBe(true)
    })

    it('compares against an attached profile name', () => {
      expect(() =>
        resolveCloudExtensions({
          service: 'myapp',
          stage: 'dev',
          provider: {},
          functions: {
            fn: {
              cloudExtensions: { profile: 'platform-shared' },
              environment: { AWS_CLOUDEXTENSIONS_PROFILE: 'platform-other' },
            },
          },
        }),
      ).toThrow(
        'functions.fn.environment.AWS_CLOUDEXTENSIONS_PROFILE names platform-other, but cloudExtensions attaches platform-shared.',
      )
    })

    it('does not compare an intrinsic value', () => {
      const { attachments } = resolveCloudExtensions(
        withProvider({
          fn: {
            environment: {
              AWS_CLOUDEXTENSIONS_PROFILE: {
                'Fn::ImportValue': 'shared-profile',
              },
            },
          },
          attachedByImport: {
            cloudExtensions: {
              profile: { 'Fn::ImportValue': 'shared-profile' },
            },
            environment: { AWS_CLOUDEXTENSIONS_PROFILE: 'platform-shared' },
          },
        }),
      )
      expect(attachments.has('fn')).toBe(true)
      expect(attachments.has('attachedByImport')).toBe(true)
    })

    it('leaves the variable of a function without extensions alone', () => {
      const { attachments } = resolveCloudExtensions(
        withProvider({
          fn: {
            cloudExtensions: false,
            environment: { AWS_CLOUDEXTENSIONS_PROFILE: 'anything' },
          },
        }),
      )
      expect(attachments.has('fn')).toBe(false)
    })
  })

  describe('getResolvedCloudExtensions', () => {
    const parameterStore = { 'aws:parameterstore': { approve: ['read'] } }
    const serverlessWith = ({ cloudExtensions, functions }) => {
      const provider = { getStage: () => 'dev' }
      return {
        service: {
          getServiceName: () => 'myapp',
          provider: { name: 'aws', cloudExtensions },
          functions,
        },
        getProvider: () => provider,
      }
    }

    it('resolves the service as configured', () => {
      const serverless = serverlessWith({
        cloudExtensions: parameterStore,
        functions: { api: {}, nightly: { cloudExtensions: false } },
      })
      const { attachments, profiles } = getResolvedCloudExtensions(serverless)
      expect([...attachments.keys()]).toEqual(['api'])
      expect(profiles.map(({ name }) => name)).toEqual(['myapp-dev'])
    })

    it('resolves once per serverless instance', () => {
      const serverless = serverlessWith({
        cloudExtensions: parameterStore,
        functions: { api: {} },
      })
      const first = getResolvedCloudExtensions(serverless)
      serverless.service.functions.api.cloudExtensions = false

      expect(getResolvedCloudExtensions(serverless)).toBe(first)
      expect(
        getResolvedCloudExtensions(
          serverlessWith({ cloudExtensions: parameterStore, functions: {} }),
        ),
      ).not.toBe(first)
    })

    it('resolves again on refresh', () => {
      const serverless = serverlessWith({
        cloudExtensions: parameterStore,
        functions: { api: {} },
      })
      const first = getResolvedCloudExtensions(serverless)
      serverless.service.functions.api.cloudExtensions = false

      const refreshed = getResolvedCloudExtensions(serverless, {
        refresh: true,
      })
      expect(refreshed).not.toBe(first)
      expect(refreshed.attachments.size).toBe(0)
      expect(getResolvedCloudExtensions(serverless)).toBe(refreshed)
    })

    it('resolves nothing for a service without cloudExtensions', () => {
      const serverless = {
        service: { provider: {}, functions: { api: {} } },
      }
      const { attachments, profiles } = getResolvedCloudExtensions(serverless)
      expect(attachments.size).toBe(0)
      expect(profiles).toEqual([])
    })
  })
})
