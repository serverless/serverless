/**
 * A Python web app's server on this machine (start source `python-entry`, start-sources.js). The
 * interpreter is found as a Python function's is (local/adapters/python.js: the active
 * virtualenv, the service's .venv, PATH, and on Windows pyenv-win and the py launcher). A shipped
 * script imports `<module>:<callable>` from the code root and says whether it is an ASGI or a WSGI
 * app (clients/python_web_detect.py). An ASGI app runs with `python -m uvicorn`, the server
 * Lambda runs it with; a WSGI app with the standard library's wsgiref, through a shipped runner
 * (clients/python_wsgi_server.py).
 *
 * Before the attach (`inspectPythonEntry`), no Python 3 makes the row `deployed` with
 * `python_not_found`, and an ASGI app whose interpreter has no uvicorn with
 * `python_server_missing`. An app that fails to import there still runs: its server's start shows
 * the error in the session's output (local-server.js), and a save starts it again.
 */
import { execFile as nodeExecFile, spawn as nodeSpawn } from 'child_process'
import os from 'os'
import { CREDENTIAL_VARIABLES } from '../local/environment.js'
import { CLIENT_FILES, clientPath } from '../local/paths.js'
import { pythonAdapter } from '../local/adapters/python.js'

/** What starts the detection script's result line. */
export const DETECT_MARKER = '__SLS_PYTHON_WEB__ '
/** How long importing the app may take before the detection gives up. */
export const DETECT_TIMEOUT_MS = 30_000
/**
 * How long the answer waits for the output to close after the script exits: a process the import
 * started outside the script's process group can hold it open for good.
 */
const EXIT_GRACE_MS = 1_000
// Whatever the app prints while it imports comes before the result line; only this much of the
// output's end is kept.
const DETECT_MAX_BUFFER = 16 * 1024 * 1024

/**
 * The environment the app is imported with before the attach: this machine's, without the
 * developer's AWS credentials or profiles (the import runs the service's code, which gets its
 * role's credentials only once its server runs), and with no bytecode written.
 */
export const inspectionEnvironment = (
  machine = process.env,
  platform = process.platform,
) => {
  const key =
    platform === 'win32' ? (name) => name.toUpperCase() : (name) => name
  const dropped = new Set(CREDENTIAL_VARIABLES.map(key))
  const env = Object.fromEntries(
    Object.entries(machine).filter(([name]) => !dropped.has(key(name))),
  )
  return {
    ...env,
    AWS_CONFIG_FILE: os.devNull,
    AWS_SHARED_CREDENTIALS_FILE: os.devNull,
    BOTO_CONFIG: os.devNull,
    AWS_EC2_METADATA_DISABLED: 'true',
    PYTHONDONTWRITEBYTECODE: '1',
  }
}

/** The row text of an ASGI app whose interpreter has no uvicorn. */
export const pythonServerMissingWhy = (key, interpreter) =>
  `webApp ${key} is an ASGI app; install uvicorn in ${interpreter} (pip install uvicorn) or set webApps.${key}.dev.command`

/** The detection script's result: `{ kind, uvicorn }` or `{ error, uvicorn }`; null without one. */
export const parseDetectOutput = (stdout) => {
  const line = String(stdout ?? '')
    .split(/\r?\n/)
    .reverse()
    .find((text) => text.startsWith(DETECT_MARKER))
  if (!line) return null
  try {
    const result = JSON.parse(line.slice(DETECT_MARKER.length))
    if (result && (result.kind === 'asgi' || result.kind === 'wsgi')) {
      return { kind: result.kind, uvicorn: result.uvicorn === true }
    }
    if (result && typeof result.error === 'string') {
      return { error: result.error, uvicorn: result.uvicorn === true }
    }
  } catch {
    // Not the script's line after all.
  }
  return null
}

/**
 * Ends the detection's process and everything its import started, at once (SIGKILL: an import
 * may ignore SIGTERM, and a process it started keeps the output open, so the answer would wait for
 * it). On Unix the detection leads its own process group; Windows has no groups, so there
 * `taskkill /T /F` ends the tree while its root still runs.
 */
const endDetection = (child, platform) => {
  const pid = child?.pid
  if (!Number.isInteger(pid) || pid <= 0) return
  if (platform === 'win32') {
    if (child.exitCode !== null || child.signalCode !== null) return
    try {
      nodeExecFile(
        'taskkill',
        ['/PID', String(pid), '/T', '/F'],
        { windowsHide: true },
        () => {},
      )
    } catch {
      // No taskkill: the process alone.
      child.kill?.()
    }
    return
  }
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    // The group is gone, or the process does not lead one.
    try {
      child.kill?.('SIGKILL')
    } catch {
      // Already gone.
    }
  }
}

/** The last `limit` bytes of `chunks`: the result line is the output's last. */
const keepTail = (chunks, limit) => {
  let size = chunks.reduce((total, chunk) => total + chunk.length, 0)
  while (size > limit && chunks.length > 1) size -= chunks.shift().length
}

