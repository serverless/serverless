import { afterEach, describe, expect, jest, test } from '@jest/globals'
import fs from 'fs'
import net from 'net'
import os from 'os'
import path from 'path'
import {
  DETECT_MARKER,
  detectPythonApp,
  inspectPythonEntry,
  inspectionEnvironment,
  parseDetectOutput,
  pythonServerCommand,
  pythonServerMissingWhy,
} from '../../../../../../../lib/plugins/aws/dev/web/python-entry.js'
import { findFreePort } from '../../../../../../../lib/plugins/aws/dev/web/local-server.js'
import {
  CLIENT_FILES,
  clientPath,
} from '../../../../../../../lib/plugins/aws/dev/local/paths.js'
import {
  baseEnv,
  cleanTempDirs,
  exitWithin,
  hasPythonModule,
  killChildren,
  pythonCommand,
  sleep,
  spawnTracked,
  tempDir,
  write,
} from '../local/helpers.js'

jest.setTimeout(60_000)

const python = pythonCommand()
const withPython = python ? describe : describe.skip

afterEach(async () => {
  await killChildren()
  cleanTempDirs()
})

describe('parseDetectOutput', () => {
  test("the script's last line wins over what the app printed", () => {
    expect(
      parseDetectOutput(
        `loading\n${DETECT_MARKER}{"kind": "wsgi"}\nnoise\n${DETECT_MARKER}{"kind": "asgi", "uvicorn": true}\n`,
      ),
    ).toEqual({ kind: 'asgi', uvicorn: true })
  })

  test('an error is kept with its traceback', () => {
    expect(
      parseDetectOutput(
        `${DETECT_MARKER}${JSON.stringify({ error: 'Traceback…\nModuleNotFoundError: x', uvicorn: false })}\r\n`,
      ),
    ).toEqual({ error: 'Traceback…\nModuleNotFoundError: x', uvicorn: false })
  })

  test.each([
    ['no line', 'hello\n'],
    ['a line that is not JSON', `${DETECT_MARKER}{oops\n`],
    ['an unknown kind', `${DETECT_MARKER}{"kind": "rsgi"}\n`],
    ['nothing', undefined],
  ])('%s is null', (label, stdout) => {
    expect(parseDetectOutput(stdout)).toBeNull()
  })
})

describe('pythonServerCommand', () => {
  const start = { python: '/svc/.venv/bin/python', app: 'src.main:app' }

  test('ASGI runs with python -m uvicorn on HOSTNAME and PORT', () => {
    expect(
      pythonServerCommand({
        start,
        kind: 'asgi',
        port: 4321,
        hostname: '127.0.0.1',
      }),
    ).toEqual({
      file: '/svc/.venv/bin/python',
      args: [
        '-u',
        '-m',
        'uvicorn',
        'src.main:app',
        '--host',
        '127.0.0.1',
        '--port',
        '4321',
      ],
    })
  })

  test('WSGI runs with the shipped wsgiref runner', () => {
    expect(
      pythonServerCommand({
        start,
        kind: 'wsgi',
        port: 4321,
        hostname: '127.0.0.1',
      }),
    ).toEqual({
      file: '/svc/.venv/bin/python',
      args: [
        '-u',
        clientPath(CLIENT_FILES.pythonWsgi),
        'src.main:app',
        '127.0.0.1',
        '4321',
      ],
    })
  })
})

