const os = require('os')

const fs = require('fs')
const { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } =
  fs
const { basename, join } = require('path')
const { spawnSync } = require('child_process')

const { download } = require('./download')
const { getProxyUrl } = require('./proxy')
const { fetchVerifiedLauncher, isVerificationError } = require('./verify')

const error = (msg) => {
  console.error(msg)
  process.exit(1)
}

// The actual reason for a failure (DNS, TLS, connection refused) can sit in
// the `cause` chain or, for multi-address connection attempts, in an
// AggregateError's `errors`, so both have to be included for failures to be
// diagnosable from install logs.
const describeNode = (e) => {
  if (!(e instanceof Error)) return String(e)
  const message = e.message || e.name
  return e.code ? `${message} (${e.code})` : message
}

const describeError = (err) => {
  if (!(err instanceof Error)) return String(err)
  const parts = []
  // A cyclic cause chain would otherwise hang the process — worse than exiting
  const seen = new Set()
  let node = err
  while (node !== undefined && node !== null && !seen.has(node)) {
    seen.add(node)
    parts.push(describeNode(node))
    if (Array.isArray(node.errors) && node.errors.length > 0) {
      parts.push(node.errors.map(describeNode).join(', '))
    }
    node = node instanceof Error ? node.cause : undefined
  }
  return parts.join(': ')
}

// Shell convention for a process ended by a signal: 128 + signal number
const signalExitCode = (signal) => {
  const signalNumber = os.constants.signals[signal]
  return signalNumber ? 128 + signalNumber : 1
}

// On Windows, antivirus or indexers can hold a file that was just written for
// a moment, so the rename into place is retried briefly, as rmSync is above.
const renameRetrying = (from, to) => {
  for (let attempt = 0; ; attempt++) {
    try {
      return fs.renameSync(from, to)
    } catch (e) {
      if (attempt >= 10 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) {
        throw e
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100)
    }
  }
}

// spawnSync reports a signal-terminated child as `status: null`; passing
// that to process.exit() would report success.
const childExitCode = ({ status, signal }) =>
  status !== null ? status : signalExitCode(signal)

class Binary {
  constructor(name, url, version, config) {
    const errors = []
    if (typeof url !== 'string') {
      errors.push('url must be a string')
    } else {
      try {
        new URL(url)
      } catch (e) {
        errors.push(e)
      }
    }
    if (name && typeof name !== 'string') {
      errors.push('name must be a string')
    }

    if (version && typeof version !== 'string') {
      errors.push('version must be a string')
    }

    if (!name) {
      errors.push('You must specify the name of your binary')
    }

    if (!version) {
      errors.push('You must specify the version of your binary')
    }

    if (
      config &&
      config.installDirectory &&
      typeof config.installDirectory !== 'string'
    ) {
      errors.push('config.installDirectory must be a string')
    }

    if (errors.length > 0) {
      let errorMsg =
        'One or more of the parameters you passed to the Binary constructor are invalid:\n'
      errors.forEach((error) => {
        errorMsg += error
      })
      errorMsg +=
        '\n\nCorrect usage: new Binary("my-binary", "https://example.com/binary/download.tar.gz", "v1.0.0")'
      throw new Error(errorMsg)
    }
    // url is the installer-builds directory; the build for this platform
    // ("<os>-<arch>", from a name "serverless-<os>-<arch>") is chosen there.
    let end = url.length
    while (end > 0 && url[end - 1] === '/') end--
    this.url = url.slice(0, end)
    this.name = name
    this.platform = name.replace(/^serverless-/, '')
    this.version = version
    this.keys = config?.keys
    this.installDirectory =
      config?.installDirectory || join(__dirname, 'node_modules', '.bin')

    if (!existsSync(this.installDirectory)) {
      mkdirSync(this.installDirectory, { recursive: true })
    }

    // The name carries the platform, so a node_modules shared between
    // platforms (a bind mount, a restored CI cache) never runs another
    // platform's build. Windows starts a file whose name has no extension
    // only by appending .com or .exe to it, so the Windows build is an .exe.
    // The name is short because Windows cannot start a program whose full
    // path is 260 characters or longer, and package managers such as pnpm
    // install packages under deep store paths.
    const extension = this.platform.startsWith('windows-') ? '.exe' : ''
    this.binaryPath = join(
      this.installDirectory,
      `sls-${this.platform}-${this.version}${extension}`,
    )
  }

  exists() {
    return existsSync(this.binaryPath)
  }

