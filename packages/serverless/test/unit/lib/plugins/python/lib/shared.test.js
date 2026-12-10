import { describe, it, expect } from '@jest/globals'
import path from 'path'
import os from 'os'
import fs from 'fs'

const {
  getUserCachePath,
  getDefaultUserCachePath,
  getRequirementsLayerPath,
  getRequirementsWorkingPath,
  installSettingsHash,
  explicitPythonBin,
  getSourceDateEpoch,
  getTargetKey,
  resolveInstallTarget,
  targetPythonVersion,
  webAppInstallTarget,
} = await import('../../../../../../lib/plugins/python/lib/shared.js')

const APP_NAME = 'serverless-python-requirements'
const APP_AUTHOR = 'ServerlessFramework'

describe('getDefaultUserCachePath', () => {
  // The darwin and linux expectations are characterization fixtures captured
  // from appdirectory@0.1.0 userCache() - they pin the on-disk cache location
  // of existing users and must not change or those caches are orphaned. The
  // win32 expectations pin the ServerlessFramework vendor directory.

  it('resolves ~/Library/Caches/<appName> on darwin', () => {
    expect(getDefaultUserCachePath('darwin', { HOME: '/Users/alice' })).toEqual(
      path.join('/Users/alice', 'Library', 'Caches', APP_NAME),
    )
  })

  it('resolves %LOCALAPPDATA%/<appAuthor>/<appName>/Cache on win32', () => {
    expect(
      getDefaultUserCachePath('win32', {
        LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local',
        APPDATA: 'C:\\Users\\alice\\AppData\\Roaming',
      }),
    ).toEqual(
      path.join(
        'C:\\Users\\alice\\AppData\\Local',
        APP_AUTHOR,
        APP_NAME,
        'Cache',
      ),
    )
  })

  it('falls back to %APPDATA% on win32 when LOCALAPPDATA is unset', () => {
    expect(
      getDefaultUserCachePath('win32', {
        APPDATA: 'C:\\Users\\alice\\AppData\\Roaming',
      }),
    ).toEqual(
      path.join(
        'C:\\Users\\alice\\AppData\\Roaming',
        APP_AUTHOR,
        APP_NAME,
        'Cache',
      ),
    )
  })

  it('resolves $XDG_CACHE_HOME/<appName> on linux when set', () => {
    expect(
      getDefaultUserCachePath('linux', {
        HOME: '/home/alice',
        XDG_CACHE_HOME: '/home/alice/.custom-cache',
      }),
    ).toEqual(path.join('/home/alice/.custom-cache', APP_NAME))
  })

  it('resolves ~/.cache/<appName> on linux without XDG_CACHE_HOME', () => {
    expect(getDefaultUserCachePath('linux', { HOME: '/home/alice' })).toEqual(
      path.join('/home/alice', '.cache', APP_NAME),
    )
  })

  it('resolves $XDG_CACHE_HOME/<appName> on linux without HOME', () => {
    expect(
      getDefaultUserCachePath('linux', {
        XDG_CACHE_HOME: '/home/alice/.custom-cache',
      }),
    ).toEqual(path.join('/home/alice/.custom-cache', APP_NAME))
  })

  it('defaults to the current platform and environment', () => {
    expect(getDefaultUserCachePath()).toEqual(
      getDefaultUserCachePath(process.platform, process.env),
    )
  })
})

describe('getUserCachePath', () => {
  it('resolves an explicit cacheLocation override', () => {
    expect(getUserCachePath({ cacheLocation: 'custom-cache' })).toEqual(
      path.resolve('custom-cache'),
    )
  })

  it('uses the platform default cache path without cacheLocation', () => {
    expect(getUserCachePath({})).toEqual(getDefaultUserCachePath())
  })

  it('uses the platform default cache path when called without options', () => {
    expect(getUserCachePath()).toEqual(getDefaultUserCachePath())
  })
})

