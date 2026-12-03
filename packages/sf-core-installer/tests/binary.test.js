const {
  test,
  describe,
  before,
  after,
  beforeEach,
  afterEach,
} = require('node:test')
const assert = require('node:assert/strict')
const os = require('node:os')
const fs = require('node:fs')
const path = require('node:path')
const net = require('node:net')

const { Binary, childExitCode, describeError, install } = require('../binary')
const { getProxyUrl } = require('../proxy')
const { makeKey, signedFiles, startHost } = require('./signed-host')

const PROXY_ENV_KEYS = [
  'HTTP_PROXY',
  'http_proxy',
  'HTTPS_PROXY',
  'https_proxy',
  'NO_PROXY',
  'no_proxy',
  'npm_config_proxy',
  'npm_config_https_proxy',
  'npm_config_noproxy',
]

const savedEnv = {}

beforeEach(() => {
  for (const key of PROXY_ENV_KEYS) {
    savedEnv[key] = process.env[key]
    delete process.env[key]
  }
})

afterEach(() => {
  for (const key of PROXY_ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
})

describe('describeError', () => {
  test('returns the message for a plain error', () => {
    assert.equal(describeError(new Error('boom')), 'boom')
  })

  test('includes both message and code of the cause', () => {
    const error = new Error('fetch failed', {
      cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:9'), {
        code: 'ECONNREFUSED',
      }),
    })
    assert.equal(
      describeError(error),
      'fetch failed: connect ECONNREFUSED 127.0.0.1:9 (ECONNREFUSED)',
    )
  })

  test('includes the code of the root error', () => {
    const error = Object.assign(new Error('boom'), { code: 'EBOOM' })
    assert.equal(describeError(error), 'boom (EBOOM)')
  })

  test('falls back to the error name when the message is empty', () => {
    const error = new AggregateError([
      Object.assign(new Error('x'), { code: 'E1' }),
    ])
    assert.equal(describeError(error), 'AggregateError: x (E1)')
  })

  test('falls back to the cause message when there is no code', () => {
    const error = new Error('fetch failed', {
      cause: new Error('unexpected TLS alert'),
    })
    assert.equal(describeError(error), 'fetch failed: unexpected TLS alert')
  })

  test('walks nested causes', () => {
    const inner = Object.assign(new Error('inner'), { code: 'ETIMEDOUT' })
    const error = new Error('fetch failed', {
      cause: new Error('request to host failed', { cause: inner }),
    })
    assert.equal(
      describeError(error),
      'fetch failed: request to host failed: inner (ETIMEDOUT)',
    )
  })

  test('lists AggregateError sub-errors', () => {
    const aggregate = new AggregateError([
      Object.assign(new Error('a'), { code: 'ECONNREFUSED' }),
      Object.assign(new Error('b'), { code: 'ETIMEDOUT' }),
    ])
    const error = new Error('fetch failed', { cause: aggregate })
    assert.equal(
      describeError(error),
      'fetch failed: AggregateError: a (ECONNREFUSED), b (ETIMEDOUT)',
    )
  })

  test('handles a non-error cause', () => {
    const error = new Error('fetch failed', { cause: 'plain string cause' })
    assert.equal(describeError(error), 'fetch failed: plain string cause')
  })

  test('terminates on a cyclic cause chain', () => {
    const a = new Error('a')
    const b = new Error('b', { cause: a })
    a.cause = b
    assert.equal(describeError(a), 'a: b')
  })

  test('never throws on non-error input', () => {
    assert.equal(typeof describeError(undefined), 'string')
    assert.equal(typeof describeError(null), 'string')
    assert.equal(describeError('oops'), 'oops')
  })
})

