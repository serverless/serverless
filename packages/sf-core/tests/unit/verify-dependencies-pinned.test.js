import { spawnSync } from 'child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import os from 'os'
import path from 'path'
import url from 'url'

// The release package check refuses npm dependencies that are not pinned with
// an integrity hash, because launchers install them at install time from the
// npm registry, outside the release signature.
const scriptPath = path.resolve(
  path.dirname(url.fileURLToPath(import.meta.url)),
  '../../scripts/verify-dependencies-pinned.js',
)

// A real SHA-512 integrity value (of the empty string).
const INTEGRITY =
  'sha512-z4PhNX7vuL3xVChQ1m2AB9Yg5AULVxXcg/SpIdNs6c5H0NE8XYXysP+DGNKHfuwvY7kxvUdBeoGlODJ6+SfaPg=='

let dir
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'verify-dependencies-pinned-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const run = (pkg, shrinkwrap) => {
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg))
  if (shrinkwrap)
    writeFileSync(
      path.join(dir, 'npm-shrinkwrap.json'),
      JSON.stringify(shrinkwrap),
    )
  const result = spawnSync('node', [scriptPath, dir])
  return { status: result.status, stderr: result.stderr.toString() }
}

describe('verify-dependencies-pinned.js', () => {
  it('passes a package that declares no dependencies, as releases do today', () => {
    expect(run({ dependencies: {} }).status).toBe(0)
    expect(run({}).status).toBe(0)
  })

  it('passes dependencies pinned with sha512 integrity hashes', () => {
    const { status } = run(
      { dependencies: { a: '1.0.0' } },
      {
        lockfileVersion: 3,
        packages: {
          '': {},
          'node_modules/a': { integrity: INTEGRITY },
          'node_modules/local': { link: true },
        },
      },
    )
    expect(status).toBe(0)
  })

  it('refuses dependencies without a shrinkwrap', () => {
    const { status, stderr } = run({ optionalDependencies: { a: '^1' } })
    expect(status).toBe(1)
    expect(stderr).toMatch(/without npm-shrinkwrap.json/)
  })

  it('refuses a package the shrinkwrap does not pin with sha512', () => {
    const { status, stderr } = run(
      { dependencies: { a: '1.0.0' } },
      {
        lockfileVersion: 3,
        packages: {
          '': {},
          'node_modules/a': { integrity: 'sha1-AAAA' },
          'node_modules/b': {},
        },
      },
    )
    expect(status).toBe(1)
    expect(stderr).toMatch(/node_modules\/a, node_modules\/b/)
  })

  it('refuses a declared dependency the shrinkwrap does not list', () => {
    const { status, stderr } = run(
      { dependencies: { a: '^1' } },
      { lockfileVersion: 3, packages: { '': {} } },
    )
    expect(status).toBe(1)
    expect(stderr).toMatch(/does not pin these declared dependencies: a/)
  })

  it('refuses a truncated sha512 integrity hash', () => {
    const { status, stderr } = run(
      { dependencies: { a: '1.0.0' } },
      {
        lockfileVersion: 3,
        packages: { '': {}, 'node_modules/a': { integrity: 'sha512-AAAA' } },
      },
    )
    expect(status).toBe(1)
    expect(stderr).toMatch(/node_modules\/a/)
  })

  it('refuses a lockfile older than version 2', () => {
    expect(
      run(
        { dependencies: { a: '1.0.0' } },
        { lockfileVersion: 1, dependencies: {} },
      ).status,
    ).toBe(1)
  })
})