  // Removes binaries of other versions and downloads abandoned for an hour.
  // Never the directory itself, the current binary or a recent download:
  // another command may be installing at the same time. A file that cannot
  // be removed (Windows keeps a running binary locked) is left for later.
  removeLeftovers() {
    mkdirSync(this.installDirectory, { recursive: true })
    const current = basename(this.binaryPath)
    const abandoned = Date.now() - 60 * 60 * 1000
    for (const name of readdirSync(this.installDirectory)) {
      if (name === current) continue
      const file = join(this.installDirectory, name)
      try {
        if (name.endsWith('.partial') && statSync(file).mtimeMs > abandoned) {
          continue
        }
        // maxRetries/retryDelay cover transient EBUSY/EPERM on Windows, where
        // antivirus or indexers can briefly hold locks on the old binaries
        rmSync(file, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 100,
        })
      } catch {
        // Left for a later install.
      }
    }
  }

  // Downloads the binary. Rejects on any failure — how a failure is handled
  // (warn vs abort) is decided by the entrypoints (postInstall.js, run.js),
  // never here.
  async install(suppressLogs = false) {
    if (this.exists()) {
      if (!suppressLogs) {
        console.error(
          `${this.name} is already installed, skipping installation.`,
        )
      }
      return
    }

    this.removeLeftovers()

    // Nothing is written before the launcher verifies, and the write is a
    // rename, so an interrupted download leaves no binary behind; a binary
    // already there was installed by another process and stays.
    const abort = (signal) => {
      console.error('Serverless Framework binary download was interrupted')
      process.exit(signalExitCode(signal))
    }
    process.on('SIGINT', abort)
    process.on('SIGTERM', abort)

    try {
      // Only a verified build is written; see verify.js.
      const { body } = await fetchVerifiedLauncher({
        baseUrl: this.url,
        platform: this.platform,
        fetchFile: (url, maxBytes) =>
          download(url, getProxyUrl(url), undefined, maxBytes),
        ...(this.keys && { keys: this.keys }),
        onDownload: (buildUrl, version) => {
          if (!suppressLogs) {
            console.error(
              `Downloading the launcher ${version} from ${buildUrl}`,
            )
          }
        },
      })
      // Written next to its final name and renamed into place, so a process
      // killed mid-write never leaves a partial binary that later runs.
      const partial = `${this.binaryPath}.${process.pid}.partial`
      try {
        mkdirSync(this.installDirectory, { recursive: true })
        writeFileSync(partial, body, { mode: 0o755 })
        renameRetrying(partial, this.binaryPath)
      } catch (e) {
        rmSync(partial, { force: true })
        // Another process installed the same verified build first (on
        // Windows it may already be running it, so it cannot be replaced).
        if (!this.exists()) throw e
      }
      if (!suppressLogs) {
        console.error(`${this.name} has been installed!`)
      }
    } finally {
      process.removeListener('SIGINT', abort)
      process.removeListener('SIGTERM', abort)
    }
  }

  run() {
    const promise = !this.exists() ? this.install(true) : Promise.resolve()

    promise
      .then(() => {
        const [, , ...args] = process.argv

        const options = { cwd: process.cwd(), stdio: 'inherit' }

        // Ignore SIGINT and SIGTERM so the child process handles them
        // and exits gracefully
        process.on('SIGINT', () => {})
        process.on('SIGTERM', () => {})

        const result = spawnSync(this.binaryPath, args, options)

        if (result.error) {
          error(result.error)
        }

        process.exit(childExitCode(result))
      })
      .catch((e) => {
        error(
          isVerificationError(e)
            ? e.message
            : `Could not download the Serverless Framework binary: ${describeError(e)}`,
        )
      })
  }
}

const getOS = () => {
  const osType = os.type()

  if (osType === 'Darwin') {
    return 'darwin'
  } else if (osType === 'Linux') {
    return 'linux'
  }

  return 'windows'
}

const getBinaryName = () => {
  const osType = getOS()
  let architecture = os.arch()

  if (architecture !== 'arm64' && architecture !== 'x64') {
    throw new Error(`Architecture ${architecture} is not supported.`)
  }
  if (architecture === 'arm64' && osType === 'windows') {
    throw new Error(`Platform ${osType} - ${architecture} is not supported.`)
  }

  if (architecture === 'x64') {
    architecture = 'amd64'
  }

  return `serverless-${osType}-${architecture}`
}

const getBinary = () => {
  const binaryName = getBinaryName()
  const url = 'https://install.serverless.com/installer-builds'
  // The cache name changes with the install scheme, so a binary an earlier
  // package version left in this directory, without the check, is never used.
  const binary = new Binary(binaryName, url, 'v1')
  return binary
}

const install = async () => {
  const binary = getBinary()
  return binary.install(true) // Suppresses logs from binary-install
}

const run = async () => {
  const binary = getBinary()
  binary.run()
}

module.exports = {
  install,
  run,
  getBinary,
  Binary,
  childExitCode,
  describeError,
}