describe('inspectPythonEntry', () => {
  const start = {
    source: 'python-entry',
    entryFile: '/svc/src/main.py',
    cwd: '/svc',
    app: 'src.main:app',
  }
  const found = async () => ({
    available: true,
    command: '/svc/.venv/bin/python',
    version: '3.13.1',
  })

  test('no Python 3: python_not_found, worded as for Python functions', async () => {
    const detectApp = jest.fn()
    expect(
      await inspectPythonEntry({
        key: 'api',
        start,
        serviceDir: '/svc',
        runtime: 'python3.15',
        detectLocal: async () => ({
          available: false,
          command: null,
          version: null,
        }),
        detectApp,
      }),
    ).toEqual({
      problem: {
        reason: 'python_not_found',
        why: 'Python not found on this machine (install Python 3.15, or create .venv in the service directory)',
      },
    })
    expect(detectApp).not.toHaveBeenCalled()
  })

  test('a Python too old for Dev Mode is named', async () => {
    const result = await inspectPythonEntry({
      key: 'api',
      start,
      serviceDir: '/svc',
      runtime: 'python3.15',
      detectLocal: async () => ({
        available: false,
        command: null,
        version: '3.8.10',
      }),
    })
    expect(result.problem).toEqual({
      reason: 'python_not_found',
      why: 'Python 3.8.10 on this machine (Dev Mode needs Python 3.9 or later)',
    })
  })

  test('the interpreter is looked for in the code root, then the service directory', async () => {
    const detectLocal = jest.fn(found)
    await inspectPythonEntry({
      key: 'api',
      start: { ...start, cwd: '/svc/web' },
      serviceDir: '/svc',
      runtime: 'python3.15',
      env: { PATH: '/bin' },
      detectLocal,
      detectApp: async () => ({ kind: 'wsgi', uvicorn: false }),
    })
    expect(detectLocal).toHaveBeenCalledWith({
      serviceDir: '/svc',
      codeRoot: '/svc/web',
      env: { PATH: '/bin' },
    })
  })

  test('an ASGI app without uvicorn: python_server_missing names the interpreter', async () => {
    expect(
      await inspectPythonEntry({
        key: 'api',
        start,
        serviceDir: '/svc',
        runtime: 'python3.15',
        detectLocal: found,
        detectApp: async () => ({ kind: 'asgi', uvicorn: false }),
      }),
    ).toEqual({
      problem: {
        reason: 'python_server_missing',
        why: 'webApp api is an ASGI app; install uvicorn in /svc/.venv/bin/python (pip install uvicorn) or set webApps.api.dev.command',
      },
    })
    expect(pythonServerMissingWhy('api', 'python3')).toBe(
      'webApp api is an ASGI app; install uvicorn in python3 (pip install uvicorn) or set webApps.api.dev.command',
    )
  })

  test.each([
    ['ASGI with uvicorn', { kind: 'asgi', uvicorn: true }, 'asgi'],
    ['WSGI without uvicorn', { kind: 'wsgi', uvicorn: false }, 'wsgi'],
  ])('%s runs here', async (label, detected, kind) => {
    const detectApp = jest.fn(async () => detected)
    expect(
      await inspectPythonEntry({
        key: 'api',
        start,
        serviceDir: '/svc',
        runtime: 'python3.15',
        detectLocal: found,
        detectApp,
      }),
    ).toEqual({ start: { ...start, python: '/svc/.venv/bin/python', kind } })
    expect(detectApp.mock.calls[0][0].start).toMatchObject({
      python: '/svc/.venv/bin/python',
      app: 'src.main:app',
      cwd: '/svc',
    })
  })

  test('an app that fails to import still runs: its server shows the error', async () => {
    expect(
      await inspectPythonEntry({
        key: 'api',
        start,
        serviceDir: '/svc',
        runtime: 'python3.15',
        detectLocal: found,
        detectApp: async () => ({ error: 'Traceback…', uvicorn: false }),
      }),
    ).toEqual({ start: { ...start, python: '/svc/.venv/bin/python' } })
  })

  test("the app is imported without the developer's AWS credentials or profiles", async () => {
    const detectApp = jest.fn(async () => ({ kind: 'wsgi', uvicorn: false }))
    await inspectPythonEntry({
      key: 'api',
      start,
      serviceDir: '/svc',
      runtime: 'python3.15',
      env: {
        PATH: '/bin',
        VIRTUAL_ENV: '/svc/.venv',
        AWS_ACCESS_KEY_ID: 'AKIAMACHINE',
        AWS_SECRET_ACCESS_KEY: 'machine-secret',
        AWS_PROFILE: 'mine',
        TABLE: 'orders',
      },
      detectLocal: found,
      detectApp,
    })
    const { env } = detectApp.mock.calls[0][0]
    expect(env).toMatchObject({
      PATH: '/bin',
      VIRTUAL_ENV: '/svc/.venv',
      TABLE: 'orders',
      AWS_CONFIG_FILE: os.devNull,
      AWS_SHARED_CREDENTIALS_FILE: os.devNull,
      BOTO_CONFIG: os.devNull,
      AWS_EC2_METADATA_DISABLED: 'true',
      PYTHONDONTWRITEBYTECODE: '1',
    })
    for (const name of [
      'AWS_ACCESS_KEY_ID',
      'AWS_SECRET_ACCESS_KEY',
      'AWS_PROFILE',
    ]) {
      expect(env).not.toHaveProperty(name)
    }
  })

  test('on Windows the credentials go whatever their case', () => {
    expect(
      inspectionEnvironment(
        { aws_access_key_id: 'AKIA', Path: 'C:\\bin' },
        'win32',
      ),
    ).not.toHaveProperty('aws_access_key_id')
  })

  test('without importApp nothing is imported', async () => {
    const detectApp = jest.fn()
    expect(
      await inspectPythonEntry({
        key: 'api',
        start,
        serviceDir: '/svc',
        runtime: 'python3.15',
        importApp: false,
        detectLocal: found,
        detectApp,
      }),
    ).toEqual({ start: { ...start, python: '/svc/.venv/bin/python' } })
    expect(detectApp).not.toHaveBeenCalled()
  })
})

