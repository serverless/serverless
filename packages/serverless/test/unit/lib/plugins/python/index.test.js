/**
 * The built-in Python packaging and web apps: when it loads, what it
 * installs without a custom.pythonRequirements block, and how a Python web
 * app's dependencies reach its zip. Child processes are mocked: pip "installs"
 * by writing a package into its --target folder.
 */
import {
  jest,
  describe,
  it,
  expect,
  beforeAll,
  beforeEach,
  afterAll,
} from '@jest/globals'
import fs from 'fs'
import os from 'os'
import path from 'path'
import JSZip from 'jszip'

let handlers = []
const spawnMock = jest.fn(async (cmd, args = [], opts = {}) => {
  for (const handler of handlers) {
    const result = handler(cmd, args, opts)
    if (result instanceof Error) throw result
    if (result !== undefined) return result
  }
  return { stdoutBuffer: Buffer.from(''), stderrBuffer: Buffer.from('') }
})

jest.unstable_mockModule('child-process-ext/spawn.js', () => ({
  default: spawnMock,
}))

const ServerlessPythonRequirements = (
  await import('../../../../../lib/plugins/python/index.js')
).default
const { default: commandsSchema } =
  await import('../../../../../lib/cli/commands-schema.js')

const out = (text) => ({
  stdoutBuffer: Buffer.from(text),
  stderrBuffer: Buffer.from(''),
})

// python3 has pip; pip install writes `<package>/__init__.py` and an aarch64
// extension module into its --target folder for every requirement.
const fakeMachine = (cmd, args) => {
  if (args[0] === '-m' && args[1] === 'pip' && args[2] === '--version') {
    return cmd === 'python3'
      ? out('pip 24.0 from /usr/lib/python3/dist-packages/pip (python 3.13)')
      : Object.assign(new Error('not found'), { code: 'ENOENT' })
  }
  if (args[0] === '-m' && args[1] === 'pip' && args[2] === 'help') {
    return out('')
  }
  if (cmd === 'uv' && args[0] === '--version') return out('uv 0.11.32')
  const target = args.includes('--target')
    ? args[args.indexOf('--target') + 1]
    : null
  if (target && args.includes('install')) {
    const reqs = fs
      .readFileSync(args[args.indexOf('-r') + 1], 'utf8')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
    for (const req of reqs) {
      const pkg = req.split(/[=<>~ ]/)[0]
      fs.mkdirSync(path.join(target, pkg), { recursive: true })
      fs.writeFileSync(path.join(target, pkg, '__init__.py'), '')
      fs.writeFileSync(
        path.join(target, pkg, '_core.cpython-315-aarch64-linux-gnu.so'),
        'ELF',
      )
    }
    return out('')
  }
  return undefined
}

const installCalls = () =>
  spawnMock.mock.calls.filter(
    ([, args]) => args.includes('install') && !args.includes('help'),
  )

const dirs = []
const savedEnv = {}
beforeAll(() => {
  savedEnv.VIRTUAL_ENV = process.env.VIRTUAL_ENV
  for (const name of ['XDG_CACHE_HOME', 'HOME', 'LOCALAPPDATA']) {
    savedEnv[name] = process.env[name]
  }
  delete process.env.VIRTUAL_ENV
})
afterAll(() => {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true })
})
beforeEach(() => {
  spawnMock.mockClear()
  handlers = [fakeMachine]
  // Without the block there is no cacheLocation: keep the static cache of
  // fake installs out of the user's cache directory, one per test.
  const cacheHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sls-py-cache-'))
  dirs.push(cacheHome)
  // (read per platform: XDG_CACHE_HOME, HOME on macOS, LOCALAPPDATA)
  process.env.XDG_CACHE_HOME = cacheHome
  if (process.platform === 'darwin') process.env.HOME = cacheHome
  if (process.platform === 'win32') process.env.LOCALAPPDATA = cacheHome
})

/**
 * A service directory with `files`, and a web app zip for each entry of
 * `zips` at .serverless/webapps/<name>.zip, as packaging writes it.
 */
