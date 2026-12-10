/**
 * Dependency installs for a target (runtime, architecture, binary-only): web
 * apps and agents download Linux wheels for their own runtime, whatever the
 * machine and provider.runtime are. Child processes are mocked: the tests
 * assert on the commands that would run and on the folders they install to.
 */
import {
  jest,
  describe,
  it,
  expect,
  beforeAll,
  beforeEach,
  afterEach,
  afterAll,
} from '@jest/globals'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { fileURLToPath } from 'url'
import { spawnSync } from 'child_process'

// Each entry: (cmd, args) => result | undefined. The first that returns a
// value wins; an Error is thrown as the spawn failure.
let handlers = []
const spawnMock = jest.fn(async (cmd, args = []) => {
  for (const handler of handlers) {
    const result = handler(cmd, args)
    if (result instanceof Error) throw result
    if (result !== undefined) return result
  }
  return { stdoutBuffer: Buffer.from(''), stderrBuffer: Buffer.from('') }
})

// On Windows, Docker installs first find a bind path that Docker can mount
// (docker.js getBindPath: `docker version`, then `docker run ... alpine ls
// /test/<file>`) and the user id to run as (getDockerUid: `docker run ...
// alpine stat -c %u /bin/sh`). The fake Docker mounts the first path and
// answers the user id 1000, and these probes stay out of spawnMock's calls,
// so assertions and failure injection see only the build and install
// commands.
const isWindowsBindProbe = (cmd, args) =>
  process.platform === 'win32' &&
  cmd === 'docker' &&
  (args[0] === 'version' || (args[0] === 'run' && args.includes('alpine')))
jest.unstable_mockModule('child-process-ext/spawn.js', () => ({
  default: async (cmd, args = [], ...rest) =>
    isWindowsBindProbe(cmd, args)
      ? {
          stdoutBuffer: Buffer.from(
            args[0] === 'version'
              ? ''
              : args.includes('stat')
                ? '1000'
                : args[args.length - 1],
          ),
          stderrBuffer: Buffer.from(''),
        }
      : spawnMock(cmd, args, ...rest),
}))

const { installAllRequirements, installWebAppRequirements } =
  await import('../../../../../../lib/plugins/python/lib/pip.js')
const { webAppInstallTarget } =
  await import('../../../../../../lib/plugins/python/lib/shared.js')
const ServerlessPythonRequirements = (
  await import('../../../../../../lib/plugins/python/index.js')
).default

const out = (text) => ({
  stdoutBuffer: Buffer.from(text),
  stderrBuffer: Buffer.from(''),
})
const failure = ({ code, stderr = '', stdout = '' } = {}) =>
  Object.assign(new Error('Command failed'), {
    code,
    stderrBuffer: Buffer.from(stderr),
    stdoutBuffer: Buffer.from(stdout),
  })
const enoent = () => failure({ code: 'ENOENT' })

// Real uv 0.11.32 output for an unpinned `orjson` targeting cp315 on aarch64
// (`uv pip install --python-platform aarch64-manylinux_2_28 --python-version
// 3.15 --only-binary=:all:`), captured verbatim.
const UV_UNPINNED_ORJSON = fs.readFileSync(
  path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    'fixtures',
    'uv-0.11.32-orjson-cp315-aarch64.txt',
  ),
  'utf8',
)

// Real Docker 29.9.3 output (x86_64 host, no arm64 emulation), captured
// verbatim: `docker run --platform linux/arm64` of an amd64-only image, and
// `docker build --platform linux/arm64` of a Dockerfile whose base image is
// amd64-only (the build succeeds with a warning).
const readFixture = (name) =>
  fs.readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', name),
    'utf8',
  )
const DOCKER_RUN_AMD64_IMAGE = readFixture(
  'docker-29.9.3-run-amd64-image-as-arm64.txt',
)
const DOCKER_BUILD_AMD64_BASE = readFixture(
  'docker-29.9.3-build-amd64-base-as-arm64.txt',
)

// A function's default pythonBin: provider.runtime (python3.12 here), python.exe
// on Windows.
const FUNCTION_PYTHON =
  process.platform === 'win32' ? 'python.exe' : 'python3.12'

// Which interpreters exist on the fake machine, each with pip.
const pythonsWithPip = (names) => (cmd, args) => {
  if (args[0] === '-m' && args[1] === 'pip' && args[2] === '--version') {
    return names.includes(cmd)
      ? out(`pip 24.0 from /usr/lib/python3/dist-packages/pip (python 3.13)`)
      : enoent()
  }
  if (args[0] === '-m' && args[1] === 'pip' && args[2] === 'help') {
    return names.includes(cmd) ? out('') : enoent()
  }
  if (cmd === 'uv' && args[0] === '--version') return out('uv 0.11.32')
  return undefined
}

const installCalls = () =>
  spawnMock.mock.calls.filter(
    ([cmd, args]) =>
      (args.includes('install') && !args.includes('help')) || cmd === 'docker',
  )

// The install delivered at `delivered` is the one in `folder`: a link to it,
// or on Windows (where linkRequirements copies) the same files.
const listFiles = (dir) =>
  fs
    .readdirSync(dir, { recursive: true })
    .map(String)
    .sort()
    .map((name) => [
      name,
      fs.statSync(path.join(dir, name)).isFile()
        ? fs.readFileSync(path.join(dir, name), 'utf8')
        : null,
    ])
const expectSameInstall = (delivered, folder) => {
  if (process.platform === 'win32') {
    expect(listFiles(delivered)).toEqual(listFiles(folder))
  } else {
    expect(fs.realpathSync(delivered)).toBe(fs.realpathSync(folder))
  }
}

const dirs = []
let savedVirtualEnv
beforeAll(() => {
  // pythonCandidates looks at the active virtual environment first.
  savedVirtualEnv = process.env.VIRTUAL_ENV
  delete process.env.VIRTUAL_ENV
})
afterAll(() => {
  if (savedVirtualEnv !== undefined) process.env.VIRTUAL_ENV = savedVirtualEnv
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true })
})
beforeEach(() => {
  spawnMock.mockClear()
  handlers = [pythonsWithPip(['python3'])]
})