describe('getProxyUrl', () => {
  const httpsUrl = 'https://install.serverless.com/installer-builds/x'
  const httpUrl = 'http://install.serverless.com/installer-builds/x'

  test('returns null when no proxy is configured', () => {
    assert.equal(getProxyUrl(httpsUrl), null)
  })

  test('uses HTTPS_PROXY for https urls', () => {
    process.env.HTTPS_PROXY = 'http://proxy:8080'
    assert.equal(getProxyUrl(httpsUrl), 'http://proxy:8080')
  })

  test('uses HTTP_PROXY for http urls', () => {
    process.env.HTTP_PROXY = 'http://proxy:8080'
    assert.equal(getProxyUrl(httpUrl), 'http://proxy:8080')
  })

  test('falls back to npm_config_https_proxy for https urls', () => {
    process.env.npm_config_https_proxy = 'http://npm-proxy:8080'
    assert.equal(getProxyUrl(httpsUrl), 'http://npm-proxy:8080')
  })

  // npm itself resolves https requests as `httpsProxy || proxy`
  test('falls back to npm_config_proxy for https urls (mirrors npm)', () => {
    process.env.npm_config_proxy = 'http://npm-proxy:8080'
    assert.equal(getProxyUrl(httpsUrl), 'http://npm-proxy:8080')
  })

  test('npm_config_https_proxy wins over npm_config_proxy', () => {
    process.env.npm_config_https_proxy = 'http://npm-https-proxy:8080'
    process.env.npm_config_proxy = 'http://npm-proxy:8080'
    assert.equal(getProxyUrl(httpsUrl), 'http://npm-https-proxy:8080')
  })

  test('falls back to npm_config_proxy for http urls', () => {
    process.env.npm_config_proxy = 'http://npm-proxy:8080'
    assert.equal(getProxyUrl(httpUrl), 'http://npm-proxy:8080')
  })

  test('environment variables win over npm config', () => {
    process.env.HTTPS_PROXY = 'http://env-proxy:8080'
    process.env.npm_config_https_proxy = 'http://npm-proxy:8080'
    assert.equal(getProxyUrl(httpsUrl), 'http://env-proxy:8080')
  })

  test('NO_PROXY=* bypasses the proxy', () => {
    process.env.HTTPS_PROXY = 'http://proxy:8080'
    process.env.NO_PROXY = '*'
    assert.equal(getProxyUrl(httpsUrl), null)
  })

  test('NO_PROXY host suffix match bypasses the proxy', () => {
    process.env.HTTPS_PROXY = 'http://proxy:8080'
    process.env.NO_PROXY = 'serverless.com'
    assert.equal(getProxyUrl(httpsUrl), null)
  })

  test('npm_config_noproxy bypasses the proxy', () => {
    process.env.npm_config_https_proxy = 'http://npm-proxy:8080'
    process.env.npm_config_noproxy = 'serverless.com'
    assert.equal(getProxyUrl(httpsUrl), null)
  })

  test('newline-joined npm_config_noproxy (array-form .npmrc) bypasses the proxy', () => {
    process.env.npm_config_https_proxy = 'http://npm-proxy:8080'
    process.env.npm_config_noproxy = 'example.com\n\nserverless.com'
    assert.equal(getProxyUrl(httpsUrl), null)
  })

  test('empty NO_PROXY entries never match', () => {
    process.env.HTTPS_PROXY = 'http://proxy:8080'
    process.env.NO_PROXY = 'example.com,,'
    assert.equal(getProxyUrl(httpsUrl), 'http://proxy:8080')
  })

  test('non-matching NO_PROXY keeps the proxy', () => {
    process.env.HTTPS_PROXY = 'http://proxy:8080'
    process.env.NO_PROXY = 'example.com'
    assert.equal(getProxyUrl(httpsUrl), 'http://proxy:8080')
  })
})