async function makeService({
  files = {},
  zips = {},
  provider = { name: 'aws' },
  custom,
  functions = {},
  webApps = {},
  ai,
  options = {},
} = {}) {
  const servicePath = fs.mkdtempSync(path.join(os.tmpdir(), 'sls-py-index-'))
  dirs.push(servicePath)
  for (const [name, contents] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(servicePath, name)), {
      recursive: true,
    })
    fs.writeFileSync(path.join(servicePath, name), contents)
  }
  for (const [name, entries] of Object.entries(zips)) {
    const zip = new JSZip()
    for (const [entry, contents] of Object.entries(entries)) {
      zip.file(entry, contents)
    }
    const zipPath = path.join(
      servicePath,
      '.serverless',
      'webapps',
      `${name}.zip`,
    )
    fs.mkdirSync(path.dirname(zipPath), { recursive: true })
    fs.writeFileSync(zipPath, await zip.generateAsync({ type: 'nodebuffer' }))
  }
  const serverless = {
    config: { servicePath },
    serviceDir: servicePath,
    service: {
      provider,
      functions,
      webApps,
      ...(ai && { ai }),
      ...(custom !== undefined && { custom }),
      package: {},
    },
    cli: { log: jest.fn() },
    processedInput: { options },
  }
  const log = { info: jest.fn(), warning: jest.fn() }
  const progress = {
    get: () => ({ update: jest.fn(), remove: jest.fn(), notice: jest.fn() }),
  }
  const plugin = new ServerlessPythonRequirements(serverless, options, {
    log,
    progress,
  })
  return { plugin, serverless, servicePath, log }
}

const zipEntries = async (servicePath, name) => {
  const zip = await JSZip.loadAsync(
    fs.readFileSync(
      path.join(servicePath, '.serverless', 'webapps', `${name}.zip`),
    ),
  )
  return Object.values(zip.files)
    .filter((file) => !file.dir)
    .map((file) => file.name)
    .sort()
}

describe('shouldLoad', () => {
  const shouldLoad = (service, log) =>
    ServerlessPythonRequirements.shouldLoad({
      serverless: { service, cli: { log: jest.fn() } },
      log,
    })

  it('stays off for a service with neither the block nor a Python web app', () => {
    expect(shouldLoad({ provider: { runtime: 'python3.12' } })).toBe(false)
    expect(shouldLoad({ webApps: { web: { entry: 'src/server.js' } } })).toBe(
      false,
    )
  })

  it('loads for a Python web app without the block', () => {
    expect(shouldLoad({ webApps: { api: { entry: 'src/main.py:app' } } })).toBe(
      true,
    )
  })

  it('reads web apps from the configuration input too', () => {
    expect(
      ServerlessPythonRequirements.shouldLoad({
        serverless: {
          service: {},
          configurationInput: { webApps: { api: { entry: 'main.py:app' } } },
        },
      }),
    ).toBe(true)
  })

  it('loads with the block, as before', () => {
    expect(shouldLoad({ custom: { pythonRequirements: {} } })).toBe(true)
    expect(shouldLoad({ custom: { pythonRequirements: true } })).toBe(true)
  })

  it.each([
    ['false', false],
    ['enabled: false', { enabled: false }],
  ])('pythonRequirements %s turns it off for web apps too', (_title, value) => {
    const log = { info: jest.fn() }
    expect(
      shouldLoad(
        {
          custom: { pythonRequirements: value },
          webApps: { api: { entry: 'src/main.py:app' } },
        },
        log,
      ),
    ).toBe(false)
    expect(log.info).toHaveBeenCalled()
  })
})

