// A command's result (what the user asked for: endpoints, log lines, metrics, a list) goes to
// stdout, so that it can be piped or captured; everything about the run stays on stderr.
import {
  log,
  setGlobalRendererSettings,
  getGlobalRendererSettings,
  getPluginWriters,
} from '@serverless/util/src/logger/index.js'
import { stripVTControlCharacters } from 'node:util'
import writeServiceOutputs from '../../../../lib/cli/write-service-outputs.js'

// Pin the renderer to non-interactive (see logger-progress-plain-path.test.js)
let originalIsInteractive
beforeAll(() => {
  originalIsInteractive = getGlobalRendererSettings().isInteractive
  setGlobalRendererSettings({ isInteractive: false })
})
afterAll(() => {
  setGlobalRendererSettings({ isInteractive: originalIsInteractive })
})

const capture = (fn) => {
  const written = { stdout: '', stderr: '' }
  const originals = {
    stdout: process.stdout.write,
    stderr: process.stderr.write,
  }
  for (const name of ['stdout', 'stderr']) {
    process[name].write = (chunk) => {
      written[name] += String(chunk)
      return true
    }
  }
  try {
    fn()
  } finally {
    process.stdout.write = originals.stdout
    process.stderr.write = originals.stderr
  }
  return written
}

const withLogLevel = (logLevel, fn) => {
  const { logLevel: previous } = getGlobalRendererSettings()
  setGlobalRendererSettings({ logLevel })
  try {
    return fn()
  } finally {
    setGlobalRendererSettings({ logLevel: previous })
  }
}

test('result writes one line to stdout and nothing to stderr', () => {
  const logger = log.get('result-test')
  const out = withLogLevel('notice', () =>
    capture(() => {
      logger.result('endpoint: https://example.com')
      logger.result('')
      logger.notice('a notice')
    }),
  )
  expect(out.stdout).toBe('endpoint: https://example.com\n\n')
  expect(out.stderr).toBe('a notice\n')
})

test('result shows at the default level and above, and stays hidden in a Compose run', () => {
  const logger = log.get('result-levels')
  for (const level of ['notice', 'info', 'debug']) {
    const out = withLogLevel(level, () => capture(() => logger.result('x')))
    expect(out.stdout).toBe('x\n')
  }
  for (const level of ['compose', 'error']) {
    const out = withLogLevel(level, () => capture(() => logger.result('x')))
    expect(out.stdout).toBe('')
  }
})

test("resultCompose writes Compose's report to stdout at the compose level", () => {
  const logger = log.get('result-compose')
  const out = withLogLevel('compose', () =>
    capture(() => {
      logger.resultCompose('service-a')
      logger.writeCompose('a failure')
    }),
  )
  expect(out.stdout).toContain('service-a\n')
  expect(out.stdout).not.toContain('a failure')
  expect(out.stderr).toContain('a failure')
})

test('service outputs (info, deploy) go to stdout, one newline per section', () => {
  const out = withLogLevel('notice', () =>
    capture(() =>
      writeServiceOutputs(
        new Map([
          ['service', 'svc'],
          ['endpoints', ['GET - https://a', 'POST - https://b']],
        ]),
      ),
    ),
  )
  expect(out.stderr).toBe('')
  expect(stripVTControlCharacters(out.stdout)).toBe(
    'service: svc\nendpoints:\n  GET - https://a\n  POST - https://b\n',
  )
})

test('result prints %s and %d in a log line as they are', () => {
  const logger = log.get('result-literal')
  const out = withLogLevel('notice', () =>
    capture(() => logger.result('GET /search?q=%s&n=%d done 100%')),
  )
  expect(out.stdout).toBe('GET /search?q=%s&n=%d done 100%\n')
})

test('resultCompose ends its lines on stdout when only stderr is a terminal', () => {
  const logger = log.get('result-compose-split')
  const tty = {
    stdout: process.stdout.isTTY,
    stderr: process.stderr.isTTY,
  }
  setGlobalRendererSettings({ isInteractive: true })
  process.stderr.isTTY = true
  process.stdout.isTTY = false
  try {
    const out = withLogLevel('compose', () =>
      capture(() => logger.resultCompose('✔ a')),
    )
    expect(stripVTControlCharacters(out.stdout)).toBe('✔ a\n')
  } finally {
    process.stdout.isTTY = tty.stdout
    process.stderr.isTTY = tty.stderr
    setGlobalRendererSettings({ isInteractive: false })
  }
})

test('plugin writers carry result: the built-in plugins print their results with it', () => {
  const writers = getPluginWriters('result-plugin')
  const out = withLogLevel('notice', () =>
    capture(() => writers.log.result('from a plugin')),
  )
  expect(out.stdout).toBe('from a plugin\n')
})