const APPS = {
  'asgi_fn.py': 'async def app(scope, receive, send):\n    pass\n',
  'asgi_obj.py':
    'class App:\n    async def __call__(self, scope, receive, send):\n        pass\napp = App()\n',
  'asgi_three.py':
    '# An ASGI middleware that returns the coroutine of the app it wraps.\ndef app(scope, receive, send):\n    return None\n',
  'wsgi_fn.py':
    'def app(environ, start_response):\n    start_response("200 OK", [])\n    return [b"ok"]\n',
  'wsgi_obj.py':
    'class Flaskish:\n    def __call__(self, environ, start_response):\n        return []\napp = Flaskish()\n',
  'noisy.py':
    'print("starting up")\nimport sys\nsys.stderr.write("warming\\n")\ndef app(environ, start_response):\n    return []\n',
  'boom.py': 'raise RuntimeError("no DATABASE_URL")\n',
  'flat.py': 'import helpers_that_are_missing\napp = None\n',
  'notcallable.py': 'app = 42\n',
  'wsgi_optional.py':
    'def app(environ, start_response, debug=False):\n    return []\n',
  'wsgi_class_optional.py':
    'class app:\n    def __init__(self, environ, start_response=None):\n        pass\n    def __iter__(self):\n        return iter([])\n',
  'asgi_class_optional.py':
    'class app:\n    def __init__(self, scope, debug=False):\n        pass\n    async def __call__(self, receive, send):\n        pass\n',
  'exits.py': 'import sys\nsys.exit(3)\n',
  'slow.py': 'import time\ntime.sleep(30)\n',
  'stubborn.py':
    'import signal, time\nsignal.signal(signal.SIGTERM, signal.SIG_IGN)\ntime.sleep(30)\n',
  'escaper.py':
    'import subprocess, sys\nchild = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"], start_new_session=True)\nopen("escaped.pid", "w").write(str(child.pid))\ndef app(environ, start_response):\n    return []\n',
  'spawner.py':
    'import subprocess, sys\nchild = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"])\nopen("grandchild.pid", "w").write(str(child.pid))\ndef app(environ, start_response):\n    return []\n',
  'src/main.py': 'from src import util\napp = util.make()\n',
  'src/util.py':
    'def make():\n    async def app(scope, receive, send):\n        pass\n    return app\n',
}

