const { test, describe, before, after, beforeEach } = require('node:test')
const assert = require('node:assert/strict')

const {
  CODE,
  UNAVAILABLE_CODE,
  compareVersions,
  fetchVerifiedLauncher,
  parseKeys,
} = require('../verify')
const { download } = require('../download')
const { makeKey, signedFiles, startHost } = require('./signed-host')

const platform = 'linux-amd64'
const body = Buffer.from('launcher build bytes')
const main = makeKey()
const standby = makeKey()

let host
before(async () => {
  host = await startHost({})
})
after(() => host.close())
beforeEach(() => {
  host.files = signedFiles({ version: '1.0.0', platform, body, signer: main })
})

const fetchLauncher = (keys = [main.key, standby.key]) =>
  fetchVerifiedLauncher({
    baseUrl: host.baseUrl,
    platform,
    keys,
    fetchFile: (url, maxBytes) => download(url, null, undefined, maxBytes),
  })

const rejectsWith = (promise, detail, code = CODE) =>
  assert.rejects(promise, (e) => {
    assert.equal(e.code, code)
    assert.match(e.message, /^Serverless Framework was not installed: /)
    assert.match(e.message, detail)
    const anchor = code.toLowerCase().replaceAll('_', '-')
    assert.ok(
      e.message.endsWith(
        `Nothing was installed (${code}). See https://www.serverless.com/framework/docs/guides/verifying-downloads#${anchor}`,
      ),
      e.message,
    )
    return true
  })

