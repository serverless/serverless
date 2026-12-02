// Fails when the release package declares npm dependencies that are not all
// pinned with an integrity hash in npm-shrinkwrap.json. Launchers install such
// dependencies from the npm registry at install time, so only a pinned list,
// inside the signed archive, keeps them covered by the release signature;
// launchers refuse a release after 4.35.1 that declares unpinned ones.
// Usage: node verify-dependencies-pinned.js <extracted-package-dir>
import { readFileSync, existsSync } from 'fs'
import path from 'path'

const dir = process.argv[2]
const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'))
const declared = {
  ...(pkg.dependencies || {}),
  ...(pkg.optionalDependencies || {}),
}
if (Object.keys(declared).length === 0) {
  console.log('No npm dependencies declared')
  process.exit(0)
}
const shrinkwrapPath = path.join(dir, 'npm-shrinkwrap.json')
if (!existsSync(shrinkwrapPath)) {
  console.error(
    `The package declares npm dependencies (${Object.keys(declared).join(', ')}) without npm-shrinkwrap.json pinning them.`,
  )
  process.exit(1)
}
const lock = JSON.parse(readFileSync(shrinkwrapPath, 'utf8'))
if (!(lock.lockfileVersion >= 2) || !lock.packages) {
  console.error('npm-shrinkwrap.json must be lockfileVersion 2 or later.')
  process.exit(1)
}
// Every declared dependency must have its own entry in the shrinkwrap.
const missing = Object.keys(declared).filter(
  (name) => !lock.packages[`node_modules/${name}`],
)
if (missing.length > 0) {
  console.error(
    `npm-shrinkwrap.json does not pin these declared dependencies: ${missing.join(', ')}`,
  )
  process.exit(1)
}
// A full SHA-512 digest: 64 bytes, 88 base64 characters.
const SHA512 = /^sha512-[A-Za-z0-9+/]{86}==$/
const unpinned = Object.entries(lock.packages)
  .filter(([key, entry]) => key !== '' && !entry.link && !entry.inBundle)
  .filter(([, entry]) => !SHA512.test(String(entry.integrity || '')))
  .map(([key]) => key)
if (unpinned.length > 0) {
  console.error(
    `npm-shrinkwrap.json has no sha512 integrity hash for: ${unpinned.join(', ')}`,
  )
  process.exit(1)
}
console.log('Every npm dependency is pinned with an integrity hash')