function makeService({
  files = { 'requirements.txt': 'fastapi\n' },
  provider = { name: 'aws', runtime: 'python3.12' },
  pythonRequirements = {},
  functions = {},
  ai,
} = {}) {
  const servicePath = fs.mkdtempSync(path.join(os.tmpdir(), 'sls-py-target-'))
  dirs.push(servicePath)
  for (const [name, contents] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(servicePath, name)), {
      recursive: true,
    })
    fs.writeFileSync(path.join(servicePath, name), contents)
  }
  const serverless = {
    config: { servicePath },
    serviceDir: servicePath,
    service: {
      provider,
      functions,
      ...(ai && { ai }),
      custom: {
        pythonRequirements: {
          cacheLocation: path.join(servicePath, 'cache'),
          ...pythonRequirements,
        },
      },
    },
    cli: { log: jest.fn() },
    processedInput: { options: {} },
  }
  const plugin = new ServerlessPythonRequirements(serverless, {})
  return { plugin, servicePath, cache: path.join(servicePath, 'cache') }
}

const webApp = (plugin, extra = {}) =>
  installWebAppRequirements(plugin, {
    name: 'api',
    sourceDir: '.',
    target: webAppInstallTarget('python3.15'),
    ...extra,
  })

const ARM64_PIP_FLAGS = (version) => [
  '--platform',
  'manylinux2014_aarch64',
  '--platform',
  'manylinux_2_28_aarch64',
  '--implementation',
  'cp',
  '--python-version',
  version,
  '--only-binary=:all:',
]

describe('function installs are unchanged', () => {
  it('runs provider.runtime as pip, with no target flags', async () => {
    const { plugin, servicePath, cache } = makeService({
      functions: { worker: { handler: 'worker.handler' } },
    })
    handlers = [pythonsWithPip([FUNCTION_PYTHON])]
    await installAllRequirements.call(plugin)

    const [[cmd, args]] = installCalls()
    expect(cmd).toBe(FUNCTION_PYTHON)
    const folder = args[args.indexOf('--target') + 1]
    expect(args).toEqual([
      '-m',
      'pip',
      'install',
      '--target',
      folder,
      '-r',
      // On Windows the install folder is passed with forward slashes.
      `${folder}/requirements.txt`,
      '--cache-dir',
      path.join(cache, 'downloadCacheslspyc'),
    ])
    expect(path.normalize(path.dirname(folder))).toBe(cache)
    expect(path.basename(folder)).toMatch(
      /^[0-9a-f]{64}_[0-9a-f]{12}_x86_64_slspyc$/,
    )
    // The function path links its install without awaiting it (as before).
    const link = path.join(servicePath, '.serverless', 'requirements')
    for (let i = 0; i < 50 && !fs.existsSync(link); i++) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expectSameInstall(link, folder)
  })

  it('a user dockerFile is built and run without --platform', async () => {
    const { plugin } = makeService({
      files: { 'requirements.txt': 'fastapi\n', Dockerfile: 'FROM x\n' },
      functions: { worker: { handler: 'worker.handler' } },
      pythonRequirements: {
        dockerizePip: true,
        dockerFile: 'Dockerfile',
        useDownloadCache: false,
      },
    })
    await installAllRequirements.call(plugin)
    const dockerCalls = spawnMock.mock.calls.filter(([cmd]) => cmd === 'docker')
    const [, build] = dockerCalls.find(([, args]) => args[0] === 'build')
    expect(build).toEqual([
      'build',
      '-f',
      'Dockerfile',
      '-t',
      'sls-py-reqs-custom',
      '.',
    ])
    const [, run] = dockerCalls.find(([, args]) => args[0] === 'run')
    expect(run).not.toContain('--platform')
    expect(run.join(' ')).not.toContain('SLS_PYTHON_VERSION_MISMATCH')
  })
})

