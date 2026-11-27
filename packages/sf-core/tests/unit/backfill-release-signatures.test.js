import { execFileSync, spawnSync } from 'child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'fs'
import os from 'os'
import path from 'path'
import url from 'url'

// backfill-release-signatures.sh signs archives already on an install host.
// These tests run it, and the real sign-release-file.sh it calls, with a
// stand-in `aws` that keeps the bucket in a directory and signs with a local
// test key. The script runs only on Linux in the release workflow.
const itPosix = process.platform === 'win32' ? it.skip : it

const scriptPath = path.resolve(
  path.dirname(url.fileURLToPath(import.meta.url)),
  '../../scripts/backfill-release-signatures.sh',
)

// Objects live under $STORE/<bucket>/<key>; $STORE/.versions/<key> holds a
// version count other than 1; $VERSIONING is the bucket's versioning status.
const STAND_IN = `#!/bin/bash
set -e
arg() { local want=$1; shift; while [ $# -gt 0 ]; do [ "$1" = "$want" ] && { echo "$2"; return; }; shift; done; }
case "$1 $2" in
  "kms get-public-key") base64 -w0 "$KMS_PUB"; echo ;;
  "kms sign")
    msg=$(printf '%s\\n' "$@" | grep '^fileb://' | sed 's#^fileb://##')
    openssl dgst -sha256 -sign "$KMS_KEY" "$msg" | base64 -w0; echo ;;
  "s3api get-bucket-versioning") echo "\${VERSIONING:-Enabled}" ;;
  "s3api list-objects-v2")
    b=$(arg --bucket "$@"); p=$(arg --prefix "$@")
    ( cd "$STORE/$b" && find . -type f | sed 's#^\\./##' | grep "^$p" | sort | tr '\\n' '\\t' ); echo ;;
  "s3api head-object")
    b=$(arg --bucket "$@"); k=$(arg --key "$@"); [ -f "$STORE/$b/$k" ] ;;
  "s3api list-object-versions")
    p=$(arg --prefix "$@"); cat "$STORE/.versions/$p" 2>/dev/null || echo 1 ;;
  "s3api put-object")
    b=$(arg --bucket "$@"); k=$(arg --key "$@"); f=$(arg --body "$@"); t="$STORE/$b/$k"
    mkdir -p "$(dirname "$t")"
    if [ -e "$t" ]; then echo "An error occurred (PreconditionFailed)" >&2; exit 254; fi
    cp "$f" "$t"; echo '{}' ;;
  "s3api get-object")
    b=$(arg --bucket "$@"); k=$(arg --key "$@"); out=\${@: -1}; cp "$STORE/$b/$k" "$out"; echo '{}' ;;
  *) echo "unexpected: $*" >&2; exit 2 ;;
esac
`

const PATTERN = '^serverless-[0-9]+\\.[0-9]+\\.[0-9]+\\.tgz$'
let dir
const store = (key) => path.join(dir, 'store/install.example.com', key)
const put = (key, body = key) => {
  mkdirSync(path.dirname(store(key)), { recursive: true })
  writeFileSync(store(key), body)
}
const keyId = () =>
  execFileSync('bash', [
    '-c',
    `sha256sum < "${path.join(dir, 'release.pub.der')}" | cut -c1-8`,
  ])
    .toString()
    .trim()

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'backfill-release-signatures-'))
  mkdirSync(path.join(dir, 'bin'))
  mkdirSync(path.join(dir, 'store/.versions/archives'), { recursive: true })
  writeFileSync(path.join(dir, 'bin/aws'), STAND_IN)
  chmodSync(path.join(dir, 'bin/aws'), 0o755)
  const pem = path.join(dir, 'release.pem')
  execFileSync('openssl', [
    'ecparam',
    '-name',
    'prime256v1',
    '-genkey',
    '-noout',
    '-out',
    pem,
  ])
  execFileSync('openssl', [
    'pkey',
    '-in',
    pem,
    '-pubout',
    '-out',
    path.join(dir, 'release.pub.pem'),
  ])
  execFileSync('openssl', [
    'pkey',
    '-in',
    pem,
    '-pubout',
    '-outform',
    'DER',
    '-out',
    path.join(dir, 'release.pub.der'),
  ])
  put('archives/serverless-4.1.0.tgz')
  put('archives/serverless-4.2.0.tgz')
  put('archives/canary.tgz')
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const run = ({ dryRun = false, versioning } = {}) => {
  const result = spawnSync(
    'bash',
    [
      scriptPath,
      'install.example.com',
      'archives',
      PATTERN,
      'alias/release',
      path.join(dir, 'release.pub.pem'),
      ...(dryRun ? ['--dry-run'] : []),
    ],
    {
      env: {
        PATH: `${path.join(dir, 'bin')}:/usr/bin:/bin`,
        KMS_PUB: path.join(dir, 'release.pub.der'),
        KMS_KEY: path.join(dir, 'release.pem'),
        STORE: path.join(dir, 'store'),
        ...(versioning && { VERSIONING: versioning }),
      },
    },
  )
  return {
    status: result.status,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  }
}
const isSigned = (name) =>
  existsSync(store(`archives/${name}.sha256`)) &&
  existsSync(store(`archives/${name}.sha256.${keyId()}.sig`))

describe('backfill-release-signatures.sh', () => {
  itPosix('signs every matching archive and nothing else', () => {
    const { status, stdout } = run()
    expect(status).toBe(0)
    expect(isSigned('serverless-4.1.0.tgz')).toBe(true)
    expect(isSigned('serverless-4.2.0.tgz')).toBe(true)
    expect(existsSync(store('archives/canary.tgz.sha256'))).toBe(false)
    expect(stdout).toMatch(/Signed 2, already signed 0, left unsigned 0/)
  })

  itPosix('skips archives that are already signed on a second run', () => {
    expect(run().status).toBe(0)
    const { status, stdout } = run()
    expect(status).toBe(0)
    expect(stdout).toMatch(/Signed 0, already signed 2, left unsigned 0/)
  })

  itPosix(
    'leaves an archive replaced after release unsigned and exits 2',
    () => {
      writeFileSync(
        path.join(dir, 'store/.versions/archives/serverless-4.1.0.tgz'),
        '2',
      )
      const { status, stdout } = run()
      expect(status).toBe(2)
      expect(isSigned('serverless-4.1.0.tgz')).toBe(false)
      expect(isSigned('serverless-4.2.0.tgz')).toBe(true)
      expect(stdout).toMatch(
        /replaced after release: serverless-4\.1\.0\.tgz \(2 versions\)/,
      )
    },
  )

  itPosix('changes nothing in a dry run', () => {
    const { status, stdout } = run({ dryRun: true })
    expect(status).toBe(0)
    expect(stdout).toMatch(/Would sign 2/)
    expect(isSigned('serverless-4.1.0.tgz')).toBe(false)
  })

  itPosix('says when the bucket cannot show replaced archives', () => {
    const { status, stdout } = run({ versioning: 'None' })
    expect(status).toBe(0)
    expect(stdout).toMatch(/has no versioning/)
    expect(isSigned('serverless-4.1.0.tgz')).toBe(true)
  })

  itPosix('prints the key id, never the KMS key name', () => {
    const { stdout, stderr } = run()
    expect(stdout).toMatch(new RegExp(`key id ${keyId()}`))
    expect(stdout + stderr).not.toMatch(/alias\/release/)
  })
})
