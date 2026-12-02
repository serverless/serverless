import { execFileSync, spawnSync } from 'child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs'
import os from 'os'
import path from 'path'
import url from 'url'

// sign-release-file.sh publishes a checksum file and its signature next to a
// release file. These tests run the real script with a stand-in `aws` that
// signs with a local test key and keeps uploads in a directory, so the
// signature checks are real. The script runs only on Linux in the release
// workflow.
// The stand-ins use GNU tools (base64 -w0); the release runs on Linux.
const itPosix = process.platform === 'linux' ? it : it.skip

const scriptPath = path.resolve(
  path.dirname(url.fileURLToPath(import.meta.url)),
  '../../scripts/sign-release-file.sh',
)

// kms get-public-key prints $KMS_PUB; kms sign signs with $KMS_KEY (or
// $SIGN_KEY when set, to forge a signature); s3api keeps objects under $STORE.
const STAND_IN = `#!/bin/bash
set -e
case "$1 $2" in
  "kms get-public-key") base64 -w0 "$KMS_PUB"; echo ;;
  "kms sign")
    if [ -n "$DENY_SIGN" ]; then echo "An error occurred (AccessDeniedException) when calling the Sign operation: User: arn:aws:sts::123456789012:assumed-role/x/y is not authorized to perform: kms:Sign on resource: arn:aws:kms:us-east-1:123456789012:key/0f0f0f0f-aaaa-bbbb-cccc-123456789abc because alias/framework-release-signing-stable denies it" >&2; exit 254; fi
    msg=$(printf '%s\\n' "$@" | grep '^fileb://' | sed 's#^fileb://##')
    openssl dgst -sha256 -sign "\${SIGN_KEY:-$KMS_KEY}" "$msg" | base64 -w0; echo ;;
  "s3api put-object")
    n=; while [ $# -gt 0 ]; do case "$1" in --bucket) b=$2;; --key) k=$2;; --body) f=$2;; --if-none-match) n=$2;; esac; shift; done
    if [ -n "$DENY_PUT" ]; then echo "An error occurred (AccessDenied) when calling the PutObject operation: User: arn:aws:sts::123456789012:assumed-role/release/run is not authorized" >&2; exit 254; fi
    t="$STORE/$b/$k"; mkdir -p "$(dirname "$t")"
    if [ -n "$n" ] && [ -e "$t" ]; then echo "An error occurred (PreconditionFailed) when calling the PutObject operation" >&2; exit 254; fi
    cp "$f" "$t"; echo '{}' ;;
  "s3api get-object")
    while [ $# -gt 0 ]; do case "$1" in --bucket) b=$2; shift;; --key) k=$2; shift;; --*) ;; *) out=$1;; esac; shift; done
    cp "$STORE/$b/$k" "$out"; echo '{}' ;;
  *) echo "unexpected: $*" >&2; exit 2 ;;
esac
`

let dir
const key = (name) => {
  const pem = path.join(dir, `${name}.pem`)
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
    path.join(dir, `${name}.pub.pem`),
  ])
  execFileSync('openssl', [
    'pkey',
    '-in',
    pem,
    '-pubout',
    '-outform',
    'DER',
    '-out',
    path.join(dir, `${name}.pub.der`),
  ])
}
const keyId = (name) =>
  execFileSync('bash', [
    '-c',
    `sha256sum < "${path.join(dir, `${name}.pub.der`)}" | cut -c1-8`,
  ])
    .toString()
    .trim()

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'sign-release-file-'))
  mkdirSync(path.join(dir, 'bin'))
  mkdirSync(path.join(dir, 'store'))
  writeFileSync(path.join(dir, 'bin/aws'), STAND_IN)
  chmodSync(path.join(dir, 'bin/aws'), 0o755)
  writeFileSync(path.join(dir, 'serverless-9.9.9.tgz'), 'release archive bytes')
  key('release')
  key('other')
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const run = ({
  kms = 'release',
  repo = 'release',
  signWith,
  denyPut,
  denySign,
} = {}) => {
  const result = spawnSync(
    'bash',
    [
      scriptPath,
      path.join(dir, 'serverless-9.9.9.tgz'),
      'install.example.com/archives',
      'alias/release',
      path.join(dir, `${repo}.pub.pem`),
    ],
    {
      env: {
        PATH: `${path.join(dir, 'bin')}:/usr/bin:/bin`,
        KMS_PUB: path.join(dir, `${kms}.pub.der`),
        KMS_KEY: path.join(dir, `${kms}.pem`),
        ...(signWith && { SIGN_KEY: path.join(dir, `${signWith}.pem`) }),
        STORE: path.join(dir, 'store'),
        ...(denyPut && { DENY_PUT: '1' }),
        ...(denySign && { DENY_SIGN: '1' }),
      },
    },
  )
  return { status: result.status, stderr: result.stderr.toString() }
}
const stored = (name) =>
  path.join(dir, 'store/install.example.com/archives', name)

