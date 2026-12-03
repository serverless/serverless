const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const trustedKeys = require('../trustedKeys')
const { parseKeys } = require('../verify')

// The npm package must trust exactly the keys the launcher trusts for stable
// builds, in the order the launcher tries them: main.pem first, then the
// others in file-name order (binary-installer/src/verify/keys.go). Keys are
// compared by key id, so line endings in a checkout do not matter.
test('trustedKeys.js holds the launcher stable keys, in the same order', () => {
  const dir = path.join(
    __dirname,
    '..',
    '..',
    '..',
    'binary-installer',
    'src',
    'verify',
    'keys',
    'stable',
  )
  const names = (fs.existsSync(dir) ? fs.readdirSync(dir) : [])
    .filter((name) => name.endsWith('.pem'))
    .sort()
    .sort((a, b) => (a === 'main.pem' ? -1 : b === 'main.pem' ? 1 : 0))
  const launcherIds = parseKeys(
    names.map((name) => fs.readFileSync(path.join(dir, name), 'utf8')),
  ).map((key) => key.id)
  assert.deepEqual(
    parseKeys(trustedKeys).map((key) => key.id),
    launcherIds,
  )
})