withPython('detectPythonApp (real Python)', () => {
  const detect = (dir, app, over = {}) =>
    detectPythonApp({
      start: { python, cwd: dir, app },
      env: baseEnv(),
      ...over,
    })
  const uvicorn = hasPythonModule('uvicorn')

  test.each([
    ['asgi_fn:app', 'asgi'],
    ['asgi_obj:app', 'asgi'],
    ['asgi_three:app', 'asgi'],
    ['wsgi_fn:app', 'wsgi'],
    ['wsgi_obj:app', 'wsgi'],
    ['wsgi_optional:app', 'wsgi'],
    ['wsgi_class_optional:app', 'wsgi'],
    ['asgi_class_optional:app', 'asgi'],
    ['noisy:app', 'wsgi'],
    ['src.main:app', 'asgi'],
  ])('%s is %s', async (app, kind) => {
    const dir = write(tempDir('sls-dev-web-py-detect-'), APPS)
    expect(await detect(dir, app)).toEqual({ kind, uvicorn })
  })

  test.each([
    ['boom:app', /RuntimeError: no DATABASE_URL/],
    [
      'flat:app',
      /ModuleNotFoundError: No module named 'helpers_that_are_missing'/,
    ],
    ['wsgi_fn:nope', /AttributeError: .*has no attribute 'nope'/],
    ['nowhere:app', /ModuleNotFoundError: No module named 'nowhere'/],
    ['notcallable:app', /notcallable:app is not an application: it is int/],
    ['exits:app', /SystemExit: 3/],
  ])('%s gives its error', async (app, pattern) => {
    const dir = write(tempDir('sls-dev-web-py-detect-'), APPS)
    const result = await detect(dir, app)
    expect(result.error).toMatch(pattern)
    expect(result.kind).toBeUndefined()
    // The app's frames only: not the detection script's or importlib's.
    expect(result.error).not.toMatch(/python_web_detect\.py|importlib/)
  })

  test('the code root, not the script folder, is first on sys.path', async () => {
    // A module of the app named like a shipped script is the app's.
    const dir = write(tempDir('sls-dev-web-py-detect-'), {
      'python_wsgi_server.py':
        'def app(environ, start_response):\n    return []\n',
    })
    expect(await detect(dir, 'python_wsgi_server:app')).toMatchObject({
      kind: 'wsgi',
    })
  })

  test('an import that hangs gives up after the timeout', async () => {
    const dir = write(tempDir('sls-dev-web-py-detect-'), APPS)
    expect(await detect(dir, 'slow:app', { timeoutMs: 1_000 })).toEqual({
      error: 'importing slow:app did not finish within 1s',
    })
  })

  test('an import that ignores SIGTERM still gives up after the timeout', async () => {
    const dir = write(tempDir('sls-dev-web-py-detect-'), APPS)
    const started = Date.now()
    expect(await detect(dir, 'stubborn:app', { timeoutMs: 1_000 })).toEqual({
      error: 'importing stubborn:app did not finish within 1s',
    })
    expect(Date.now() - started).toBeLessThan(10_000)
  })

  ;(process.platform === 'win32' ? test.skip : test)(
    'a process the import started ends with the detection',
    async () => {
      const dir = write(tempDir('sls-dev-web-py-detect-'), APPS)
      const started = Date.now()
      expect(await detect(dir, 'spawner:app')).toMatchObject({ kind: 'wsgi' })
      expect(Date.now() - started).toBeLessThan(10_000)
      const pid = Number(
        fs.readFileSync(path.join(dir, 'grandchild.pid'), 'utf8'),
      )
      let alive = true
      for (
        const until = Date.now() + 5_000;
        alive && Date.now() < until;
        await sleep(50)
      ) {
        try {
          process.kill(pid, 0)
        } catch {
          alive = false
        }
      }
      expect(alive).toBe(false)
    },
  )

  ;(process.platform === 'win32' ? test.skip : test)(
    'a process that left the process group and holds the output does not hold the answer',
    async () => {
      const dir = write(tempDir('sls-dev-web-py-detect-'), APPS)
      const started = Date.now()
      try {
        expect(await detect(dir, 'escaper:app')).toMatchObject({
          kind: 'wsgi',
        })
        expect(Date.now() - started).toBeLessThan(10_000)
      } finally {
        try {
          process.kill(
            Number(fs.readFileSync(path.join(dir, 'escaped.pid'), 'utf8')),
            'SIGKILL',
          )
        } catch {
          // Gone already.
        }
      }
    },
  )

  test('an interpreter that does not exist is an error, not a throw', async () => {
    const dir = tempDir('sls-dev-web-py-detect-')
    const result = await detectPythonApp({
      start: { python: path.join(dir, 'no-python'), cwd: dir, app: 'a:app' },
      env: baseEnv(),
    })
    expect(result.error).toMatch(/could not import a:app/)
  })
})

