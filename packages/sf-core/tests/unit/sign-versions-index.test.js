import { execFileSync, spawnSync } from 'child_process'
import crypto from 'crypto'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs'
import os from 'os'
import path from 'path'
import url from 'url'

// sign-versions-index.sh keeps a signed copy of the versions index as a DSSE
// envelope. These tests run it with a stand-in `aws` that keeps the bucket in
// a directory and signs with local test keys, and check each envelope with an
// independent DSSE verification written here. The script runs only on Linux
// in the release workflow.
const itPosix = process.platform === 'win32' ? it.skip : it

const scriptPath = path.resolve(
  path.dirname(url.fileURLToPath(import.meta.url)),
  '../../scripts/sign-versions-index.sh',
)
const TYPE = 'application/vnd.serverless.versions+json'

// get-object prints a sha256 ETag; put-object honours --if-match and
// --if-none-match; $CHANGE_BEFORE_PUT rewrites the index just before a put,
// as a second release job would.
const STAND_IN = `#!/bin/bash
set -e
arg() { local want=$1; shift; while [ $# -gt 0 ]; do [ "$1" = "$want" ] && { echo "$2"; return; }; shift; done; }
etag() { echo "\\"$(sha256sum < "$1" | cut -c1-16)\\""; }
case "$1 $2" in
  "kms get-public-key") base64 -w0 "$KMS_PUB"; echo ;;
  "kms sign")
    d=$(printf '%s\\n' "$@" | grep '^fileb://' | sed 's#^fileb://##')
    openssl pkeyutl -sign -inkey "$KMS_KEY" -in "$d" | base64 -w0; echo ;;
  "s3api get-object")
    k=$(arg --key "$@"); f="$STORE/$k"
    [ -f "$f" ] || { echo "An error occurred (NoSuchKey) when calling the GetObject operation" >&2; exit 254; }
    out=$(printf '%s\\n' "$@" | grep -v '^--' | grep -v -e s3api -e get-object -e "$k" -e ETag -e text -e "$(arg --bucket "$@")" | head -1)
    cp "$f" "$out"; etag "$f" ;;
  "s3api put-object")
    k=$(arg --key "$@"); f="$STORE/$k"; body=$(arg --body "$@")
    [ -n "$CHANGE_BEFORE_PUT" ] && [ -f "$f" ] && echo ' ' >> "$f"
    m=$(arg --if-match "$@"); n=$(arg --if-none-match "$@")
    if [ -n "$m" ] && { [ ! -f "$f" ] || [ "$m" != "$(etag "$f")" ]; }; then echo "An error occurred (PreconditionFailed)" >&2; exit 254; fi
    if [ -n "$n" ] && [ -f "$f" ]; then echo "An error occurred (PreconditionFailed)" >&2; exit 254; fi
    cp "$body" "$f"; echo '{}' ;;
  *) echo "unexpected: $*" >&2; exit 2 ;;
esac
`

let dir
const keyFiles = (name) => {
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
  crypto
    .createHash('sha256')
    .update(readFileSync(path.join(dir, `${name}.pub.der`)))
    .digest('hex')
    .slice(0, 8)
const pae = (payload) =>
  Buffer.concat([
    Buffer.from(`DSSEv1 ${TYPE.length} ${TYPE} ${payload.length} `),
    payload,
  ])
const indexPath = () => path.join(dir, 'store/versions.signed.json')
// An independent DSSE check: the envelope must verify with `name`'s key.
const readIndex = (name = 'main') => {
  const envelope = JSON.parse(readFileSync(indexPath(), 'utf8'))
  expect(envelope.payloadType).toBe(TYPE)
  const payload = Buffer.from(envelope.payload, 'base64')
  const signature = envelope.signatures.find((s) => s.keyid === keyId(name))
  expect(signature).toBeDefined()
  expect(
    crypto.verify(
      'sha256',
      pae(payload),
      readFileSync(path.join(dir, `${name}.pub.pem`)),
      Buffer.from(signature.sig, 'base64'),
    ),
  ).toBe(true)
  return JSON.parse(payload.toString())
}

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'sign-versions-index-'))
  for (const d of ['bin', 'store', 'trusted']) mkdirSync(path.join(dir, d))
  writeFileSync(path.join(dir, 'bin/aws'), STAND_IN)
  chmodSync(path.join(dir, 'bin/aws'), 0o755)
  keyFiles('main')
  keyFiles('standby')
  keyFiles('other')
  for (const name of ['main', 'standby'])
    writeFileSync(
      path.join(dir, `trusted/${name}.pem`),
      readFileSync(path.join(dir, `${name}.pub.pem`)),
    )
  writeFileSync(
    path.join(dir, 'store/versions.json'),
    JSON.stringify({
      blockedVersions: ['4.1.13'],
      supportedVersions: ['4.1.0', '4.2.0'],
    }),
  )
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const run = (version, { signWith = 'main', changeBeforePut } = {}) => {
  const result = spawnSync(
    'bash',
    [
      scriptPath,
      'install.example.com',
      version,
      'alias/release',
      path.join(dir, `${signWith}.pub.pem`),
      path.join(dir, 'trusted'),
    ],
    {
      env: {
        PATH: `${path.join(dir, 'bin')}:/usr/bin:/bin`,
        KMS_PUB: path.join(dir, `${signWith}.pub.der`),
        KMS_KEY: path.join(dir, `${signWith}.pem`),
        STORE: path.join(dir, 'store'),
        ...(changeBeforePut && { CHANGE_BEFORE_PUT: '1' }),
      },
    },
  )
  return {
    status: result.status,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  }
}

