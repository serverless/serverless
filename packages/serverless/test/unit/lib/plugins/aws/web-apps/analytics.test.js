import fs from 'fs'
import os from 'os'
import path from 'path'
import { buildWebAppsAnalytics } from '../../../../../../lib/plugins/aws/web-apps/analytics.js'

const createdDirs = []

// A service directory holding the given files, so the esbuild selection
// rules behind `bundled` and the Python installer checks can see them. A
// string is an empty file; [file, content] writes content.
function serviceDirWith(...files) {
  const dir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'sls-web-apps-analytics-')),
  )
  createdDirs.push(dir)
  for (const spec of files) {
    const [file, content = ''] = Array.isArray(spec) ? spec : [spec]
    fs.mkdirSync(path.join(dir, path.dirname(file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), content)
  }
  return dir
}

const POETRY_PYPROJECT = [
  'pyproject.toml',
  '[build-system]\nrequires = ["poetry-core"]\n',
]

afterAll(() => {
  for (const dir of createdDirs)
    fs.rmSync(dir, { recursive: true, force: true })
})

const throwingGetter = (target, key) =>
  Object.defineProperty(target, key, {
    enumerable: true,
    get() {
      throw new Error('boom')
    },
  })

describe('buildWebAppsAnalytics', () => {
  test('returns {} when the service defines no web apps', () => {
    expect(buildWebAppsAnalytics(undefined)).toEqual({})
    expect(buildWebAppsAnalytics(null)).toEqual({})
    expect(buildWebAppsAnalytics({})).toEqual({})
    expect(buildWebAppsAnalytics({ webApps: {} })).toEqual({})
    expect(buildWebAppsAnalytics({ webApps: 'nope' })).toEqual({})
    expect(buildWebAppsAnalytics({ webApps: [{ entry: 'a.ts' }] })).toEqual({})
  })

  test('reports the config shape of two web apps with fixed keys only', () => {
    const serviceDir = serviceDirWith('src/server.ts', 'admin/server.js')
    const config = {
      service: 'svc',
      provider: {
        name: 'aws',
        domains: [
          {
            name: 'App.Example.com',
            webApp: 'site',
            certificateArn: 'arn:aws:acm:us-east-1:123456789012:certificate/x',
          },
          { name: 'app.example.com', basePath: 'docs', webApp: 'site' },
          { name: 'old.example.com', webApp: 'site', enabled: false },
          'api.example.com',
        ],
      },
      webApps: {
        site: {
          entry: 'src/server.ts',
          timeout: 60,
          logs: { applicationLogLevel: 'info' },
          vpc: { securityGroupIds: ['sg-1'], subnetIds: ['subnet-1'] },
        },
        admin: {
          entry: 'admin/server.js',
          build: false,
          maxConcurrency: 10,
          role: 'arn:aws:iam::123456789012:role/admin',
          kmsKeyArn: { 'Fn::GetAtt': ['Key', 'Arn'] },
          url: { authorizer: 'AWS_IAM', maxEnvironments: 4, rateLimit: 200 },
        },
      },
    }

    const result = buildWebAppsAnalytics(config, serviceDir)

    expect(result).toEqual({
      webApps: {
        count: 2,
        entryKinds: { ts: 1, js: 1 },
        bundled: 1,
        url: { aws_iam: 1, domain: 1 },
        explicit: {
          timeout: 1,
          maxConcurrency: 1,
          maxEnvironments: 1,
          rateLimit: 1,
          logs: 1,
          role: 1,
          vpc: 1,
          kmsKeyArn: 1,
          buildFalse: 1,
        },
        domains: { entries: 2, withCertificateArn: 1 },
      },
    })
    // Never a user-authored string: names, entries, hostnames, ARNs.
    const json = JSON.stringify(result)
    for (const userString of [
      'site',
      'admin',
      'server',
      'example.com',
      'arn:',
    ]) {
      expect(json).not.toContain(userString)
    }
  })

  test('counts a web app without url, or with url: true, as public', () => {
    expect(
      buildWebAppsAnalytics(
        {
          webApps: {
            a: { entry: 'a.js' },
            b: { entry: 'b.mjs', url: true },
            c: { entry: 'c.js', url: { maxEnvironments: 2 } },
          },
        },
        serviceDirWith('a.js', 'b.mjs', 'c.js'),
      ),
    ).toEqual({
      webApps: {
        count: 3,
        entryKinds: { js: 3 },
        url: { public: 3 },
        explicit: { maxEnvironments: 1 },
      },
    })
  })

  test('analytics counts devCommand', () => {
    expect(
      buildWebAppsAnalytics({
        webApps: {
          a: { entry: 'a.js', dev: { command: 'npm run dev' } },
          b: { entry: 'b.js' },
        },
      }).webApps.explicit,
    ).toEqual({ devCommand: 1 })
  })

  test('bundled follows the esbuild selection rules for each web app', () => {
    const serviceDir = serviceDirWith('a.ts', 'b.js', 'c.ts')
    const webApps = {
      a: { entry: 'a.ts' },
      b: { entry: 'b.js', build: 'esbuild' },
      c: { entry: 'c.ts', package: { artifact: 'c.zip' } },
      missing: { entry: 'missing.ts' },
    }
    expect(buildWebAppsAnalytics({ webApps }, serviceDir).webApps.bundled).toBe(
      2,
    )
    expect(
      buildWebAppsAnalytics({ build: { esbuild: false }, webApps }, serviceDir)
        .webApps.bundled,
    ).toBeUndefined()
  })

  test('elasticIp counts web apps whose own vpc turns it on, and the dual-stack ones', () => {
    const vpc = { securityGroupIds: ['sg-1'], subnetIds: ['subnet-1'] }
    const { webApps } = buildWebAppsAnalytics({
      provider: { vpc: { ...vpc, ipv6AllowedForDualStack: true } },
      webApps: {
        a: { entry: 'a.js', vpc: { ...vpc, elasticIp: true } },
        b: {
          entry: 'b.js',
          vpc: { ...vpc, elasticIp: true, ipv6AllowedForDualStack: false },
        },
        c: { entry: 'c.js', vpc: { ...vpc, elasticIp: false } },
        d: { entry: 'd.js' },
      },
    })
    expect(webApps.elasticIp).toEqual({ count: 2, dualStack: 1 })
    expect(webApps.explicit.vpc).toBe(3)
  })

  test('a malformed entry counts toward count and nothing else', () => {
    expect(
      buildWebAppsAnalytics({ webApps: { a: null, b: { entry: 42 } } }),
    ).toEqual({ webApps: { count: 2, url: { public: 1 } } })
  })

  test('returns {} when reading the config throws', () => {
    expect(buildWebAppsAnalytics(throwingGetter({}, 'webApps'))).toEqual({})
    expect(
      buildWebAppsAnalytics({
        webApps: { a: throwingGetter({ entry: 'a.ts' }, 'timeout') },
      }),
    ).toEqual({})
    expect(
      buildWebAppsAnalytics({
        provider: throwingGetter({}, 'domains'),
        webApps: { a: { entry: 'a.ts' } },
      }),
    ).toEqual({})
  })

  describe('Python web apps', () => {
    test('counts a .py entry as py, not js, and adds the python block, omit-empty', () => {
      const serviceDir = serviceDirWith('src/server.ts', 'src/main.py', [
        'requirements.txt',
        'fastapi\n',
      ])
      expect(
        buildWebAppsAnalytics(
          {
            webApps: {
              web: { entry: 'src/server.ts' },
              api: { entry: 'src/main.py:app' },
            },
          },
          serviceDir,
        ),
      ).toEqual({
        webApps: {
          count: 2,
          entryKinds: { ts: 1, py: 1 },
          bundled: 1,
          url: { public: 2 },
          python: { installer: { pip: 1 } },
        },
      })
    })

    test('leaves the python block out without a Python web app', () => {
      expect(
        buildWebAppsAnalytics(
          { webApps: { web: { entry: 'a.js' } } },
          serviceDirWith('a.js', 'requirements.txt'),
        ).webApps,
      ).not.toHaveProperty('python')
    })

    test('detects the installer as the Python packaging does, in the module directory when set', () => {
      const serviceDir = serviceDirWith(
        // service directory: uv wins over requirements.txt
        'uv.lock',
        'requirements.txt',
        // frontsite/: requirements.txt only (the root uv.lock isn't read)
        'frontsite/requirements.txt',
        // poetry/: Poetry wins over a Pipfile and uv.lock
        ['poetry/' + POETRY_PYPROJECT[0], POETRY_PYPROJECT[1]],
        'poetry/Pipfile',
        'poetry/uv.lock',
        // pipenv/: a Pipfile wins over uv.lock
        'pipenv/Pipfile',
        'pipenv/uv.lock',
        // bare/: nothing to install
        'bare/app.py',
        // a pyproject.toml that isn't Poetry's doesn't count
        ['setuptools/pyproject.toml', '[project]\nname = "x"\n'],
      )
      const result = buildWebAppsAnalytics(
        {
          webApps: {
            a: { entry: 'main.py:app' },
            b: { entry: 'app.py:app', module: 'frontsite' },
            c: { entry: 'app.py:app', module: './poetry/' },
            d: { entry: 'app.py:app', module: 'pipenv' },
            e: { entry: 'app.py:app', module: 'bare' },
            f: { entry: 'app.py:app', module: 'setuptools' },
          },
        },
        serviceDir,
      )
      expect(result.webApps.python).toEqual({
        installer: { uv: 1, poetry: 1, pipenv: 1, pip: 1, noInstall: 2 },
        module: 5,
      })
      expect(JSON.stringify(result)).not.toMatch(
        /frontsite|setuptools|bare|main|app\.py/,
      )
    })

    test('honours fileName and the usePoetry, usePipenv and useUv switches', () => {
      const serviceDir = serviceDirWith(
        POETRY_PYPROJECT,
        'Pipfile',
        'uv.lock',
        'deps.txt',
      )
      const webApps = { api: { entry: 'main.py:app' } }
      const installerFor = (pythonRequirements) =>
        buildWebAppsAnalytics(
          { custom: { pythonRequirements }, webApps },
          serviceDir,
        ).webApps.python.installer

      expect(installerFor({})).toEqual({ poetry: 1 })
      expect(installerFor({ usePoetry: false })).toEqual({ pipenv: 1 })
      expect(installerFor({ usePoetry: false, usePipenv: false })).toEqual({
        uv: 1,
      })
      expect(
        installerFor({ usePoetry: false, usePipenv: false, useUv: false }),
      ).toEqual({ noInstall: 1 })
      expect(
        installerFor({
          usePoetry: false,
          usePipenv: false,
          useUv: false,
          fileName: 'deps.txt',
        }),
      ).toEqual({ pip: 1 })
    })

    test('counts noInstall when nothing is installed: build: false, package.artifact, installs turned off', () => {
      const serviceDir = serviceDirWith('requirements.txt')
      const webApps = {
        prebuilt: { entry: 'main.py:app', build: false },
        zipped: { entry: 'main.py:app', package: { artifact: 'api.zip' } },
        built: { entry: 'main.py:app' },
      }
      expect(
        buildWebAppsAnalytics({ webApps }, serviceDir).webApps.python,
      ).toEqual({ installer: { pip: 1, noInstall: 2 } })
      for (const pythonRequirements of [false, { enabled: false }]) {
        expect(
          buildWebAppsAnalytics(
            { custom: { pythonRequirements }, webApps },
            serviceDir,
          ).webApps.python.installer,
        ).toEqual({ noInstall: 3 })
      }
    })

    test('leaves installer out without a service directory', () => {
      expect(
        buildWebAppsAnalytics({
          webApps: { api: { entry: 'main.py:app', module: 'web' } },
        }).webApps.python,
      ).toEqual({ module: 1 })
    })

    test('a pyproject.toml that cannot be read leaves that web app out of installer only', () => {
      const serviceDir = serviceDirWith(['pyproject.toml', 'not = [toml'])
      expect(
        buildWebAppsAnalytics(
          { webApps: { api: { entry: 'main.py:app' } } },
          serviceDir,
        ).webApps,
      ).toEqual({
        count: 1,
        entryKinds: { py: 1 },
        url: { public: 1 },
      })
    })

    test('a throw while reading a Python web app returns {}', () => {
      expect(
        buildWebAppsAnalytics({
          webApps: { api: throwingGetter({ entry: 'main.py:app' }, 'module') },
        }),
      ).toEqual({})
    })
  })

  test('explicit counts build: false and package.artifact for every web app', () => {
    expect(
      buildWebAppsAnalytics({
        webApps: {
          a: { entry: 'a.js', build: false },
          b: { entry: 'b.js', package: { artifact: 'b.zip' } },
          c: { entry: 'c.py:app', build: false },
          d: { entry: 'd.py:app', package: { artifact: 'd.zip' } },
          e: { entry: 'e.js', build: 'esbuild', package: { patterns: [] } },
        },
      }).webApps.explicit,
    ).toEqual({ buildFalse: 2, artifact: 2 })
  })
})
