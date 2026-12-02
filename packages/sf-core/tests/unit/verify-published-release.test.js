import { execFileSync, spawnSync } from 'child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import os from 'os'
import path from 'path'
import url from 'url'

// verify-published-release.sh downloads an archive with its checksum and
// signature and verifies them. These tests serve the files from a directory
// through file:// URLs. The script runs only on Linux in the release workflow.
// The stand-ins use GNU tools (base64 -w0); the release runs on Linux.
const itPosix = process.platform === 'linux' ? it : it.skip

const scriptPath = path.resolve(
  path.dirname(url.fileURLToPath(import.meta.url)),
  '../../scripts/verify-published-release.sh',
)

let dir
let keyId
const sh = (cmd) =>
  execFileSync('bash', ['-c', cmd], { cwd: dir }).toString().trim()

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'verify-published-release-'))
  sh('openssl ecparam -name prime256v1 -genkey -noout -out key.pem')
  sh('openssl pkey -in key.pem -pubout -out pub.pem')
  keyId = sh(
    'openssl pkey -pubin -in pub.pem -outform DER | sha256sum | cut -c1-8',
  )
  writeFileSync(path.join(dir, 'serverless-9.9.9.tgz'), 'archive bytes')
  sh('sha256sum serverless-9.9.9.tgz > serverless-9.9.9.tgz.sha256')
  sh(
    `openssl dgst -sha256 -sign key.pem serverless-9.9.9.tgz.sha256 | base64 -w0 > serverless-9.9.9.tgz.sha256.${keyId}.sig`,
  )
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const run = () => {
  const result = spawnSync('bash', [
    scriptPath,
    url.pathToFileURL(dir).href,
    'serverless-9.9.9.tgz',
    path.join(dir, 'pub.pem'),
  ])
  return { status: result.status, stderr: result.stderr.toString() }
}

describe('verify-published-release.sh', () => {
  itPosix('verifies a correctly published release', () => {
    expect(run().status).toBe(0)
  })

  itPosix('stops when the archive differs from its checksum', () => {
    writeFileSync(path.join(dir, 'serverless-9.9.9.tgz'), 'changed bytes')
    const { status, stderr } = run()
    expect(status).not.toBe(0)
    expect(stderr).toMatch(/PUBLISHED_RELEASE_UNVERIFIED: .*does not match/)
  })

  itPosix('stops when the checksum file was changed after signing', () => {
    writeFileSync(
      path.join(dir, 'serverless-9.9.9.tgz.sha256'),
      `${'0'.repeat(64)}  serverless-9.9.9.tgz\n`,
    )
    const { status, stderr } = run()
    expect(status).not.toBe(0)
    expect(stderr).toMatch(/PUBLISHED_RELEASE_UNVERIFIED: .*signature/)
  })

  itPosix('stops when the signature is missing', () => {
    sh(`rm serverless-9.9.9.tgz.sha256.${keyId}.sig`)
    const { status, stderr } = run()
    expect(status).not.toBe(0)
    expect(stderr).toMatch(
      /PUBLISHED_RELEASE_UNVERIFIED: .*could not be downloaded/,
    )
  })
})