describe('sign-versions-index.sh', () => {
  itPosix('creates the first signed index from versions.json', () => {
    expect(run('--initialize').status).toBe(0)
    expect(readIndex()).toEqual({
      sequence: 1,
      supportedVersions: ['4.1.0', '4.2.0'],
      blockedVersions: ['4.1.13'],
    })
  })

  itPosix('adds a version and raises the sequence', () => {
    run('--initialize')
    const { status, stdout } = run('4.3.0')
    expect(status).toBe(0)
    expect(readIndex()).toMatchObject({
      sequence: 2,
      supportedVersions: ['4.1.0', '4.2.0', '4.3.0'],
    })
    expect(stdout).toMatch(new RegExp(`sequence 2 with key ${keyId('main')}`))
  })

  itPosix('leaves the index as it is when the version is already in it', () => {
    run('--initialize')
    run('4.3.0')
    const before = readFileSync(indexPath(), 'utf8')
    const { status, stdout } = run('4.3.0')
    expect(status).toBe(0)
    expect(stdout).toMatch(/already in the signed index/)
    expect(readFileSync(indexPath(), 'utf8')).toBe(before)
  })

  itPosix('builds on the signed index, not on versions.json', () => {
    run('--initialize')
    writeFileSync(
      path.join(dir, 'store/versions.json'),
      JSON.stringify({ blockedVersions: [], supportedVersions: ['9.9.9'] }),
    )
    run('4.3.0')
    expect(readIndex().supportedVersions).toEqual(['4.1.0', '4.2.0', '4.3.0'])
  })

  itPosix('refuses to build on an index that does not verify', () => {
    run('--initialize')
    const envelope = JSON.parse(readFileSync(indexPath(), 'utf8'))
    envelope.payload = Buffer.from(
      JSON.stringify({
        sequence: 1,
        supportedVersions: ['6.6.6'],
        blockedVersions: [],
      }),
    ).toString('base64')
    writeFileSync(indexPath(), JSON.stringify(envelope))
    const before = readFileSync(indexPath(), 'utf8')
    const { status, stderr } = run('4.3.0')
    expect(status).not.toBe(0)
    expect(stderr).toMatch(/INDEX_SIGNATURE_INVALID: /)
    expect(readFileSync(indexPath(), 'utf8')).toBe(before)
  })

  itPosix('accepts an index signed with the standby key', () => {
    run('--initialize', { signWith: 'standby' })
    expect(run('4.3.0').status).toBe(0)
    expect(readIndex()).toMatchObject({ sequence: 2 })
  })

  itPosix('refuses an index signed with a key that is not trusted', () => {
    run('--initialize', { signWith: 'other' })
    const { status, stderr } = run('4.3.0')
    expect(status).not.toBe(0)
    expect(stderr).toMatch(/INDEX_SIGNATURE_INVALID: /)
  })

  itPosix('needs --initialize for the first index, and only then', () => {
    expect(run('4.3.0').stderr).toMatch(/INDEX_MISSING: /)
    run('--initialize')
    expect(run('--initialize').stderr).toMatch(/INDEX_EXISTS: /)
  })

  itPosix('stops when the index changes while the job runs', () => {
    run('--initialize')
    const { status, stderr } = run('4.3.0', { changeBeforePut: true })
    expect(status).not.toBe(0)
    expect(stderr).toMatch(/INDEX_CHANGED_DURING_RELEASE: /)
  })

  itPosix('never prints the KMS key name', () => {
    const { stdout, stderr } = run('--initialize')
    expect(stdout + stderr).not.toMatch(/alias\/release/)
  })
})