describe('without custom.pythonRequirements', () => {
  const pythonFunctionsAndAgents = {
    provider: { name: 'aws', runtime: 'python3.12' },
    functions: { worker: { handler: 'worker.handler' } },
    ai: {
      agents: { assistant: { handler: 'agent.py', runtime: 'python3.13' } },
    },
    webApps: { api: { entry: 'src/main.py:app' } },
  }

  it('targets no functions and no agents', async () => {
    const { plugin } = await makeService(pythonFunctionsAndAgents)
    expect(plugin.targetFuncs).toEqual([])
    expect(plugin.targetAgents).toEqual([])
    expect(plugin.targetWebApps.map(({ name }) => name)).toEqual(['api'])
  })

  it('leaves function and agent packaging alone', async () => {
    const { plugin } = await makeService({
      ...pythonFunctionsAndAgents,
      files: {
        'requirements.txt': 'fastapi\n',
        'src/main.py': 'app = None\n',
        'uv.lock': '',
      },
      zips: { api: { 'src/main.py': 'app = None\n' } },
    })
    await plugin.hooks['before:package:createDeploymentArtifacts']()
    // Nothing ran for functions or agents: no uv export, no install.
    expect(spawnMock).not.toHaveBeenCalled()
  })

  it('with the block, functions and agents are targeted as before', async () => {
    const { plugin } = await makeService({
      ...pythonFunctionsAndAgents,
      custom: { pythonRequirements: {} },
    })
    expect(plugin.targetFuncs).toHaveLength(1)
    expect(plugin.targetAgents.map(({ name }) => name)).toEqual(['assistant'])
  })
})

describe('targetWebApps', () => {
  it('takes Python web apps that the Framework packages', async () => {
    const { plugin } = await makeService({
      provider: { name: 'aws', runtime: 'python3.12' },
      webApps: {
        api: { entry: 'src/main.py:app' },
        site: { entry: 'app.py:app', module: './web/', runtime: 'python3.16' },
        node: { entry: 'src/server.js' },
        prebuilt: {
          entry: 'main.py:app',
          package: { artifact: 'dist/api.zip' },
        },
        ready: { entry: 'main.py:app', build: false },
      },
    })
    expect(plugin.targetWebApps).toEqual([
      { name: 'api', module: '.', runtime: 'python3.15' },
      { name: 'site', module: 'web', runtime: 'python3.16' },
    ])
  })
})