describe('sign-release-file.sh', () => {
  itPosix('publishes a checksum file and a signature named by its key', () => {
    expect(run().status).toBe(0)
    const sig = `serverless-9.9.9.tgz.sha256.${keyId('release')}.sig`
    expect(readFileSync(stored('serverless-9.9.9.tgz.sha256'), 'utf8')).toMatch(
      /^[0-9a-f]{64} {2}serverless-9\.9\.9\.tgz\n$/,
    )
    // What a person runs to verify the release by hand
    execFileSync('bash', [
      '-c',
      `cd "${path.dirname(stored(sig))}" && base64 -d < "${sig}" > s.der && openssl dgst -sha256 -verify "${dir}/release.pub.pem" -signature s.der serverless-9.9.9.tgz.sha256`,
    ])
    execFileSync('bash', [
      '-c',
      `cp "${stored('serverless-9.9.9.tgz.sha256')}" "${dir}/" && cd "${dir}" && sha256sum -c serverless-9.9.9.tgz.sha256`,
    ])
  })

  itPosix(
    'repeats a run without failing or replacing what is published',
    () => {
      expect(run().status).toBe(0)
      const sig = stored(`serverless-9.9.9.tgz.sha256.${keyId('release')}.sig`)
      const first = readFileSync(sig, 'utf8')
      expect(run().status).toBe(0)
      expect(readFileSync(sig, 'utf8')).toBe(first)
    },
  )

  itPosix(
    'refuses a KMS key that is not the public key in the repository',
    () => {
      const { status, stderr } = run({ kms: 'other', repo: 'release' })
      expect(status).not.toBe(0)
      expect(stderr).toMatch(
        new RegExp(
          `SIGNING_KEY_MISMATCH: the signing key \\(key id ${keyId('other')}\\) is not the public key in .* \\(key id ${keyId('release')}\\)\\..*Release signing`,
        ),
      )
      expect(stderr).not.toMatch(/alias\/release/)
      expect(existsSync(stored('serverless-9.9.9.tgz.sha256'))).toBe(false)
    },
  )

  itPosix('uploads nothing when the signature does not verify', () => {
    const { status, stderr } = run({ signWith: 'other' })
    expect(status).not.toBe(0)
    expect(stderr).toMatch(/SIGNATURE_INVALID: /)
    expect(existsSync(stored('serverless-9.9.9.tgz.sha256'))).toBe(false)
  })

  itPosix('refuses a different checksum file already on the host', () => {
    mkdirSync(path.dirname(stored('x')), { recursive: true })
    writeFileSync(stored('serverless-9.9.9.tgz.sha256'), 'something else\n')
    const { status, stderr } = run()
    expect(status).not.toBe(0)
    expect(stderr).toMatch(/PUBLISHED_FILE_MISMATCH: /)
  })

  itPosix('refuses a signature on the host that does not verify', () => {
    const sig = `serverless-9.9.9.tgz.sha256.${keyId('release')}.sig`
    mkdirSync(path.dirname(stored('x')), { recursive: true })
    writeFileSync(stored(sig), 'bm90IGEgc2lnbmF0dXJl\n')
    const { status, stderr } = run()
    expect(status).not.toBe(0)
    expect(stderr).toMatch(/PUBLISHED_FILE_MISMATCH: /)
  })

  itPosix('prints AWS errors without the account id', () => {
    const { status, stderr } = run({ denyPut: true })
    expect(status).not.toBe(0)
    expect(stderr).toMatch(/AccessDenied/)
    expect(stderr).toMatch(/<account id>/)
    expect(stderr).not.toMatch(/123456789012/)
  })

  itPosix('prints a KMS error without the account id, key ARN or alias', () => {
    const { status, stderr } = run({ denySign: true })
    expect(status).not.toBe(0)
    expect(stderr).toMatch(/AccessDeniedException/)
    expect(stderr).not.toMatch(/123456789012|arn:aws:kms|alias\/framework/)
    expect(existsSync(path.join(dir, 'store/install.example.com'))).toBe(false)
  })
})