/**
 * Imports the app with `start.python` from `start.cwd` and says what it is: `{ kind: 'asgi' |
 * 'wsgi', uvicorn }`, or `{ error }` (the import's traceback, or why the script gave no answer).
 * Nothing the import started outlives the answer. Never rejects.
 */
export const detectPythonApp = ({
  start,
  env = process.env,
  signal,
  timeoutMs = DETECT_TIMEOUT_MS,
  spawn = nodeSpawn,
  platform = process.platform,
  end = endDetection,
}) =>
  new Promise((resolve) => {
    let child
    let timer
    let graceTimer
    let exitError = null
    let timedOut = false
    let settled = false
    const stdoutChunks = []
    const stderrChunks = []
    const endTree = () => end(child, platform)
    const finish = (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(graceTimer)
      signal?.removeEventListener('abort', endTree)
      endTree()
      child?.stdout?.destroy()
      child?.stderr?.destroy()
      const stdout = Buffer.concat(stdoutChunks).toString('utf8')
      const stderr = Buffer.concat(stderrChunks).toString('utf8')
      const result = parseDetectOutput(stdout)
      if (result) {
        resolve(result)
        return
      }
      const output = `${stderr}${stdout}`.trim()
      resolve({
        error: timedOut
          ? `importing ${start.app} did not finish within ${Math.round(timeoutMs / 1000)}s`
          : output ||
            `${start.python} could not import ${start.app}: ${error?.message ?? 'no answer'}`,
      })
    }
    try {
      child = spawn(
        start.python,
        ['-u', clientPath(CLIENT_FILES.pythonWebDetect), start.app],
        {
          cwd: start.cwd,
          env: { ...env, PYTHONIOENCODING: 'utf-8' },
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          // Its own process group, so that what the import starts ends with it.
          ...(platform !== 'win32' && { detached: true }),
        },
      )
    } catch (error) {
      resolve({
        error: `${start.python} could not import ${start.app}: ${error?.message ?? error}`,
      })
      return
    }
    const collect = (chunks) => (chunk) => {
      chunks.push(chunk)
      keepTail(chunks, DETECT_MAX_BUFFER)
    }
    child.stdout?.on('data', collect(stdoutChunks))
    child.stderr?.on('data', collect(stderrChunks))
    child.on('error', finish)
    const exited = (code, signalName) =>
      code === 0
        ? null
        : new Error(`it exited with ${signalName ?? `code ${code}`}`)
    // What the import started holds the output open: it ends with the script, and the answer
    // waits for the output only EXIT_GRACE_MS more.
    child.on('exit', (code, signalName) => {
      exitError = exited(code, signalName)
      endTree()
      graceTimer ??= setTimeout(() => finish(exitError), EXIT_GRACE_MS)
    })
    child.on('close', (code, signalName) => finish(exited(code, signalName)))
    timer = setTimeout(() => {
      timedOut = !signal?.aborted
      endTree()
      graceTimer ??= setTimeout(() => finish(exitError), EXIT_GRACE_MS)
    }, timeoutMs)
    if (signal?.aborted) endTree()
    else signal?.addEventListener('abort', endTree, { once: true })
  })

/**
 * Whether the `python-entry` web app `key` can run here, before its attach: `{ start }` (the start
 * source with `python`, the interpreter, and `kind` when the import told it) or `{ problem: {
 * reason, why } }` for its `deployed` row. `runtime` is the web app's (the install hint names its
 * version). With `importApp` false only the interpreter is looked for (a dry run imports nothing).
 */
export const inspectPythonEntry = async ({
  key,
  start,
  serviceDir,
  runtime,
  importApp = true,
  env = process.env,
  detectLocal = (options) => pythonAdapter.detectLocal(options),
  detectApp = detectPythonApp,
}) => {
  // As packaging does: the code root's (`module`) .venv first, then the service directory's.
  const local = await detectLocal({ serviceDir, codeRoot: start.cwd, env })
  if (!local?.available) {
    return {
      problem: {
        reason: 'python_not_found',
        why: pythonAdapter.missingWhy(runtime, local),
      },
    }
  }
  const found = { ...start, python: local.command }
  if (!importApp) return { start: found }
  const detected = await detectApp({
    start: found,
    env: inspectionEnvironment(env),
  })
  if (detected.kind === 'asgi' && !detected.uvicorn) {
    return {
      problem: {
        reason: 'python_server_missing',
        why: pythonServerMissingWhy(key, local.command),
      },
    }
  }
  // An import that failed here is not a reason: the server's start shows it (local-server.js).
  return { start: detected.kind ? { ...found, kind: detected.kind } : found }
}

/** The command that serves a `python-entry` app of `kind` on `hostname:port`. */
export const pythonServerCommand = ({ start, kind, port, hostname }) =>
  kind === 'asgi'
    ? {
        file: start.python,
        args: [
          '-u',
          '-m',
          'uvicorn',
          start.app,
          '--host',
          hostname,
          '--port',
          String(port),
        ],
      }
    : {
        file: start.python,
        args: [
          '-u',
          clientPath(CLIENT_FILES.pythonWsgi),
          start.app,
          hostname,
          String(port),
        ],
      }