describe('web app installs', () => {
  it('download Linux arm64 wheels for python3.15 into their own folder', async () => {
    const { plugin, servicePath, cache } = makeService()
    const dir = await webApp(plugin)

    expect(dir).toBe(
      path.join(servicePath, '.serverless', 'webapp-api', 'requirements'),
    )
    const [[cmd, args]] = installCalls()
    // A local Python 3 with pip, never provider.runtime (python3.12).
    expect(cmd).toBe('python3')
    // pip runs with the target's environment markers (see the next test).
    expect(args.slice(0, 3 + ARM64_PIP_FLAGS('3.15').length)).toEqual([
      '-c',
      expect.stringContaining('"python_version":"3.15"'),
      'install',
      ...ARM64_PIP_FLAGS('3.15'),
    ])
    const folder = args[args.indexOf('--target') + 1]
    expect(path.normalize(path.dirname(folder))).toBe(cache)
    expect(path.basename(folder)).toMatch(/_arm64_python3\.15_binary_slspyc$/)
    expectSameInstall(dir, folder)
  })

  // Runs the real local Python, when there is one with pip: pip judges a
  // requirement's markers (and so its dependencies') for Linux arm64 and
  // Python 3.15, not for the machine running it.
  const realPython = ['python3', 'python'].find(
    (bin) =>
      spawnSync(bin, ['-c', 'import pip._vendor.packaging.markers'], {
        stdio: 'ignore',
      }).status === 0,
  )
  ;(realPython ? it : it.skip)(
    'pip judges environment markers for the target',
    async () => {
      const { plugin } = makeService()
      await webApp(plugin)
      const [[, args]] = installCalls()
      const bootstrap = args[1].replace(/;runpy\.run_module\(.*$/, '')
      const marker =
        'python_version == "3.15" and sys_platform == "linux" and platform_machine == "aarch64"'
      const res = spawnSync(realPython, [
        '-c',
        `${bootstrap};print(m.Marker('${marker}').evaluate())`,
      ])
      expect(res.stdout.toString().trim()).toBe('True')
    },
  )

  it('user pipCmdExtraArgs come after the Framework flags', async () => {
    const { plugin } = makeService({
      pythonRequirements: {
        pipCmdExtraArgs: ['--platform manylinux_2_34_aarch64'],
      },
    })
    await webApp(plugin)
    const [[, args]] = installCalls()
    const ours = args.indexOf('--only-binary=:all:')
    const theirs = args.indexOf('manylinux_2_34_aarch64')
    expect(ours).toBeGreaterThan(0)
    expect(theirs).toBeGreaterThan(ours)
  })

  it('a python3.12 arm64 function and the web app install separately', async () => {
    const { plugin } = makeService({
      provider: { name: 'aws', runtime: 'python3.12', architecture: 'arm64' },
      functions: { worker: { handler: 'worker.handler' } },
    })
    handlers = [pythonsWithPip(['python3', FUNCTION_PYTHON])]
    await installAllRequirements.call(plugin)
    await webApp(plugin)
    const folders = installCalls().map(
      ([, args]) => args[args.indexOf('--target') + 1],
    )
    expect(folders).toHaveLength(2)
    expect(folders[0]).not.toBe(folders[1])
  })

  it('without the static cache, install under .serverless/<target>.requirements', async () => {
    const { plugin, servicePath } = makeService({
      pythonRequirements: { useStaticCache: false },
      functions: { worker: { handler: 'worker.handler' } },
    })
    handlers = [pythonsWithPip(['python3', FUNCTION_PYTHON])]
    await installAllRequirements.call(plugin)
    const dir = await webApp(plugin)
    const folders = installCalls().map(([, args]) =>
      path.normalize(args[args.indexOf('--target') + 1]),
    )
    expect(folders).toEqual([
      path.join(servicePath, '.serverless', 'requirements'),
      path.join(
        servicePath,
        '.serverless',
        'arm64_python3.15_binary.requirements',
      ),
    ])
    expect(fs.existsSync(dir)).toBe(true)
    // The function's install stays where it was.
    expect(
      fs.existsSync(path.join(servicePath, '.serverless', 'requirements')),
    ).toBe(true)
  })

  it('without the static cache, nothing a failed install left reaches the next one', async () => {
    const { plugin } = makeService({
      pythonRequirements: { useStaticCache: false },
    })
    handlers = [pythonsWithPip(['python3'])]
    await webApp(plugin)
    const [[, args]] = installCalls()
    const folder = args[args.indexOf('--target') + 1]
    // What a failed install would leave there.
    fs.mkdirSync(path.join(folder, 'stale_pkg'), { recursive: true })
    const dir = await webApp(plugin)
    expect(fs.existsSync(path.join(dir, 'stale_pkg'))).toBe(false)
  })

  it('read requirements from the module directory', async () => {
    const { plugin, servicePath } = makeService({
      files: { 'web/requirements.txt': 'flask\n' },
    })
    const dir = await webApp(plugin, {
      name: 'site',
      sourceDir: path.join(servicePath, 'web'),
    })
    expect(dir).toBe(
      path.join(servicePath, '.serverless', 'webapp-site', 'requirements'),
    )
    const [[, args]] = installCalls()
    const folder = args[args.indexOf('--target') + 1]
    expect(fs.readFileSync(path.join(folder, 'requirements.txt'), 'utf8')).toBe(
      'flask\n',
    )
  })

  it('name local paths in the module requirements from the service directory, where pip runs', async () => {
    const { plugin, servicePath } = makeService({
      files: {
        'web/requirements.txt':
          'flask\n./vendor/widget\n-e ../shared\n.\n.hidden\n',
      },
    })
    await webApp(plugin, {
      name: 'site',
      sourceDir: path.join(servicePath, 'web'),
    })
    const [[, args]] = installCalls()
    const folder = args[args.indexOf('--target') + 1]
    expect(
      fs
        .readFileSync(path.join(folder, 'requirements.txt'), 'utf8')
        .split('\n'),
    ).toEqual([
      './shared',
      './web',
      './web/.hidden',
      './web/vendor/widget',
      'flask',
      '',
    ])
  })

  it('with both a Pipfile and a uv.lock in the module, install from the Pipfile only', async () => {
    const { plugin, servicePath } = makeService({
      files: { 'web/Pipfile': '', 'web/uv.lock': '' },
    })
    handlers = [
      (cmd, args) => {
        if (cmd === 'pipenv' && args[0] === '--version')
          return out('pipenv, version 2024.0.1')
        if (cmd === 'pipenv' && args[0] === 'requirements')
          return out('flask==3.1.0\n')
        return undefined
      },
      pythonsWithPip(['python3']),
    ]
    await webApp(plugin, {
      name: 'site',
      sourceDir: path.join(servicePath, 'web'),
    })
    expect(
      spawnMock.mock.calls.some(
        ([cmd, args]) => cmd === 'uv' && args[0] === 'export',
      ),
    ).toBe(false)
    const [[, args]] = installCalls()
    const folder = args[args.indexOf('--target') + 1]
    expect(fs.readFileSync(path.join(folder, 'requirements.txt'), 'utf8')).toBe(
      'flask==3.1.0\n',
    )
  })

  it('return null when there is nothing to install', async () => {
    const { plugin } = makeService({ files: {} })
    expect(await webApp(plugin)).toBeNull()
    expect(installCalls()).toHaveLength(0)
  })

  it('an explicit pythonBin wins', async () => {
    const { plugin } = makeService({
      pythonRequirements: { pythonBin: '/opt/py/bin/python3' },
    })
    handlers = [pythonsWithPip(['/opt/py/bin/python3', 'python3'])]
    await webApp(plugin)
    const [[cmd]] = installCalls()
    expect(cmd).toBe('/opt/py/bin/python3')
  })

  it('the service .venv comes before PATH', async () => {
    const { plugin, servicePath } = makeService({
      files: { 'requirements.txt': 'fastapi\n', '.venv/bin/python': '' },
    })
    const venvPython = path.join(servicePath, '.venv', 'bin', 'python')
    handlers = [pythonsWithPip([venvPython, 'python3'])]
    if (process.platform === 'win32') return
    await webApp(plugin)
    const [[cmd]] = installCalls()
    expect(cmd).toBe(venvPython)
  })

  it('the module .venv comes first, then the service .venv, both before PATH', async () => {
    const files = {
      'web/requirements.txt': 'fastapi\n',
      '.venv/bin/python': '',
    }
    if (process.platform === 'win32') return
    const withModuleVenv = makeService({
      files: { ...files, 'web/.venv/bin/python': '' },
    })
    const moduleVenv = (servicePath) =>
      path.join(servicePath, 'web', '.venv', 'bin', 'python')
    const serviceVenv = (servicePath) =>
      path.join(servicePath, '.venv', 'bin', 'python')
    handlers = [
      pythonsWithPip([
        moduleVenv(withModuleVenv.servicePath),
        serviceVenv(withModuleVenv.servicePath),
        'python3',
      ]),
    ]
    await webApp(withModuleVenv.plugin, {
      sourceDir: path.join(withModuleVenv.servicePath, 'web'),
    })
    expect(installCalls()[0][0]).toBe(moduleVenv(withModuleVenv.servicePath))

    spawnMock.mockClear()
    const withServiceVenv = makeService({ files })
    handlers = [
      pythonsWithPip([serviceVenv(withServiceVenv.servicePath), 'python3']),
    ]
    await webApp(withServiceVenv.plugin, {
      sourceDir: path.join(withServiceVenv.servicePath, 'web'),
    })
    expect(installCalls()[0][0]).toBe(serviceVenv(withServiceVenv.servicePath))
  })

  describe('on Windows', () => {
    const realPlatform = process.platform
    const pyExecutable = 'C:\\Python313\\python.exe'
    beforeEach(() => {
      Object.defineProperty(process, 'platform', { value: 'win32' })
    })
    afterEach(() => {
      Object.defineProperty(process, 'platform', { value: realPlatform })
    })
    const pyLauncher = (executable) => (cmd, args) =>
      cmd === 'py' && args[0] === '-3'
        ? executable
          ? out(`${executable}\r\n`)
          : enoent()
        : undefined

    it('the interpreter the py launcher picks comes after python and python3', async () => {
      const { plugin } = makeService()
      handlers = [pyLauncher(pyExecutable), pythonsWithPip([pyExecutable])]
      await webApp(plugin)
      const [[cmd]] = installCalls()
      expect(cmd).toBe(pyExecutable)
      const tried = spawnMock.mock.calls
        .filter(([, args]) => args.includes('--version') || args[0] === '-3')
        .map(([c]) => c)
      expect(tried).toEqual(['python', 'python3', 'py', pyExecutable])
    })

    it('python on PATH wins over the py launcher', async () => {
      const { plugin } = makeService()
      handlers = [
        pyLauncher(pyExecutable),
        pythonsWithPip(['python', pyExecutable]),
      ]
      await webApp(plugin)
      expect(installCalls()[0][0]).toBe('python')
      expect(spawnMock.mock.calls.some(([c]) => c === 'py')).toBe(false)
    })

    it('without the py launcher, WEB_APPS_PYTHON_NOT_FOUND names it as tried', async () => {
      const { plugin } = makeService()
      handlers = [pyLauncher(null), pythonsWithPip([])]
      await expect(webApp(plugin)).rejects.toMatchObject({
        code: 'WEB_APPS_PYTHON_NOT_FOUND',
        message: expect.stringContaining('(tried python, python3, py -3)'),
      })
    })

    it('an explicit pythonBin does not fall back to the py launcher', async () => {
      const { plugin } = makeService({
        pythonRequirements: { pythonBin: 'C:\\nope\\python.exe' },
      })
      handlers = [pyLauncher(pyExecutable), pythonsWithPip([pyExecutable])]
      await expect(webApp(plugin)).rejects.toMatchObject({
        code: 'WEB_APPS_PYTHON_NOT_FOUND',
      })
      expect(spawnMock.mock.calls.some(([c]) => c === 'py')).toBe(false)
    })
  })

  it('stop with WEB_APPS_PYTHON_NOT_FOUND when no Python 3 with pip is found', async () => {
    const { plugin } = makeService()
    handlers = [pythonsWithPip([])]
    if (process.platform === 'win32') return
    await expect(webApp(plugin)).rejects.toMatchObject({
      code: 'WEB_APPS_PYTHON_NOT_FOUND',
      message:
        'Web app "api" needs a local Python 3 with pip to download its dependencies, and none was found (tried python3, python). Install Python 3, activate a virtual environment, or set custom.pythonRequirements.pythonBin.',
    })
  })

  it('a missing explicit pythonBin is named', async () => {
    const { plugin } = makeService({
      pythonRequirements: { pythonBin: 'python3.99' },
    })
    await expect(webApp(plugin)).rejects.toMatchObject({
      code: 'WEB_APPS_PYTHON_NOT_FOUND',
      message: expect.stringContaining('(tried python3.99)'),
    })
  })

  it('map a missing wheel to WEB_APPS_PYTHON_WHEEL_MISSING', async () => {
    const { plugin } = makeService()
    handlers = [
      pythonsWithPip(['python3']),
      (cmd, args) =>
        args.includes('install') && !args.includes('help')
          ? failure({
              code: 1,
              stderr:
                'ERROR: Could not find a version that satisfies the requirement orjson==3.10.0 (from versions: none)\nERROR: No matching distribution found for orjson==3.10.0\n',
            })
          : undefined,
    ]
    await expect(webApp(plugin)).rejects.toMatchObject({
      code: 'WEB_APPS_PYTHON_WHEEL_MISSING',
      message:
        'Web app "api" needs orjson==3.10.0, which publishes no wheel for Linux arm64 and Python 3.15 (it may ship source only). Use a version that publishes one, remove it, build in Docker (custom.pythonRequirements.dockerizePip: true), or bring your own dependencies with build: false.',
    })
  })

  it('leave "from versions: none" alone when pip could not reach the index', async () => {
    const { plugin } = makeService()
    handlers = [
      pythonsWithPip(['python3']),
      (cmd, args) =>
        args.includes('install') && !args.includes('help')
          ? failure({
              code: 1,
              stderr:
                "WARNING: Retrying (Retry(total=4)) after connection broken by 'NewConnectionError(...: Failed to establish a new connection')': /simple/orjson/\nERROR: Could not find a version that satisfies the requirement orjson (from versions: none)\n",
            })
          : undefined,
    ]
    const error = await webApp(plugin).then(
      () => null,
      (e) => e,
    )
    // pip's own failure reaches the caller, with its connection diagnostic.
    expect(error).toMatchObject({ code: 1 })
    expect(error.stderrBuffer.toString()).toContain(
      'Failed to establish a new connection',
    )
  })
})

describe('web app installs with uv', () => {
  it('pass --python-platform and --python-version, not pip flags', async () => {
    const { plugin } = makeService({ pythonRequirements: { installer: 'uv' } })
    await webApp(plugin)
    const [[cmd, args]] = installCalls()
    expect(cmd).toBe('uv')
    expect(args.slice(0, 8)).toEqual([
      'pip',
      'install',
      '--python-platform',
      'aarch64-manylinux_2_28',
      '--python-version',
      '3.15',
      '--only-binary=:all:',
      '--target',
    ])
    expect(args).not.toContain('--platform')
    expect(args).not.toContain('--implementation')
  })

  it('map uv\'s "no usable wheels" to WEB_APPS_PYTHON_WHEEL_MISSING', async () => {
    const { plugin } = makeService({ pythonRequirements: { installer: 'uv' } })
    handlers = [
      pythonsWithPip(['python3']),
      (cmd, args) =>
        cmd === 'uv' && args.includes('install')
          ? failure({
              code: 1,
              stderr:
                '  × No solution found when resolving dependencies:\n  ╰─▶ Because orjson==3.10.0 has no usable wheels and you require\n      orjson==3.10.0, we can conclude that your requirements are\n      unsatisfiable.\n',
            })
          : undefined,
    ]
    await expect(webApp(plugin)).rejects.toMatchObject({
      code: 'WEB_APPS_PYTHON_WHEEL_MISSING',
      message: expect.stringContaining('needs orjson==3.10.0, which publishes'),
    })
  })

  it("map uv's output for an unpinned requirement (captured from uv 0.11.32)", async () => {
    const { plugin } = makeService({ pythonRequirements: { installer: 'uv' } })
    handlers = [
      pythonsWithPip(['python3']),
      (cmd, args) =>
        cmd === 'uv' && args.includes('install')
          ? failure({ code: 1, stderr: UV_UNPINNED_ORJSON })
          : undefined,
    ]
    await expect(webApp(plugin)).rejects.toMatchObject({
      code: 'WEB_APPS_PYTHON_WHEEL_MISSING',
      message:
        'Web app "api" needs orjson, which publishes no wheel for Linux arm64 and Python 3.15 (it may ship source only). Use a version that publishes one, remove it, build in Docker (custom.pythonRequirements.dockerizePip: true), or bring your own dependencies with build: false.',
    })
  })

  it("map uv's output for a pinned requirement without an ABI-matching wheel (captured from uv 0.11.32)", async () => {
    const { plugin } = makeService({ pythonRequirements: { installer: 'uv' } })
    handlers = [
      pythonsWithPip(['python3']),
      (cmd, args) =>
        cmd === 'uv' && args.includes('install')
          ? failure({
              code: 1,
              stderr:
                'Using CPython 3.13.18 interpreter at: /usr/local/bin/python\n  × No solution found when resolving dependencies:\n  ╰─▶ Because orjson==2.0.6 has no wheels with a matching Python ABI tag\n      (e.g., `cp315`) and you require orjson==2.0.6, we can conclude that your\n      requirements are unsatisfiable.\n\nhint: You require CPython 3.15 (`cp315`), but we only found wheels for `orjson` (v2.0.6) with the following Python ABI tags: `cp35m`, `cp36m`, `cp37m`\n',
            })
          : undefined,
    ]
    await expect(webApp(plugin)).rejects.toMatchObject({
      code: 'WEB_APPS_PYTHON_WHEEL_MISSING',
      message: expect.stringContaining('needs orjson==2.0.6, which publishes'),
    })
  })
})

describe('web app installs in Docker', () => {
  const dockerRun = () => installCalls().find(([cmd]) => cmd === 'docker')

  it('use the arm64 build image, --platform linux/arm64 and its own python', async () => {
    const { plugin } = makeService({
      pythonRequirements: { dockerizePip: true, useDownloadCache: false },
    })
    await webApp(plugin)
    const [, args] = dockerRun()
    expect(args.slice(0, 4)).toEqual([
      'run',
      '--rm',
      '--platform',
      'linux/arm64',
    ])
    expect(args).toContain('public.ecr.aws/sam/build-python3.15:latest-arm64')
    const script = args.join(' ')
    expect(script).toContain('python -m pip install')
    expect(script).not.toContain('python3.12')
    expect(script).not.toContain('--only-binary')
    expect(script).not.toContain('--platform manylinux')
    // The default image is named after the runtime, so its Python matches.
    expect(script).not.toContain('SLS_PYTHON_VERSION_MISMATCH')
  })

  it('a user dockerImage runs as linux/arm64, without binary-only flags', async () => {
    const { plugin } = makeService({
      pythonRequirements: {
        dockerizePip: true,
        dockerImage: 'my/builder:1',
        useDownloadCache: false,
      },
    })
    await webApp(plugin)
    const [, args] = dockerRun()
    expect(args).toContain('my/builder:1')
    expect(args).not.toContain(
      'public.ecr.aws/sam/build-python3.15:latest-arm64',
    )
    expect(args.slice(0, 4)).toEqual([
      'run',
      '--rm',
      '--platform',
      'linux/arm64',
    ])
    const script = args.join(' ')
    expect(script).toContain('python -m pip install --target')
    expect(script).not.toContain('--only-binary')
    expect(script).not.toContain('manylinux')
    expect(script).not.toContain('--python-version')
  })

  it("a user dockerImage first checks that the image's Python is the runtime's, in the same container", async () => {
    const { plugin } = makeService({
      pythonRequirements: {
        dockerizePip: true,
        dockerImage: 'my/builder:1',
        useDownloadCache: false,
      },
    })
    await webApp(plugin)
    const dockerCalls = spawnMock.mock.calls.filter(([cmd]) => cmd === 'docker')
    expect(dockerCalls).toHaveLength(1)
    const [, args] = dockerCalls[0]
    const shIndex = args.indexOf('/bin/sh')
    expect(args.slice(shIndex, shIndex + 2)).toEqual(['/bin/sh', '-c'])
    const script = args[shIndex + 2]
    expect(script).toMatch(
      /^python -c "import sys; v=sys.version_info\[:2\]; sys.exit\(0 if v==\(3, 15\) else 'SLS_PYTHON_VERSION_MISMATCH %d\.%d' % v\)" && python -m pip install /,
    )
  })

  it('in a user dockerImage, an explicit pythonBin runs pip and the version check', async () => {
    const { plugin } = makeService({
      pythonRequirements: {
        dockerizePip: true,
        dockerImage: 'my/builder:1',
        pythonBin: 'python3.15',
        useDownloadCache: false,
      },
    })
    await webApp(plugin)
    const [, args] = dockerRun()
    const script = args.join(' ')
    expect(script).toContain('python3.15 -m pip install --target')
    expect(script).toMatch(/python3\.15 -c "import sys;.*v==\(3, 15\)/)
  })

  it('in a user dockerImage, uv installs for the interpreter the version check ran', async () => {
    const { plugin } = makeService({
      pythonRequirements: {
        dockerizePip: true,
        dockerImage: 'my/builder:1',
        installer: 'uv',
        pythonBin: 'python3.15',
        useDownloadCache: false,
      },
    })
    await webApp(plugin)
    const [, args] = dockerRun()
    const script = args.join(' ')
    expect(script).toMatch(/python3\.15 -c "import sys;.*v==\(3, 15\)/)
    expect(script).toContain('uv pip install --python python3.15 ')
  })

  it('a user dockerImage whose Python matches the runtime installs', async () => {
    const { plugin } = makeService({
      pythonRequirements: {
        dockerizePip: true,
        dockerImage: 'public.ecr.aws/sam/build-python3.15:latest-arm64',
        useDownloadCache: false,
      },
    })
    await expect(webApp(plugin)).resolves.toBeTruthy()
  })

  it.each([
    [
      { dockerImage: 'public.ecr.aws/sam/build-python3.13:latest-arm64' },
      'the Docker image "public.ecr.aws/sam/build-python3.13:latest-arm64" runs Python 3.13 (python)',
    ],
    [
      { dockerFile: 'Dockerfile', pythonBin: 'python3.13' },
      'the Docker image built from "Dockerfile" runs Python 3.13 (python3.13)',
    ],
  ])(
    "map an image Python other than the runtime's to WEB_APPS_PYTHON_DOCKER_PYTHON_MISMATCH (%o)",
    async (settings, image) => {
      const { plugin } = makeService({
        files: { 'requirements.txt': 'fastapi\n', Dockerfile: 'FROM x\n' },
        pythonRequirements: {
          dockerizePip: true,
          useDownloadCache: false,
          ...settings,
        },
      })
      handlers = [
        (cmd, args) =>
          cmd === 'docker' && args[0] === 'run'
            ? failure({ code: 1, stderr: 'SLS_PYTHON_VERSION_MISMATCH 3.13\n' })
            : undefined,
      ]
      await expect(webApp(plugin)).rejects.toMatchObject({
        code: 'WEB_APPS_PYTHON_DOCKER_PYTHON_MISMATCH',
        message: `Web app "api" runs on python3.15, but ${image}, so its packages would not load on Lambda. Use an image with Python 3.15, for example public.ecr.aws/sam/build-python3.15:latest-arm64, or set custom.pythonRequirements.pythonBin to its Python 3.15.`,
      })
    },
  )

  it('the default image runs its own python, whatever pythonBin says', async () => {
    const { plugin } = makeService({
      pythonRequirements: {
        dockerizePip: true,
        pythonBin: 'python3.13',
        useDownloadCache: false,
      },
    })
    await webApp(plugin)
    const [, args] = dockerRun()
    const script = args.join(' ')
    // On Linux the install is followed by chown, so the commands run in a
    // shell; elsewhere pip is the only command and runs as is.
    expect(script).toContain(
      `public.ecr.aws/sam/build-python3.15:latest-arm64 ${
        process.platform === 'linux' ? '/bin/sh -c ' : ''
      }python -m pip install`,
    )
    expect(script).not.toContain('python3.13')
    expect(script).not.toContain('SLS_PYTHON_VERSION_MISMATCH')
  })

  it('a user dockerFile is built and run as linux/arm64, without binary-only flags', async () => {
    const { plugin } = makeService({
      files: { 'requirements.txt': 'fastapi\n', Dockerfile: 'FROM x\n' },
      pythonRequirements: {
        dockerizePip: true,
        dockerFile: 'Dockerfile',
        dockerBuildCmdExtraArgs: ['--build-arg', 'A=1'],
        useDownloadCache: false,
      },
    })
    await webApp(plugin)
    const dockerCalls = spawnMock.mock.calls.filter(([cmd]) => cmd === 'docker')
    const build = dockerCalls.find(([, args]) => args[0] === 'build')
    expect(build[1]).toEqual([
      'build',
      '-f',
      'Dockerfile',
      '-t',
      'sls-py-reqs-custom',
      '--platform',
      'linux/arm64',
      '--build-arg',
      'A=1',
      '.',
    ])
    const [, args] = dockerCalls.find(([, a]) => a[0] === 'run')
    expect(args).toContain('sls-py-reqs-custom')
    expect(args.slice(0, 4)).toEqual([
      'run',
      '--rm',
      '--platform',
      'linux/arm64',
    ])
    expect(args.join(' ')).toContain('python -m pip install --target')
    expect(args.join(' ')).not.toContain('--only-binary')
  })

  it('map a user dockerImage without linux/arm64 to WEB_APPS_PYTHON_DOCKER_IMAGE_NOT_ARM64', async () => {
    const { plugin } = makeService({
      pythonRequirements: {
        dockerizePip: true,
        dockerImage: 'public.ecr.aws/sam/build-python3.13:latest-x86_64',
        useDownloadCache: false,
      },
    })
    handlers = [
      (cmd, args) =>
        cmd === 'docker' && args[0] === 'run'
          ? failure({ code: 125, stderr: DOCKER_RUN_AMD64_IMAGE })
          : undefined,
    ]
    await expect(webApp(plugin)).rejects.toMatchObject({
      code: 'WEB_APPS_PYTHON_DOCKER_IMAGE_NOT_ARM64',
      message:
        'Web app "api" installs its Python packages in Docker image "public.ecr.aws/sam/build-python3.13:latest-x86_64", which has no linux/arm64 variant. Use an arm64 or multi-arch image (for example public.ecr.aws/sam/build-python3.15:latest-arm64), or remove dockerImage/dockerFile to use the default.',
    })
  })

  it.each([
    ['no matching manifest for linux/arm64 in the manifest list entries'],
    [
      'image with reference my/builder:1 was found but does not match the specified platform: wanted linux/arm64, actual: linux/amd64',
    ],
  ])('map older Docker wording "%s" too', async (stderr) => {
    const { plugin } = makeService({
      pythonRequirements: {
        dockerizePip: true,
        dockerImage: 'my/builder:1',
        useDownloadCache: false,
      },
    })
    handlers = [
      (cmd) => (cmd === 'docker' ? failure({ code: 125, stderr }) : undefined),
    ]
    await expect(webApp(plugin)).rejects.toMatchObject({
      code: 'WEB_APPS_PYTHON_DOCKER_IMAGE_NOT_ARM64',
    })
  })

  it('a dockerFile on an amd64-only base image stops with WEB_APPS_PYTHON_DOCKER_IMAGE_NOT_ARM64', async () => {
    // docker build succeeds with only a warning, and the image it tags as
    // arm64 runs amd64 code: pip in it would install x86_64 packages.
    const { plugin } = makeService({
      files: { 'requirements.txt': 'fastapi\n', Dockerfile: 'FROM x\n' },
      pythonRequirements: {
        dockerizePip: true,
        dockerFile: 'Dockerfile',
        useDownloadCache: false,
      },
    })
    handlers = [
      (cmd, args) =>
        cmd === 'docker' && args[0] === 'build'
          ? {
              stdoutBuffer: Buffer.from(''),
              stderrBuffer: Buffer.from(DOCKER_BUILD_AMD64_BASE),
            }
          : undefined,
    ]
    await expect(webApp(plugin)).rejects.toMatchObject({
      code: 'WEB_APPS_PYTHON_DOCKER_IMAGE_NOT_ARM64',
      message:
        'Web app "api" installs its Python packages in the Docker image built from "Dockerfile", which has no linux/arm64 variant. Use an arm64 or multi-arch image (for example public.ecr.aws/sam/build-python3.15:latest-arm64), or remove dockerImage/dockerFile to use the default.',
    })
    expect(
      spawnMock.mock.calls.some(
        ([cmd, args]) => cmd === 'docker' && args[0] === 'run',
      ),
    ).toBe(false)
  })

  it('map exec format error while building a user dockerFile to WEB_APPS_PYTHON_DOCKER_ARM64', async () => {
    const { plugin } = makeService({
      files: { 'requirements.txt': 'fastapi\n', Dockerfile: 'FROM x\n' },
      pythonRequirements: {
        dockerizePip: true,
        dockerFile: 'Dockerfile',
        useDownloadCache: false,
      },
    })
    handlers = [
      (cmd, args) =>
        cmd === 'docker' && args[0] === 'build'
          ? failure({
              code: 1,
              stderr: 'exec /bin/sh: exec format error',
            })
          : undefined,
    ]
    await expect(webApp(plugin)).rejects.toMatchObject({
      code: 'WEB_APPS_PYTHON_DOCKER_ARM64',
    })
  })

  it('map exec format error in a user dockerImage to WEB_APPS_PYTHON_DOCKER_ARM64', async () => {
    const { plugin } = makeService({
      pythonRequirements: {
        dockerizePip: true,
        dockerImage: 'my/builder:1',
        useDownloadCache: false,
      },
    })
    handlers = [
      (cmd) =>
        cmd === 'docker'
          ? failure({ code: 1, stderr: 'exec /bin/sh: exec format error' })
          : undefined,
    ]
    await expect(webApp(plugin)).rejects.toMatchObject({
      code: 'WEB_APPS_PYTHON_DOCKER_ARM64',
    })
  })

  it('map exec format error to WEB_APPS_PYTHON_DOCKER_ARM64', async () => {
    const { plugin } = makeService({
      pythonRequirements: { dockerizePip: true, useDownloadCache: false },
    })
    handlers = [
      (cmd) =>
        cmd === 'docker'
          ? failure({
              code: 1,
              stderr: 'exec /usr/bin/uname: exec format error',
            })
          : undefined,
    ]
    await expect(webApp(plugin)).rejects.toMatchObject({
      code: 'WEB_APPS_PYTHON_DOCKER_ARM64',
      message: expect.stringMatching(
        /^Docker can't run the Linux arm64 build image on this \S+ machine\. Turn on arm64 emulation in Docker \(Docker Desktop has it; on Linux, install QEMU binfmt handlers\), or remove dockerizePip to download arm64 wheels without Docker\.$/,
      ),
    })
  })
})

describe('agent installs', () => {
  const agentService = (extra = {}) =>
    makeService({
      provider: { name: 'aws', runtime: 'python3.12' },
      ai: {
        agents: {
          assistant: { handler: 'agent.py', runtime: 'python3.13' },
        },
      },
      ...extra,
    })

  it('pass both manylinux tags and run a local Python, not provider.runtime', async () => {
    const { plugin, servicePath } = agentService()
    await installAllRequirements.call(plugin)
    const [[cmd, args]] = installCalls()
    expect(cmd).toBe('python3')
    expect(args.slice(3, 3 + ARM64_PIP_FLAGS('3.13').length)).toEqual(
      ARM64_PIP_FLAGS('3.13'),
    )
    const folder = args[args.indexOf('--target') + 1]
    expect(path.basename(folder)).toMatch(/_arm64_python3\.13_binary_slspyc$/)
    expectSameInstall(
      path.join(servicePath, '.serverless', 'agent-assistant', 'requirements'),
      folder,
    )
  })

  it('Docker with the default image runs natively for arm64, not binary-only', async () => {
    const { plugin } = agentService({
      pythonRequirements: { dockerizePip: true, useDownloadCache: false },
    })
    await installAllRequirements.call(plugin)
    const [, args] = installCalls().find(([cmd]) => cmd === 'docker')
    expect(args.slice(0, 4)).toEqual([
      'run',
      '--rm',
      '--platform',
      'linux/arm64',
    ])
    expect(args).toContain('public.ecr.aws/sam/build-python3.13:latest-arm64')
    expect(args.join(' ')).not.toContain('--only-binary')
  })

  it('Docker with a user dockerImage runs as linux/arm64, not binary-only', async () => {
    const { plugin } = agentService({
      pythonRequirements: {
        dockerizePip: true,
        dockerImage: 'my/builder:1',
        useDownloadCache: false,
      },
    })
    await installAllRequirements.call(plugin)
    const [, args] = installCalls().find(([cmd]) => cmd === 'docker')
    expect(args).toContain('my/builder:1')
    expect(args.slice(0, 4)).toEqual([
      'run',
      '--rm',
      '--platform',
      'linux/arm64',
    ])
    expect(args.join(' ')).toContain('python -m pip install --target')
    expect(args.join(' ')).not.toContain('--only-binary')
    expect(args.join(' ')).not.toContain('manylinux')
  })

  it('Docker with a user dockerFile builds and runs as linux/arm64 with the set pythonBin', async () => {
    const { plugin } = agentService({
      files: { 'requirements.txt': 'fastapi\n', Dockerfile: 'FROM x\n' },
      pythonRequirements: {
        dockerizePip: true,
        dockerFile: 'Dockerfile',
        pythonBin: 'python3.13',
        useDownloadCache: false,
      },
    })
    await installAllRequirements.call(plugin)
    const dockerCalls = spawnMock.mock.calls.filter(([cmd]) => cmd === 'docker')
    const [, build] = dockerCalls.find(([, args]) => args[0] === 'build')
    expect(build.slice(5, 7)).toEqual(['--platform', 'linux/arm64'])
    const [, args] = dockerCalls.find(([, a]) => a[0] === 'run')
    expect(args.slice(2, 4)).toEqual(['--platform', 'linux/arm64'])
    expect(args.join(' ')).toContain('python3.13 -m pip install --target')
    expect(args.join(' ')).toMatch(/python3\.13 -c "import sys;.*v==\(3, 13\)/)
    expect(args.join(' ')).not.toContain('--only-binary')
  })

  it("Docker with a user dockerImage whose Python is not the agent's runtime gets PYTHON_REQUIREMENTS_DOCKER_PYTHON_MISMATCH", async () => {
    const { plugin } = agentService({
      pythonRequirements: {
        dockerizePip: true,
        dockerImage: 'public.ecr.aws/sam/build-python3.12:latest-arm64',
        useDownloadCache: false,
      },
    })
    handlers = [
      (cmd, args) =>
        cmd === 'docker' && args[0] === 'run'
          ? failure({ code: 1, stderr: 'SLS_PYTHON_VERSION_MISMATCH 3.12\n' })
          : undefined,
    ]
    await expect(installAllRequirements.call(plugin)).rejects.toMatchObject({
      code: 'PYTHON_REQUIREMENTS_DOCKER_PYTHON_MISMATCH',
      message:
        'Agent "assistant" runs on python3.13, but the Docker image "public.ecr.aws/sam/build-python3.12:latest-arm64" runs Python 3.12 (python), so its packages would not load on Lambda. Use an image with Python 3.13, for example public.ecr.aws/sam/build-python3.13:latest-arm64, or set custom.pythonRequirements.pythonBin to its Python 3.13.',
    })
  })

  it('Docker with the default image does not check the Python version', async () => {
    const { plugin } = agentService({
      pythonRequirements: { dockerizePip: true, useDownloadCache: false },
    })
    await installAllRequirements.call(plugin)
    const [, args] = installCalls().find(([cmd]) => cmd === 'docker')
    expect(args.join(' ')).not.toContain('SLS_PYTHON_VERSION_MISMATCH')
  })

  it('a user dockerImage without linux/arm64 gets PYTHON_REQUIREMENTS_DOCKER_IMAGE_NOT_ARM64', async () => {
    const { plugin } = agentService({
      pythonRequirements: {
        dockerizePip: true,
        dockerImage: 'public.ecr.aws/sam/build-python3.13:latest-x86_64',
        useDownloadCache: false,
      },
    })
    handlers = [
      (cmd) =>
        cmd === 'docker'
          ? failure({ code: 125, stderr: DOCKER_RUN_AMD64_IMAGE })
          : undefined,
    ]
    await expect(installAllRequirements.call(plugin)).rejects.toMatchObject({
      code: 'PYTHON_REQUIREMENTS_DOCKER_IMAGE_NOT_ARM64',
      message:
        'Agent "assistant" installs its Python packages in Docker image "public.ecr.aws/sam/build-python3.13:latest-x86_64", which has no linux/arm64 variant. Use an arm64 or multi-arch image (for example public.ecr.aws/sam/build-python3.13:latest-arm64), or remove dockerImage/dockerFile to use the default.',
    })
  })

  it('a dockerFile on an amd64-only base image gets PYTHON_REQUIREMENTS_DOCKER_IMAGE_NOT_ARM64', async () => {
    const { plugin } = agentService({
      files: { 'requirements.txt': 'fastapi\n', Dockerfile: 'FROM x\n' },
      pythonRequirements: {
        dockerizePip: true,
        dockerFile: 'Dockerfile',
        useDownloadCache: false,
      },
    })
    handlers = [
      (cmd, args) =>
        cmd === 'docker' && args[0] === 'build'
          ? {
              stdoutBuffer: Buffer.from(''),
              stderrBuffer: Buffer.from(DOCKER_BUILD_AMD64_BASE),
            }
          : undefined,
    ]
    await expect(installAllRequirements.call(plugin)).rejects.toMatchObject({
      code: 'PYTHON_REQUIREMENTS_DOCKER_IMAGE_NOT_ARM64',
    })
  })

  it('a missing interpreter gets a neutral message', async () => {
    const { plugin } = agentService()
    handlers = [pythonsWithPip([])]
    if (process.platform === 'win32') return
    await expect(installAllRequirements.call(plugin)).rejects.toMatchObject({
      code: 'PYTHON_REQUIREMENTS_PYTHON_NOT_FOUND',
      message:
        'Agent "assistant" needs a local Python 3 with pip to download its dependencies, and none was found (tried python3, python). Install Python 3, activate a virtual environment, or set custom.pythonRequirements.pythonBin.',
    })
  })

  it('a missing wheel gets a neutral code', async () => {
    const { plugin } = agentService()
    handlers = [
      pythonsWithPip(['python3']),
      (cmd, args) =>
        args.includes('install') && !args.includes('help')
          ? failure({
              code: 1,
              stderr:
                'ERROR: Could not find a version that satisfies the requirement orjson (from versions: none)\n',
            })
          : undefined,
    ]
    await expect(installAllRequirements.call(plugin)).rejects.toMatchObject({
      code: 'PYTHON_REQUIREMENTS_WHEEL_MISSING',
      message:
        'Agent "assistant" needs orjson, which publishes no wheel for Linux arm64 and Python 3.13 (it may ship source only). Use a version that publishes one, remove it, or build in Docker (custom.pythonRequirements.dockerizePip: true).',
    })
  })

  it("uv's output for an unpinned requirement gets the neutral code", async () => {
    const { plugin } = agentService({
      pythonRequirements: { installer: 'uv' },
    })
    handlers = [
      pythonsWithPip(['python3']),
      (cmd, args) =>
        cmd === 'uv' && args.includes('install')
          ? failure({ code: 1, stderr: UV_UNPINNED_ORJSON })
          : undefined,
    ]
    await expect(installAllRequirements.call(plugin)).rejects.toMatchObject({
      code: 'PYTHON_REQUIREMENTS_WHEEL_MISSING',
      message: expect.stringContaining(
        'Agent "assistant" needs orjson, which publishes no wheel',
      ),
    })
  })
})