// The static cache is keyed on the requirements checksum and on the settings
// that change what an install produces, so switching to Docker or to Linux
// wheels installs afresh instead of reusing an install made another way.
describe('static cache names follow the install settings', () => {
  const serverless = {
    service: { provider: { runtime: 'python3.13', architecture: 'arm64' } },
  }
  const base = {
    useStaticCache: true,
    cacheLocation: '/cache',
    pythonBin: 'python3.13',
    pipCmdExtraArgs: [],
  }
  const working = (options, sls = serverless) =>
    getRequirementsWorkingPath('reqsha', '/svc', options, sls)

  it('keeps the checksum-first name, with the settings hash and architecture', () => {
    expect(working(base)).toBe(
      path.join(
        path.resolve('/cache'),
        `reqsha_${installSettingsHash(base, serverless)}_arm64_slspyc`,
      ),
    )
  })

  it('changes with the settings that change the install', () => {
    for (const change of [
      { pipCmdExtraArgs: ['--platform=manylinux2014_aarch64'] },
      { dockerizePip: true },
      { dockerImage: 'custom:latest' },
      { pythonBin: 'python3' },
      { installer: 'uv' },
      { slim: true },
      { vendor: './vendor' },
    ]) {
      expect(working({ ...base, ...change })).not.toBe(working(base))
    }
    const otherRuntime = {
      service: { provider: { runtime: 'python3.12', architecture: 'arm64' } },
    }
    expect(working(base, otherRuntime)).not.toBe(working(base))
    // With slim, strip decides whether the .so files are stripped.
    expect(working({ ...base, slim: true, strip: false })).not.toBe(
      working({ ...base, slim: true }),
    )
  })

  it('stays the same for settings that do not change the install', () => {
    expect(working({ ...base, zip: true, layer: {} })).toBe(working(base))
  })

  it('the layer archive cache follows the same settings', () => {
    const layer = (options) =>
      getRequirementsLayerPath('reqsha', '/fallback.zip', options, serverless)
    expect(layer(base)).toMatch(/reqsha_[0-9a-f]{12}_arm64_slspyc\.zip$/)
    expect(layer({ ...base, dockerizePip: true })).not.toBe(layer(base))
  })

  it('without the static cache the paths do not change', () => {
    expect(working({ ...base, useStaticCache: false })).toBe(
      path.join('/svc', 'requirements'),
    )
  })
})

// Compatibility contract: a Python function install whose settings don't
// change keeps exactly the cache folder and path it had before installs were
// keyed by target. The literal hashes were computed on the code before that
// change; if they move, every user's static cache is orphaned.
describe('function installs keep their cache key', () => {
  const options = {
    useStaticCache: true,
    cacheLocation: '/cache',
    pythonBin: 'python3.12',
    installer: null,
    dockerizePip: false,
    dockerImage: null,
    dockerFile: null,
    pipCmdExtraArgs: [],
    slim: false,
    slimPatterns: false,
    slimPatternsAppendDefaults: true,
    vendor: '',
  }

  it('x86_64 by default', () => {
    const serverless = { service: { provider: { runtime: 'python3.12' } } }
    expect(installSettingsHash(options, serverless)).toBe('a477f7ebd0dc')
    expect(
      getRequirementsWorkingPath(
        'abc',
        '/svc/.serverless',
        options,
        serverless,
      ),
    ).toBe(path.join(path.resolve('/cache'), 'abc_a477f7ebd0dc_x86_64_slspyc'))
  })

  it('provider.architecture arm64', () => {
    const serverless = {
      service: { provider: { runtime: 'python3.13', architecture: 'arm64' } },
    }
    const arm = { ...options, pythonBin: 'python3.13' }
    expect(
      getRequirementsWorkingPath('abc', '/svc/.serverless', arm, serverless),
    ).toBe(path.join(path.resolve('/cache'), 'abc_0568f267cf90_arm64_slspyc'))
  })

  it('without the static cache: <dir>/requirements', () => {
    const serverless = { service: { provider: { runtime: 'python3.12' } } }
    expect(
      getRequirementsWorkingPath(
        'abc',
        path.join('/svc', '.serverless'),
        { ...options, useStaticCache: false },
        serverless,
      ),
    ).toBe(path.join('/svc', '.serverless', 'requirements'))
  })
})

