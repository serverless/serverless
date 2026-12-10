import { describe, expect, it } from '@jest/globals'
import {
  getWebAppLanguage,
  getWebAppRuntime,
  isSupportedRuntime,
} from '../../../../../../lib/plugins/aws/web-apps/runtime.js'

describe('isSupportedRuntime', () => {
  it.each(['nodejs24.x', 'nodejs26.x', 'nodejs100.x'])('accepts %p', (r) => {
    expect(isSupportedRuntime(r)).toBe(true)
  })

  it.each([
    'nodejs22.x',
    'nodejs20.x',
    'nodejs024.x',
    'nodejs24',
    'python3.12',
    24,
    undefined,
    null,
  ])('rejects %p', (r) => {
    expect(isSupportedRuntime(r)).toBe(false)
  })

  it.each(['python3.15', 'python3.16', 'python3.20', 'python3.100'])(
    'accepts %p for Python',
    (r) => {
      expect(isSupportedRuntime(r, 'python')).toBe(true)
    },
  )

  it.each([
    'python3.14',
    'python3.12',
    'python3.015',
    'python3.1',
    'python3',
    'python4.0',
    'nodejs24.x',
    15,
    undefined,
  ])('rejects %p for Python', (r) => {
    expect(isSupportedRuntime(r, 'python')).toBe(false)
  })

  it('rejects a Python runtime for Node.js', () => {
    expect(isSupportedRuntime('python3.15', 'node')).toBe(false)
  })
})

describe('getWebAppLanguage', () => {
  it.each([
    'src/main.py:app',
    'main.py',
    'src/main.py:',
    'a.py:b:c',
    'asgi:src/main.py:app',
  ])('reads %p as Python', (entry) => {
    expect(getWebAppLanguage({ entry })).toBe('python')
  })

  it.each([
    'src/server.ts',
    'src/server.js',
    'src/main.pyc',
    'src/py/server.js',
    'server.py.js',
    42,
    undefined,
  ])('reads %p as Node.js', (entry) => {
    expect(getWebAppLanguage({ entry })).toBe('node')
  })

  it('reads a missing web app as Node.js', () => {
    expect(getWebAppLanguage(undefined)).toBe('node')
  })
})

describe('getWebAppRuntime', () => {
  it("uses the web app's own runtime over provider.runtime", () => {
    expect(getWebAppRuntime({ runtime: 'nodejs24.x' }, 'nodejs26.x')).toBe(
      'nodejs24.x',
    )
    expect(getWebAppRuntime({ runtime: 'nodejs26.x' }, 'nodejs24.x')).toBe(
      'nodejs26.x',
    )
  })

  it.each(['nodejs24.x', 'nodejs26.x'])(
    'inherits provider.runtime %p without its own',
    (providerRuntime) => {
      expect(getWebAppRuntime({}, providerRuntime)).toBe(providerRuntime)
    },
  )

  it.each(['nodejs22.x', 'nodejs20.x', 'python3.12', undefined, 24, {}])(
    'falls back to nodejs24.x for provider.runtime %p',
    (providerRuntime) => {
      expect(getWebAppRuntime({}, providerRuntime)).toBe('nodejs24.x')
    },
  )

  it('falls back to nodejs24.x without a web app', () => {
    expect(getWebAppRuntime(undefined, undefined)).toBe('nodejs24.x')
  })
})

describe('getWebAppRuntime for a Python web app', () => {
  const python = (extra = {}) => ({ entry: 'src/main.py:app', ...extra })

  it("uses the web app's own runtime", () => {
    expect(
      getWebAppRuntime(python({ runtime: 'python3.16' }), 'python3.15'),
    ).toBe('python3.16')
  })

  it.each(['python3.15', 'python3.16'])(
    'inherits provider.runtime %p',
    (providerRuntime) => {
      expect(getWebAppRuntime(python(), providerRuntime)).toBe(providerRuntime)
    },
  )

  it.each(['python3.14', 'python3.12', 'nodejs24.x', 'nodejs26.x', undefined])(
    'falls back to python3.15 for provider.runtime %p',
    (providerRuntime) => {
      expect(getWebAppRuntime(python(), providerRuntime)).toBe('python3.15')
    },
  )

  it('never gives a Node web app a Python provider.runtime', () => {
    expect(getWebAppRuntime({ entry: 'src/server.ts' }, 'python3.15')).toBe(
      'nodejs24.x',
    )
  })
})