describe('Python web app dependencies', () => {
  const afterArtifacts = (plugin) =>
    plugin.hooks['after:package:createDeploymentArtifacts']()

  it('install for Linux arm64 and go into the web app zip root', async () => {
    const { plugin, servicePath } = await makeService({
      webApps: { api: { entry: 'src/main.py:app' } },
      files: { 'requirements.txt': 'fastapi\n' },
      zips: {
        api: { 'src/main.py': 'app = None\n', 'requirements.txt': 'fastapi\n' },
      },
    })
    await afterArtifacts(plugin)

    const [[cmd, args]] = installCalls()
    expect(cmd).toBe('python3')
    expect(args).toEqual(
      expect.arrayContaining([
        'manylinux_2_28_aarch64',
        '--python-version',
        '3.15',
        '--only-binary=:all:',
      ]),
    )
    expect(await zipEntries(servicePath, 'api')).toEqual(
      expect.arrayContaining([
        'src/main.py',
        'fastapi/__init__.py',
        'fastapi/_core.cpython-315-aarch64-linux-gnu.so',
      ]),
    )
  })

  it("leave out the install folder's own files and keep the user's requirements.txt", async () => {
    // uv writes a .lock file into its --target folder.
    handlers = [
      (cmd, args) => {
        if (!args.includes('--target') || !args.includes('install')) return
        fs.writeFileSync(
          path.join(args[args.indexOf('--target') + 1], '.lock'),
          '',
        )
        return undefined
      },
      fakeMachine,
    ]
    const userRequirements = '# web dependencies\nfastapi  # the app\n'
    const { plugin, servicePath } = await makeService({
      webApps: { api: { entry: 'main.py:app' } },
      files: { 'requirements.txt': userRequirements },
      zips: {
        api: {
          'main.py': 'app = None\n',
          'requirements.txt': userRequirements,
        },
      },
    })
    await afterArtifacts(plugin)
    const entries = await zipEntries(servicePath, 'api')
    expect(entries).toEqual([
      'fastapi/__init__.py',
      'fastapi/_core.cpython-315-aarch64-linux-gnu.so',
      'main.py',
      'requirements.txt',
    ])
    const zip = await JSZip.loadAsync(
      fs.readFileSync(
        path.join(servicePath, '.serverless', 'webapps', 'api.zip'),
      ),
    )
    expect(await zip.file('requirements.txt').async('string')).toBe(
      userRequirements,
    )
  })

  it('with module, come from the module directory', async () => {
    const { plugin, servicePath } = await makeService({
      webApps: { site: { entry: 'app.py:app', module: 'web' } },
      files: {
        'requirements.txt': 'fastapi\n',
        'web/requirements.txt': 'flask\n',
      },
      // packaging wrote the module directory as the zip root
      zips: { site: { 'app.py': 'app = None\n' } },
    })
    await afterArtifacts(plugin)
    const entries = await zipEntries(servicePath, 'site')
    expect(entries).toEqual(
      expect.arrayContaining(['app.py', 'flask/__init__.py']),
    )
    expect(entries).not.toContain('fastapi/__init__.py')
  })

  it('ignore layer and zip: dependencies always go in the web app zip', async () => {
    const { plugin, servicePath } = await makeService({
      custom: { pythonRequirements: { layer: true, zip: true } },
      webApps: { api: { entry: 'main.py:app' } },
      files: { 'requirements.txt': 'fastapi\n' },
      zips: { api: { 'main.py': 'app = None\n' } },
    })
    await afterArtifacts(plugin)
    const entries = await zipEntries(servicePath, 'api')
    expect(entries).toContain('fastapi/__init__.py')
    expect(entries).not.toContain('.requirements.zip')
    expect(entries).not.toContain('unzip_requirements.py')
  })

  it('leave a web app without requirements as packaged', async () => {
    const { plugin, servicePath } = await makeService({
      webApps: { api: { entry: 'main.py:app' } },
      zips: { api: { 'main.py': 'app = None\n' } },
    })
    await afterArtifacts(plugin)
    expect(installCalls()).toHaveLength(0)
    expect(await zipEntries(servicePath, 'api')).toEqual(['main.py'])
  })

  it('skip build: false and package.artifact web apps', async () => {
    const { plugin } = await makeService({
      webApps: {
        ready: { entry: 'main.py:app', build: false },
        prebuilt: { entry: 'main.py:app', package: { artifact: 'api.zip' } },
      },
      files: { 'requirements.txt': 'fastapi\n' },
      zips: { ready: { 'main.py': '' } },
    })
    await afterArtifacts(plugin)
    expect(installCalls()).toHaveLength(0)
  })

  it('functions with the block and a web app each get their own install', async () => {
    const { plugin, servicePath } = await makeService({
      provider: { name: 'aws', runtime: 'python3.12', architecture: 'arm64' },
      custom: { pythonRequirements: {} },
      functions: { worker: { handler: 'worker.handler' } },
      webApps: { api: { entry: 'main.py:app' } },
      files: { 'requirements.txt': 'fastapi\n', 'worker.py': '' },
      zips: { api: { 'main.py': 'app = None\n' } },
    })
    handlers = [
      (cmd, args) =>
        cmd === 'python3.12' &&
        args[0] === '-m' &&
        args[1] === 'pip' &&
        args[2] === '--version'
          ? out('pip 24.0 (python 3.12)')
          : undefined,
      fakeMachine,
    ]
    await plugin.hooks['before:package:createDeploymentArtifacts']()
    const folders = () =>
      installCalls().map(([, args]) => args[args.indexOf('--target') + 1])
    expect(folders()).toHaveLength(1)
    // The after hook would inject into the function's zip first, which this
    // test doesn't write: run the web app step on its own.
    await plugin.installWebAppsRequirements()
    expect(folders()).toHaveLength(2)
    expect(folders()[0]).not.toBe(folders()[1])
    expect(await zipEntries(servicePath, 'api')).toContain(
      'fastapi/__init__.py',
    )
  })

  it('run the uv export from the module directory', async () => {
    const { plugin, servicePath } = await makeService({
      webApps: { site: { entry: 'app.py:app', module: 'web' } },
      files: { 'web/uv.lock': '', 'web/pyproject.toml': '[project]\n' },
      zips: { site: { 'app.py': '' } },
    })
    handlers = [
      (cmd, args, opts) => {
        if (cmd === 'uv' && args[0] === 'export') {
          const outPath = args[args.indexOf('-o') + 1]
          fs.mkdirSync(path.dirname(outPath), { recursive: true })
          fs.writeFileSync(outPath, 'flask\n')
          expect(opts.cwd).toBe(path.join(servicePath, 'web'))
          return out('')
        }
        return undefined
      },
      fakeMachine,
    ]
    await afterArtifacts(plugin)
    const exportCall = spawnMock.mock.calls.find(
      ([cmd, args]) => cmd === 'uv' && args[0] === 'export',
    )
    expect(exportCall[1][exportCall[1].indexOf('-o') + 1]).toBe(
      path.join(servicePath, '.serverless', 'web', 'requirements.txt'),
    )
    expect(await zipEntries(servicePath, 'site')).toContain('flask/__init__.py')
  })

  it('run pipenv from the module directory', async () => {
    const { plugin, servicePath } = await makeService({
      webApps: { site: { entry: 'app.py:app', module: 'web' } },
      files: { 'web/Pipfile': '' },
      zips: { site: { 'app.py': '' } },
    })
    handlers = [
      (cmd, args, opts) => {
        if (cmd !== 'pipenv') return undefined
        if (args[0] === '--version') return out('pipenv, version 2024.0.1')
        expect(opts.cwd).toBe(path.join(servicePath, 'web'))
        if (args[0] === 'requirements') return out('flask\n')
        return out('')
      },
      fakeMachine,
    ]
    await afterArtifacts(plugin)
    expect(await zipEntries(servicePath, 'site')).toContain('flask/__init__.py')
  })
})