withPython('the WSGI runner (real Python)', () => {
  test('serves the app on the host and port it is given, from the code root', async () => {
    const dir = write(tempDir('sls-dev-web-py-wsgi-'), {
      'web/app.py':
        'import routes\ndef app(environ, start_response):\n    start_response("200 OK", [("content-type", "text/plain")])\n    return [routes.text(environ).encode()]\n',
      'web/routes.py':
        'def text(environ):\n    return environ["REQUEST_METHOD"] + " " + environ["PATH_INFO"]\n',
    })
    const port = await findFreePort()
    const child = spawnTracked(
      python,
      [
        '-u',
        clientPath(CLIENT_FILES.pythonWsgi),
        'app:app',
        '127.0.0.1',
        String(port),
      ],
      { cwd: path.join(dir, 'web'), env: baseEnv() },
    )
    let body = null
    for (const until = Date.now() + 15_000; body === null; await sleep(50)) {
      if (Date.now() > until) throw new Error(child.stderrText || 'no answer')
      body = await fetch(`http://127.0.0.1:${port}/orders`)
        .then((r) => r.text())
        .catch(() => null)
    }
    expect(body).toBe('GET /orders')
    expect(child.stdoutText).toContain(
      `Serving app:app (WSGI, wsgiref) on http://127.0.0.1:${port}`,
    )
  })

  test('gives a chunked body to the app with a length, and says requests run on threads', async () => {
    const dir = write(tempDir('sls-dev-web-py-wsgi-'), {
      'app.py':
        'def app(environ, start_response):\n    n = environ.get("CONTENT_LENGTH") or "0"\n    body = environ["wsgi.input"].read(int(n)).decode()\n    start_response("200 OK", [("content-type", "text/plain")])\n    return [("%s %s %s" % (environ["wsgi.multithread"], n, body)).encode()]\n',
    })
    const port = await findFreePort()
    spawnTracked(
      python,
      [
        '-u',
        clientPath(CLIENT_FILES.pythonWsgi),
        'app:app',
        '127.0.0.1',
        String(port),
      ],
      { cwd: dir, env: baseEnv() },
    )
    const post = (body) =>
      fetch(`http://127.0.0.1:${port}/`, {
        method: 'POST',
        body,
        duplex: 'half',
      })
        .then((r) => r.text())
        .catch(() => null)
    let answer = null
    for (const until = Date.now() + 15_000; answer === null; await sleep(50)) {
      if (Date.now() > until) throw new Error('no answer')
      answer = await post('hello')
    }
    expect(answer).toBe('True 5 hello')
    const chunked = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('hel'))
        controller.enqueue(new TextEncoder().encode('lo!'))
        controller.close()
      },
    })
    expect(await post(chunked)).toBe('True 6 hello!')
  })

  test('a chunk without its CRLF delimiter is a 400', async () => {
    const dir = write(tempDir('sls-dev-web-py-wsgi-'), {
      'app.py':
        'def app(environ, start_response):\n    start_response("200 OK", [])\n    return [b"ok"]\n',
    })
    const port = await findFreePort()
    spawnTracked(
      python,
      [
        '-u',
        clientPath(CLIENT_FILES.pythonWsgi),
        'app:app',
        '127.0.0.1',
        String(port),
      ],
      { cwd: dir, env: baseEnv() },
    )
    const send = (raw) =>
      new Promise((resolve) => {
        const socket = net.connect(port, '127.0.0.1', () => socket.end(raw))
        let text = ''
        socket.on('data', (chunk) => (text += chunk))
        socket.on('close', () => resolve(text))
        socket.on('error', () => resolve(null))
      })
    let answer = null
    for (const until = Date.now() + 15_000; !answer; await sleep(50)) {
      if (Date.now() > until) throw new Error('no answer')
      answer = await send('GET / HTTP/1.1\r\nHost: x\r\n\r\n')
    }
    expect(answer).toMatch(/^HTTP\/1\.\d 200/)
    expect(
      await send(
        'POST / HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabcXX0\r\n\r\n',
      ),
    ).toMatch(/^HTTP\/1\.\d 400/)
  })

  test('an import error ends it with its traceback', async () => {
    const dir = write(tempDir('sls-dev-web-py-wsgi-'), APPS)
    const port = await findFreePort()
    const child = spawnTracked(
      python,
      [
        '-u',
        clientPath(CLIENT_FILES.pythonWsgi),
        'boom:app',
        '127.0.0.1',
        String(port),
      ],
      { cwd: dir, env: baseEnv() },
    )
    const { code } = await exitWithin(child, 15_000)
    expect(code).not.toBe(0)
    expect(child.stderrText).toMatch(/RuntimeError: no DATABASE_URL/)
  })
})
