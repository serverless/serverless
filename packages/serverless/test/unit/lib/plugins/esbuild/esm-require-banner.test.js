/**
 * An ES module bundle has no `require`, so a bundled CommonJS dependency that
 * loads a module at runtime (express's `debug` loading `tty`, the AWS SDK
 * loading `node:https`) stops with `Dynamic require of "x" is not supported`.
 * The plugin gives every ES module bundle a `require` through a
 * `createRequire` banner. These tests build with the real esbuild and run the
 * output with Node.
 */

import { jest } from '@jest/globals'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { spawnSync } from 'child_process'
import { pathToFileURL } from 'url'

const Esbuild = (await import('../../../../../lib/plugins/esbuild/index.js'))
  .default

const createdDirs = []

afterAll(() => {
  for (const dir of createdDirs) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

function makeTempDir() {
  const dir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'sls-esbuild-esm-require-')),
  )
  createdDirs.push(dir)
  return dir
}

function writeFiles(root, files) {
  for (const [relativePath, contents] of Object.entries(files)) {
    const filePath = path.join(root, ...relativePath.split('/'))
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    fs.writeFileSync(filePath, contents)
  }
}

// A CommonJS dependency that loads a Node module only when it is called, as
// `debug` loads `tty`.
const DEPENDENCY_FILES = {
  'node_modules/late-require/package.json':
    '{"name":"late-require","version":"1.0.0","main":"index.js"}\n',
  'node_modules/late-require/index.js':
    'module.exports = () => require("tty").isatty(99)\n',
}

const HANDLER =
  'import lateRequire from "late-require"\n' +
  'export const hello = async () => ({ isatty: lateRequire() })\n'

function makeService({ type, build, webApps } = {}) {
  const serviceDir = makeTempDir()
  writeFiles(serviceDir, {
    'package.json': JSON.stringify({
      name: 'svc',
      ...(type ? { type } : {}),
    }),
    'src/handler.ts': HANDLER,
    ...(webApps ? { 'src/server.ts': HANDLER } : {}),
    ...DEPENDENCY_FILES,
  })
  const functions = { hello: { handler: 'src/handler.hello' } }
  const serverless = {
    serviceDir,
    config: { serviceDir },
    configurationInput: webApps ? { webApps } : {},
    service: {
      service: 'my-service',
      provider: { runtime: 'nodejs22.x' },
      package: {},
      ...(build !== undefined ? { build } : {}),
      functions,
      getFunction: (name) => functions[name],
      getAllFunctions: () => Object.keys(functions),
    },
    pluginManager: { spawn: async () => {} },
  }
  const plugin = new Esbuild(serverless, {})
  plugin._installArtifactDependencies = async () => {}
  return { plugin, serviceDir }
}

function builtFile(plugin, name) {
  const match = fs
    .readdirSync(path.join(plugin.buildDirPath, 'src'))
    .find((file) => file.startsWith(`${name}.`) && !file.endsWith('.map'))
  return path.join(plugin.buildDirPath, 'src', match)
}

// Imports the built module in a fresh Node process and calls its handler.
function runHandler(file, { setup = '' } = {}) {
  return spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      setup +
        `const m = await import(${JSON.stringify(pathToFileURL(file).href)}); ` +
        'console.log(JSON.stringify(await m.hello()))',
    ],
    { encoding: 'utf8' },
  )
}

const BANNER_IMPORT =
  'import { createRequire as __slsCreateRequire } from "node:module";'