describe('functions keep reading lock files from the service directory', () => {
  it('uv.lock', async () => {
    const { plugin, servicePath } = await makeService({
      provider: { name: 'aws', runtime: 'python3.12' },
      custom: { pythonRequirements: {} },
      functions: { worker: { handler: 'web/worker.handler', module: 'web' } },
      webApps: { site: { entry: 'app.py:app', module: 'web' } },
      files: { 'uv.lock': '', 'web/uv.lock': '' },
    })
    handlers = [
      (cmd, args) => {
        if (cmd !== 'uv' || args[0] !== 'export') return undefined
        const outPath = args[args.indexOf('-o') + 1]
        fs.mkdirSync(path.dirname(outPath), { recursive: true })
        fs.writeFileSync(outPath, 'fastapi\n')
        return out('')
      },
      fakeMachine,
    ]
    await plugin.hooks['before:package:createDeploymentArtifacts']()
    const exports = spawnMock.mock.calls.filter(
      ([cmd, args]) => cmd === 'uv' && args[0] === 'export',
    )
    expect(exports).toHaveLength(1)
    const [[, args, opts]] = exports
    expect(opts.cwd).toBe(servicePath)
    expect(args[args.indexOf('-o') + 1]).toBe(
      path.join(servicePath, '.serverless', 'requirements.txt'),
    )
    // The function installs what that export wrote (web/uv.lock is the web
    // app's, and is not read).
    const install = spawnMock.mock.calls.find(
      ([, installArgs]) =>
        installArgs.includes('install') && installArgs.includes('-r'),
    )
    expect(install).toBeDefined()
    const requirements = install[1][install[1].indexOf('-r') + 1]
    expect(fs.readFileSync(requirements, 'utf8')).toBe('fastapi\n')
  })
})

describe('hook order', () => {
  it('web app installs run after packaging writes the zip and before compileFunctions hashes it', async () => {
    const { plugin } = await makeService({
      webApps: { api: { entry: 'main.py:app' } },
    })
    const events = commandsSchema.get('package').lifecycleEvents
    expect(events.indexOf('createDeploymentArtifacts')).toBeLessThan(
      events.indexOf('compileFunctions'),
    )
    // package:createDeploymentArtifacts writes .serverless/webapps/<name>.zip;
    // the web-apps plugin hashes it on package:compileFunctions.
    expect(plugin.hooks['after:package:createDeploymentArtifacts']).toEqual(
      expect.any(Function),
    )
  })
})