// Installs for a target (web apps, agents) never share a folder with each
// other or with function installs: runtime, architecture and binary-only mode
// go into the cache folder name and the non-static path.
describe('installs keyed by target', () => {
  const serverless = {
    service: { provider: { runtime: 'python3.12', architecture: 'arm64' } },
  }
  const options = {
    useStaticCache: true,
    cacheLocation: '/cache',
    pythonBin: 'python3.12',
    pipCmdExtraArgs: [],
  }
  const web = { runtime: 'python3.15', architecture: 'arm64', binaryOnly: true }
  const working = (target, opts = options) =>
    getRequirementsWorkingPath(
      'reqsha',
      '/svc/.serverless',
      opts,
      serverless,
      target,
    )

  it('names the target in the cache folder', () => {
    expect(working(web)).toMatch(
      /reqsha_[0-9a-f]{12}_arm64_python3\.15_binary_slspyc$/,
    )
  })

  it('a python3.12 arm64 function and a python3.15 web app never share a folder', () => {
    const paths = [
      working(undefined),
      working(web),
      working({ ...web, runtime: 'python3.13' }),
      working({ ...web, architecture: 'x86_64' }),
      working({ ...web, binaryOnly: false }),
    ]
    expect(new Set(paths).size).toBe(paths.length)
  })

  it('without the static cache: <dir>/<target>/requirements', () => {
    expect(working(web, { ...options, useStaticCache: false })).toBe(
      path.join('/svc/.serverless', 'arm64_python3.15_binary', 'requirements'),
    )
    expect(working(undefined, { ...options, useStaticCache: false })).toBe(
      path.join('/svc/.serverless', 'requirements'),
    )
  })

  it('the default pythonBin (named after provider.runtime) is not part of a target key', () => {
    // A cross-target install never runs provider.runtime as its interpreter.
    const other = {
      service: { provider: { runtime: 'python3.13', architecture: 'arm64' } },
    }
    expect(
      getRequirementsWorkingPath(
        'reqsha',
        '/s',
        { ...options, pythonBin: 'python3.13' },
        other,
        web,
      ),
    ).toBe(working(web))
  })

  it('an explicit pythonBin is part of a target key', () => {
    const explicit = {
      service: {
        ...serverless.service,
        custom: { pythonRequirements: { pythonBin: '/opt/py/bin/python3' } },
      },
    }
    expect(
      getRequirementsWorkingPath(
        'reqsha',
        '/s',
        { ...options, pythonBin: '/opt/py/bin/python3' },
        explicit,
        web,
      ),
    ).not.toBe(working(web))
  })

  it('target helpers', () => {
    expect(getTargetKey(web)).toBe('arm64_python3.15_binary')
    expect(getTargetKey({ ...web, binaryOnly: false })).toBe('arm64_python3.15')
    expect(targetPythonVersion('python3.15')).toBe('3.15')
    expect(targetPythonVersion('PYTHON_3_13')).toBe('3.13')
    expect(webAppInstallTarget('python3.15')).toEqual(web)
    // Docker builds natively in the arm64 image: not binary-only.
    expect(resolveInstallTarget(web, { dockerizePip: true })).toEqual({
      ...web,
      binaryOnly: false,
    })
    // A user image or Dockerfile runs as arm64 too, so it can build from
    // source like the default image.
    expect(
      resolveInstallTarget(web, { dockerizePip: true, dockerImage: 'my/img' }),
    ).toEqual({ ...web, binaryOnly: false })
    expect(
      resolveInstallTarget(web, {
        dockerizePip: true,
        dockerFile: 'Dockerfile',
      }),
    ).toEqual({ ...web, binaryOnly: false })
    expect(resolveInstallTarget(web, { dockerizePip: false })).toEqual(web)
    expect(resolveInstallTarget(undefined, {})).toBeUndefined()
  })
})

describe('getSourceDateEpoch', () => {
  // The dependency install runs with SOURCE_DATE_EPOCH set so that pip writes
  // hash-based .pyc files (PEP 552). Timestamp-based ones are stale as soon as
  // the zip pins its entry dates, and are recompiled on every cold start.

  it('defaults to the earliest date a zip entry can carry', () => {
    expect(getSourceDateEpoch({})).toEqual('315532800')
    expect(new Date(315532800 * 1000).toISOString()).toEqual(
      '1980-01-01T00:00:00.000Z',
    )
  })

  it('keeps a value the user has already set', () => {
    expect(getSourceDateEpoch({ SOURCE_DATE_EPOCH: '1700000000' })).toEqual(
      '1700000000',
    )
  })

  it('treats an empty value as unset, as Python does', () => {
    expect(getSourceDateEpoch({ SOURCE_DATE_EPOCH: '' })).toEqual('315532800')
  })

  it('defaults to the current environment', () => {
    expect(getSourceDateEpoch()).toEqual(getSourceDateEpoch(process.env))
  })
})

describe('explicitPythonBin', () => {
  const withConfig = (pythonRequirements) => ({
    service: { custom: { pythonRequirements } },
  })

  it('returns the pythonBin from the config even after Windows set options to python', () => {
    expect(
      explicitPythonBin(
        { pythonBin: 'python' },
        withConfig({ dockerizePip: true, pythonBin: 'python3.15' }),
      ),
    ).toBe('python3.15')
  })

  it('normalises python3XX like the options getter', () => {
    expect(explicitPythonBin({}, withConfig({ pythonBin: 'python315' }))).toBe(
      'python3.15',
    )
  })

  it('is null when the user set none', () => {
    expect(
      explicitPythonBin({ pythonBin: 'python3.12' }, withConfig({})),
    ).toBeNull()
  })
})

describe('target cache key follows a user dockerFile build', () => {
  const serverless = { service: { provider: { runtime: 'python3.12' } } }
  const target = { runtime: 'python3.15', architecture: 'arm64' }

  it('changes with the Dockerfile contents and the build arguments', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sls-py-dockerfile-'))
    const dockerFile = path.join(dir, 'Dockerfile')
    const key = (extra = []) =>
      installSettingsHash(
        { dockerizePip: true, dockerFile, dockerBuildCmdExtraArgs: extra },
        serverless,
        target,
      )
    try {
      fs.writeFileSync(dockerFile, 'FROM a\n')
      const first = key()
      expect(key()).toBe(first)
      expect(key(['--build-arg', 'X=1'])).not.toBe(first)
      fs.writeFileSync(dockerFile, 'FROM b\n')
      expect(key()).not.toBe(first)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('leaves function installs (no target) keyed as before', () => {
    const options = { dockerizePip: true, dockerFile: 'Dockerfile' }
    expect(installSettingsHash(options, serverless)).toBe(
      installSettingsHash(
        { ...options, dockerBuildCmdExtraArgs: ['--x'] },
        serverless,
      ),
    )
  })
})