describe('Binary.install', () => {
  let installDirectory
  let host
  let closedPort
  const signer = makeKey()
  const build = Buffer.from('binary-content')

  before(async () => {
    host = await startHost({})
    const unused = net.createServer()
    await new Promise((resolve) => unused.listen(0, '127.0.0.1', resolve))
    closedPort = unused.address().port
    await new Promise((resolve) => unused.close(resolve))
  })

  after(() => host.close())

  // A name "serverless-<os>-<arch>" picks the build for that platform.
  const makeBinary = (url) =>
    new Binary('serverless-test-amd64', url, '0.0.0', {
      installDirectory,
      keys: [signer.key],
    })

  beforeEach(() => {
    installDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-installer-'))
    host.files = signedFiles({
      version: '1.0.0',
      platform: 'test-amd64',
      body: build,
      signer,
    })
  })

  afterEach(() => {
    fs.rmSync(installDirectory, { recursive: true, force: true })
  })

  test('downloads, verifies and writes an executable binary', async () => {
    const binary = makeBinary(host.baseUrl)
    await binary.install(true)
    assert.equal(fs.readFileSync(binary.binaryPath, 'utf8'), 'binary-content')
    // Renamed into place: no partial file is left beside it
    assert.deepEqual(fs.readdirSync(installDirectory), [
      path.basename(binary.binaryPath),
    ])
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(binary.binaryPath).mode & 0o777, 0o755)
    }
  })

  // Several commands can start at once where no postinstall ran (pnpm, Bun,
  // --ignore-scripts): one install must not delete another's download or
  // binary, while leftovers of earlier versions are still cleaned up.
  test("keeps another process's download and removes older binaries", async () => {
    const binary = makeBinary(host.baseUrl)
    const inFlight = path.join(
      installDirectory,
      'serverless-test-amd64-0.0.0.99999.partial',
    )
    const stalePartial = path.join(
      installDirectory,
      'serverless-test-amd64-0.0.0.1.partial',
    )
    const older = path.join(installDirectory, 'serverless-test-amd64-0.0.0-old')
    for (const file of [inFlight, stalePartial, older])
      fs.writeFileSync(file, 'x')
    const dayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000)
    fs.utimesSync(stalePartial, dayAgo, dayAgo)
    await binary.install(true)
    assert.equal(fs.readFileSync(binary.binaryPath, 'utf8'), 'binary-content')
    assert.equal(fs.existsSync(inFlight), true)
    assert.equal(fs.existsSync(stalePartial), false)
    assert.equal(fs.existsSync(older), false)
  })

  test("counts another process's finished install as its own when the rename loses", async () => {
    const binary = makeBinary(host.baseUrl)
    const realRename = fs.renameSync
    fs.renameSync = (from, to) => {
      fs.writeFileSync(to, 'installed by another process')
      const error = new Error('busy')
      error.code = 'EPERM'
      throw error
    }
    try {
      await binary.install(true)
    } finally {
      fs.renameSync = realRename
    }
    assert.equal(
      fs.readFileSync(binary.binaryPath, 'utf8'),
      'installed by another process',
    )
    assert.deepEqual(fs.readdirSync(installDirectory), [
      path.basename(binary.binaryPath),
    ])
  })

  test('skips the download when the binary already exists', async () => {
    host.requests.length = 0
    const binary = makeBinary(host.baseUrl)
    fs.writeFileSync(binary.binaryPath, 'existing')
    await binary.install(true)
    assert.equal(host.requests.length, 0)
    assert.equal(fs.readFileSync(binary.binaryPath, 'utf8'), 'existing')
  })

  test('rejects with the original error on network failure', async () => {
    const binary = makeBinary(`http://127.0.0.1:${closedPort}/installer-builds`)
    await assert.rejects(binary.install(true), (error) => {
      // fetch() adds a "fetch failed" wrapper; the underlying reason must
      // be reported either way
      assert.match(
        describeError(error),
        new RegExp(
          `(^|: )connect ECONNREFUSED 127\\.0\\.0\\.1:${closedPort} \\(ECONNREFUSED\\)$`,
        ),
      )
      return true
    })
    assert.equal(fs.existsSync(binary.binaryPath), false)
  })

  test('refuses a build that does not verify and leaves no binary behind', async () => {
    host.files['/serverless-1.0.0-test-amd64'] = Buffer.from('changed')
    const binary = makeBinary(host.baseUrl)
    await assert.rejects(binary.install(true), {
      code: 'LAUNCHER_SIGNATURE_INVALID',
    })
    assert.equal(fs.existsSync(binary.binaryPath), false)
  })

  test('rejects when the host serves no launcher and leaves no binary behind', async () => {
    host.files = {}
    const binary = makeBinary(host.baseUrl)
    await assert.rejects(binary.install(true), /HTTP 404/)
    assert.equal(fs.existsSync(binary.binaryPath), false)
  })

  test('rejects instead of throwing on an invalid proxy configuration', async () => {
    process.env.HTTPS_PROXY = '://not a url'
    const binary = makeBinary('https://install.serverless.com/installer-builds')
    // A synchronous throw here would escape entrypoint .catch() handlers and
    // abort npm install; it must surface as a rejection.
    await assert.rejects(binary.install(true), { code: 'ERR_INVALID_URL' })
  })

  test('names the binary sls-<platform>-<version>, with .exe on Windows', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-binary-name-'))
    try {
      const name = (platform) =>
        path.basename(
          new Binary(`serverless-${platform}`, 'https://example.com', 'v1', {
            installDirectory: dir,
          }).binaryPath,
        )
      // Without an extension Windows does not start the file at all, and a
      // long name pushes deep package-manager paths past Windows' 260
      // character limit for starting a program. Each platform has its own
      // name, so a shared node_modules never runs another platform's build.
      assert.equal(name('windows-amd64'), 'sls-windows-amd64-v1.exe')
      assert.equal(name('linux-amd64'), 'sls-linux-amd64-v1')
      assert.equal(name('linux-arm64'), 'sls-linux-arm64-v1')
      assert.equal(name('darwin-arm64'), 'sls-darwin-arm64-v1')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test('drops trailing slashes from the url', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-binary-url-'))
    try {
      const url = (u) =>
        new Binary('serverless-linux-amd64', u, 'v1', { installDirectory: dir })
          .url
      assert.equal(
        url('https://example.com/builds'),
        'https://example.com/builds',
      )
      assert.equal(
        url('https://example.com/builds/'),
        'https://example.com/builds',
      )
      // Long runs of slashes take linear time, also when they are not
      // trailing.
      const slashes = '/'.repeat(100000)
      const started = Date.now()
      assert.equal(
        url(`https://example.com/builds${slashes}`),
        'https://example.com/builds',
      )
      assert.equal(
        url(`https://example.com${slashes}builds`),
        `https://example.com${slashes}builds`,
      )
      assert.ok(Date.now() - started < 1000)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test('constructor rejects invalid parameters by throwing', () => {
    assert.throws(() => new Binary('name', 42, '0.0.0'), /url must be a string/)
  })
})

describe('childExitCode', () => {
  test('forwards a numeric status', () => {
    assert.equal(childExitCode({ status: 0, signal: null }), 0)
    assert.equal(childExitCode({ status: 3, signal: null }), 3)
  })

  test('maps a signal death to 128 + signal number', () => {
    assert.equal(childExitCode({ status: null, signal: 'SIGTERM' }), 143)
    assert.equal(childExitCode({ status: null, signal: 'SIGKILL' }), 137)
  })

  test('falls back to 1 for an unknown signal', () => {
    assert.equal(childExitCode({ status: null, signal: 'SIGWHATEVER' }), 1)
  })
})

describe('install (module entrypoint)', () => {
  test('rejects on an unsupported architecture instead of exiting', async () => {
    const realArch = os.arch
    os.arch = () => 'ia32'
    try {
      await assert.rejects(install(), /not supported/)
    } finally {
      os.arch = realArch
    }
  })
})