describe('fetchVerifiedLauncher', () => {
  test('returns the build named by latest.txt once it verifies', async () => {
    const result = await fetchLauncher()
    assert.equal(result.version, '1.0.0')
    assert.deepEqual(result.body, body)
  })

  test('uses the next trusted key when the first has no signature', async () => {
    host.files = signedFiles({
      version: '1.2.0',
      platform,
      body,
      signer: standby,
    })
    const result = await fetchLauncher()
    assert.equal(result.version, '1.2.0')
  })

  test('moves on to the next key when a signature file is not a signature', async () => {
    host.files = {
      ...signedFiles({ version: '1.2.0', platform, body, signer: standby }),
      [`/serverless-1.2.0-linux-amd64.sha256.${main.key.id}.sig`]: Buffer.alloc(
        8192,
        'x',
      ),
    }
    const result = await fetchLauncher()
    assert.equal(result.version, '1.2.0')
  })

  test('moves on to the next key when a signature comes back empty (HTTP 204)', async () => {
    host.files = {
      ...signedFiles({ version: '1.2.0', platform, body, signer: standby }),
      [`/serverless-1.2.0-linux-amd64.sha256.${main.key.id}.sig`]: 204,
    }
    const result = await fetchLauncher()
    assert.equal(result.version, '1.2.0')
  })

  test('refuses a checksum file that is not a checksum file (larger than 4 KB)', async () => {
    host.files['/serverless-1.0.0-linux-amd64.sha256'] = Buffer.alloc(8192, 'x')
    await rejectsWith(fetchLauncher(), /\.sha256 is larger than 4096 bytes/)
  })

  test('refuses a build that differs from its signed checksum', async () => {
    host.files['/serverless-1.0.0-linux-amd64'] = Buffer.from('changed')
    await rejectsWith(
      fetchLauncher(),
      /has sha256 [0-9a-f]{64}; its signed checksum is/,
    )
  })

  test('refuses a checksum file changed after signing', async () => {
    host.files['/serverless-1.0.0-linux-amd64.sha256'] = Buffer.from(
      `${'0'.repeat(64)}  serverless-1.0.0-linux-amd64\n`,
    )
    await rejectsWith(fetchLauncher(), /does not verify with key [0-9a-f]{8}/)
  })

  test('refuses a build signed only by an untrusted key', async () => {
    await rejectsWith(
      fetchLauncher([standby.key]),
      /no signature by a trusted key was found/,
      UNAVAILABLE_CODE,
    )
  })

  test('reports a checksum that is not served as unavailable', async () => {
    const saved = host.files['/serverless-1.0.0-linux-amd64.sha256']
    delete host.files['/serverless-1.0.0-linux-amd64.sha256']
    await rejectsWith(
      fetchLauncher(),
      /serverless-1\.0\.0-linux-amd64\.sha256 returned HTTP 404/,
      UNAVAILABLE_CODE,
    )
    host.files['/serverless-1.0.0-linux-amd64.sha256'] = saved
  })

  test('reports a verified build that is not served as unavailable', async () => {
    delete host.files['/serverless-1.0.0-linux-amd64']
    await rejectsWith(
      fetchLauncher(),
      /serverless-1\.0\.0-linux-amd64 returned HTTP 404/,
      UNAVAILABLE_CODE,
    )
  })

  test('refuses a signed checksum that names another file', async () => {
    const other = signedFiles({
      version: '1.0.0',
      platform: 'darwin-arm64',
      body,
      signer: main,
    })
    host.files['/serverless-1.0.0-linux-amd64.sha256'] =
      other['/serverless-1.0.0-darwin-arm64.sha256']
    host.files[`/serverless-1.0.0-linux-amd64.sha256.${main.key.id}.sig`] =
      other[`/serverless-1.0.0-darwin-arm64.sha256.${main.key.id}.sig`]
    await rejectsWith(fetchLauncher(), /names serverless-1\.0\.0-darwin-arm64/)
  })

  test('refuses a launcher older than the first one that verifies', async () => {
    host.files = signedFiles({ version: '0.9.9', platform, body, signer: main })
    await rejectsWith(
      fetchLauncher(),
      /names version 0\.9\.9, older than 1\.0\.0/,
    )
  })

  test('refuses a latest.txt that names no version', async () => {
    host.files['/latest.txt'] = Buffer.from('<html>')
    await rejectsWith(fetchLauncher(), /did not name a launcher version/)
    delete host.files['/latest.txt']
    await rejectsWith(
      fetchLauncher(),
      /latest\.txt returned HTTP 404/,
      UNAVAILABLE_CODE,
    )
  })

  test('refuses to install without trusted keys', async () => {
    await rejectsWith(fetchLauncher([]), /this package has no trusted keys/)
  })

  test('never downloads the build before its signature verifies', async () => {
    host.requests.length = 0
    await rejectsWith(
      fetchLauncher([standby.key]),
      /no signature/,
      UNAVAILABLE_CODE,
    )
    assert.equal(
      host.requests.some((url) =>
        url.endsWith('/serverless-1.0.0-linux-amd64'),
      ),
      false,
    )
  })

  test('a network failure stays a network error', async () => {
    await assert.rejects(
      fetchVerifiedLauncher({
        baseUrl: 'http://127.0.0.1:9/installer-builds',
        platform,
        keys: [main.key],
        fetchFile: (url, maxBytes) => download(url, null, undefined, maxBytes),
      }),
      (e) => e.code !== CODE,
    )
  })
})

describe('parseKeys', () => {
  test('computes the key id from the DER public key', () => {
    const crypto = require('node:crypto')
    const der = crypto
      .createPublicKey(main.pem)
      .export({ type: 'spki', format: 'der' })
    const id = crypto.createHash('sha256').update(der).digest('hex').slice(0, 8)
    assert.equal(parseKeys([main.pem])[0].id, id)
  })

  test('rejects a key that is not ECDSA P-256', () => {
    const crypto = require('node:crypto')
    const { publicKey } = crypto.generateKeyPairSync('ed25519')
    assert.throws(
      () => parseKeys([publicKey.export({ type: 'spki', format: 'pem' })]),
      /not an ECDSA P-256 public key/,
    )
  })
})

test('compareVersions compares numerically', () => {
  assert.equal(compareVersions('1.10.0', '1.9.0'), 1)
  assert.equal(compareVersions('1.0.0', '1.0.0'), 0)
  assert.equal(compareVersions('0.9.9', '1.0.0'), -1)
})