describe('esbuild ES module bundles get a require', () => {
  jest.setTimeout(60_000)

  test('a function bundle in a "type": "module" service loads a module at runtime', async () => {
    const { plugin } = makeService({ type: 'module' })
    await plugin._build()

    const file = builtFile(plugin, 'handler')
    expect(fs.readFileSync(file, 'utf8')).toContain(BANNER_IMPORT)

    const result = runHandler(file)
    expect(result.stderr).not.toContain('Dynamic require')
    expect(result.status).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual({ isatty: false })
  })

  test('a web app bundle in ES module format loads a module at runtime', async () => {
    const { plugin } = makeService({
      type: 'module',
      webApps: { api: { entry: 'src/server.ts' } },
    })
    await plugin.hooks['before:package:createDeploymentArtifacts']()

    const file = builtFile(plugin, 'server')
    expect(fs.readFileSync(file, 'utf8')).toContain(BANNER_IMPORT)

    const result = runHandler(file)
    expect(result.status).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual({ isatty: false })
  })

  test('format: esm in the build configuration gets the banner', async () => {
    const { plugin } = makeService({ build: { esbuild: { format: 'esm' } } })
    await plugin._build()

    expect(fs.readFileSync(builtFile(plugin, 'handler'), 'utf8')).toContain(
      BANNER_IMPORT,
    )
  })

  test('a CommonJS bundle is left without the banner', async () => {
    const { plugin } = makeService()
    await plugin._build()

    expect(fs.readFileSync(builtFile(plugin, 'handler'), 'utf8')).not.toContain(
      '__slsCreateRequire',
    )
  })

  test('the banner follows the user banner', async () => {
    const { plugin } = makeService({
      type: 'module',
      build: { esbuild: { banner: { js: '// user banner' } } },
    })
    await plugin._build()

    const contents = fs.readFileSync(builtFile(plugin, 'handler'), 'utf8')
    expect(contents.indexOf('// user banner')).toBeGreaterThanOrEqual(0)
    expect(contents.indexOf('// user banner')).toBeLessThan(
      contents.indexOf(BANNER_IMPORT),
    )
  })

  test('a user banner with its own createRequire still gets the banner', async () => {
    // Neither form defines a global `require`: a bundle-scoped `const
    // require` and a differently named binding both leave esbuild's helper
    // without one.
    for (const userBanner of [
      'import { createRequire } from "module"; const require = createRequire(import.meta.url);',
      'import { createRequire } from "node:module"; const req = createRequire(import.meta.url);',
    ]) {
      const { plugin } = makeService({
        type: 'module',
        build: { esbuild: { banner: { js: userBanner } } },
      })
      await plugin._build()

      const file = builtFile(plugin, 'handler')
      const contents = fs.readFileSync(file, 'utf8')
      expect(contents).toContain(userBanner)
      expect(contents).toContain(BANNER_IMPORT)
      expect(runHandler(file).status).toBe(0)
    }
  })

  test('a user banner that already holds the banner is kept as written', async () => {
    const userBanner =
      'import { createRequire as __slsCreateRequire } from "node:module"; ' +
      'globalThis.require ??= __slsCreateRequire(import.meta.url);'
    const { plugin } = makeService({
      type: 'module',
      build: { esbuild: { banner: { js: userBanner } } },
    })
    await plugin._build()

    const file = builtFile(plugin, 'handler')
    const contents = fs.readFileSync(file, 'utf8')
    expect(contents.split('__slsCreateRequire(').length).toBe(2)
    expect(runHandler(file).status).toBe(0)
  })

  test('a user banner that holds the banner after a URL string is kept as written', async () => {
    const userBanner =
      'const endpoint = "https://example.com"; ' +
      'import { createRequire as __slsCreateRequire } from "node:module"; ' +
      'globalThis.require ??= __slsCreateRequire(import.meta.url);'
    const { plugin } = makeService({
      type: 'module',
      build: { esbuild: { banner: { js: userBanner } } },
    })
    await plugin._build()

    const file = builtFile(plugin, 'handler')
    const contents = fs.readFileSync(file, 'utf8')
    expect(contents.split('__slsCreateRequire(').length).toBe(2)
    expect(runHandler(file).status).toBe(0)
  })

  test('a user banner that only mentions the alias still gets the banner', async () => {
    for (const userBanner of [
      '// __slsCreateRequire compatibility',
      '// createRequire as __slsCreateRequire',
      '// import { createRequire as __slsCreateRequire } from "node:module";',
      '/* import { createRequire as __slsCreateRequire } from "node:module"; */',
      'globalThis.note = \'import { createRequire as __slsCreateRequire } from "node:module"\';',
    ]) {
      const { plugin } = makeService({
        type: 'module',
        build: { esbuild: { banner: { js: userBanner } } },
      })
      await plugin._build()

      const file = builtFile(plugin, 'handler')
      const contents = fs.readFileSync(file, 'utf8')
      expect(contents).toContain(userBanner)
      expect(contents).toContain(`\n${BANNER_IMPORT}`)
      const result = runHandler(file)
      expect(result.stderr).not.toContain('Dynamic require')
      expect(result.status).toBe(0)
    }
  })

  test('a banner with only a css entry gets the js banner', async () => {
    const { plugin } = makeService({
      type: 'module',
      build: { esbuild: { banner: { css: '/* css */' } } },
    })
    await plugin._build()

    expect(fs.readFileSync(builtFile(plugin, 'handler'), 'utf8')).toContain(
      BANNER_IMPORT,
    )
  })

  test('a banner that is not an object reaches esbuild as written', async () => {
    const { plugin } = makeService({
      type: 'module',
      build: { esbuild: { banner: '// not an object' } },
    })
    await expect(plugin._build()).rejects.toThrow(/"banner" must be an object/)
  })

  test('a global require that already exists is kept', async () => {
    const { plugin } = makeService({ type: 'module' })
    await plugin._build()

    const result = runHandler(builtFile(plugin, 'handler'), {
      setup:
        'globalThis.require = (id) => ({ isatty: () => `preset ${id}` }); ',
    })
    expect(result.status).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual({ isatty: 'preset tty' })
  })

  test('bundle: false leaves the emitted modules without the banner', async () => {
    const { plugin } = makeService({
      type: 'module',
      build: { esbuild: { bundle: false } },
    })
    await plugin._build()

    expect(fs.readFileSync(builtFile(plugin, 'handler'), 'utf8')).not.toContain(
      '__slsCreateRequire',
    )
  })
})
