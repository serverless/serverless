import { execFileSync, spawnSync } from 'child_process'
import crypto from 'crypto'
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

// sign-versions-index.sh publishes each version list as a write-once
// versions-<n>.json, signed like an archive, and then points versions-latest.txt
// at it. These tests run the real script, and the real sign-release-file.sh it
// calls, with a stand-in `aws` that keeps the bucket in a directory and signs
// with local test keys. Each list is checked here the way a launcher checks
// it. The script runs only on Linux in the release workflow.
// The stand-ins use GNU tools (base64 -w0); the release runs on Linux.
const itPosix = process.platform === 'linux' ? it : it.skip

const scriptPath = path.resolve(
  path.dirname(url.fileURLToPath(import.meta.url)),
  '../../scripts/sign-versions-index.sh',
)
const BUCKET = 'install.example.com'

// kms sign signs the RAW message with $KMS_KEY; get-object prints an ETag;
// put-object honours --if-match and --if-none-match; $CHANGE_POINTER_BEFORE_PUT
// rewrites the pointer just before it is replaced, as a second job would.
const STAND_IN = `#!/bin/bash
set -e
etag() { echo "\\"$(sha256sum < "$1" | cut -c1-16)\\""; }
case "$1 $2" in
  "kms get-public-key") base64 -w0 "$KMS_PUB"; echo ;;
  "kms sign")
    msg=$(printf '%s\\n' "$@" | grep '^fileb://' | sed 's#^fileb://##')
    openssl dgst -sha256 -sign "$KMS_KEY" "$msg" | base64 -w0; echo ;;
  "s3api get-object")
    shift 2
    while [ $# -gt 0 ]; do case "$1" in --bucket|--key|--query|--output) eval "\${1#--}=\\$2"; shift;; *) out=$1;; esac; shift; done
    f="$STORE/$bucket/$key"
    [ -f "$f" ] || { echo "An error occurred (NoSuchKey) when calling the GetObject operation" >&2; exit 254; }
    cp "$f" "$out"; etag "$f" ;;
  "s3api put-object")
    shift 2; m=; n=; cc=
    while [ $# -gt 0 ]; do case "$1" in
      --bucket) bucket=$2;; --key) key=$2;; --body) body=$2;;
      --if-match) m=$2;; --if-none-match) n=$2;; --cache-control) cc=$2;; esac; shift; done
    f="$STORE/$bucket/$key"; mkdir -p "$(dirname "$f")"
    [ "$key" = versions-latest.txt ] && [ -n "$CHANGE_POINTER_BEFORE_PUT" ] && [ -f "$f" ] && echo ' ' >> "$f"
    if [ -n "$m" ] && { [ ! -f "$f" ] || [ "$m" != "$(etag "$f")" ]; }; then echo "An error occurred (PreconditionFailed)" >&2; exit 254; fi
    if [ -n "$n" ] && [ -f "$f" ]; then echo "An error occurred (PreconditionFailed)" >&2; exit 254; fi
    mkdir -p "$(dirname "$STORE/.cache-control/$bucket/$key")"; printf '%s' "$cc" > "$STORE/.cache-control/$bucket/$key"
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
const stored = (key) => path.join(dir, 'store', BUCKET, key)
const cacheControl = (key) =>
  readFileSync(path.join(dir, 'store', '.cache-control', BUCKET, key), 'utf8')
const pointer = () => readFileSync(stored('versions-latest.txt'), 'utf8')

// Checks the list the pointer names as a launcher does: the checksum file is
// signed by `name`'s key, names the file and matches it, and the sequence
// inside equals the pointer.
const readIndex = (name = 'main') => {
  const n = pointer().trim()
  const file = `versions-${n}.json`
  const body = readFileSync(stored(file))
  const checksum = readFileSync(stored(`${file}.sha256`))
  expect(checksum.toString()).toBe(
    `${crypto.createHash('sha256').update(body).digest('hex')}  ${file}\n`,
  )
  expect(
    crypto.verify(
      'sha256',
      checksum,
      readFileSync(path.join(dir, `${name}.pub.pem`)),
      Buffer.from(
        readFileSync(stored(`${file}.sha256.${keyId(name)}.sig`), 'utf8'),
        'base64',
      ),
    ),
  ).toBe(true)
  const index = JSON.parse(body)
  expect(String(index.sequence)).toBe(n)
  return index
}

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'sign-versions-index-'))
  for (const d of ['bin', `store/${BUCKET}`, 'trusted'])
    mkdirSync(path.join(dir, d), { recursive: true })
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
    stored('versions.json'),
    JSON.stringify({
      blockedVersions: ['4.1.13'],
      supportedVersions: ['4.1.0', '4.2.0'],
    }),
  )
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const run = (version, { signWith = 'main', changePointer, dryRun } = {}) => {
  const result = spawnSync(
    'bash',
    [
      scriptPath,
      BUCKET,
      ...[].concat(version),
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
        ...(changePointer && { CHANGE_POINTER_BEFORE_PUT: '1' }),
        ...(dryRun && { DRY_RUN: '1' }),
      },
    },
  )
  return {
    status: result.status,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  }
}

const legacy = () => JSON.parse(readFileSync(stored('versions.json'), 'utf8'))

describe('sign-versions-index.sh block and unblock', () => {
  itPosix(
    'blocks a released version in a new signed list and in versions.json',
    () => {
      run('--initialize')
      const { status, stdout } = run(['--block', '4.2.0'])
      expect(status).toBe(0)
      expect(pointer()).toBe('2\n')
      expect(readIndex()).toEqual({
        sequence: 2,
        supportedVersions: ['4.1.0', '4.2.0'],
        blockedVersions: ['4.1.13', '4.2.0'],
      })
      expect(legacy().blockedVersions).toEqual(['4.1.13', '4.2.0'])
      expect(legacy().supportedVersions).toEqual(['4.1.0', '4.2.0'])
      expect(stdout).toMatch(/Updated blockedVersions in versions.json/)
    },
  )

  itPosix('unblocks a version in both lists', () => {
    run('--initialize')
    expect(run(['--unblock', '4.1.13']).status).toBe(1)
    run('4.1.13')
    expect(run(['--unblock', '4.1.13']).status).toBe(0)
    expect(readIndex().blockedVersions).toEqual([])
    expect(legacy().blockedVersions).toEqual([])
  })

  itPosix('refuses a version that was never released', () => {
    run('--initialize')
    const { status, stderr } = run(['--block', '9.9.9'])
    expect(status).toBe(1)
    expect(stderr).toMatch(/VERSION_NOT_RELEASED/)
    expect(pointer()).toBe('1\n')
    expect(legacy().blockedVersions).toEqual(['4.1.13'])
  })

  itPosix(
    'finishes versions.json on a re-run when the signed list already has the change',
    () => {
      run('--initialize')
      run(['--block', '4.2.0'])
      // As if the first run stopped before versions.json was written.
      writeFileSync(
        stored('versions.json'),
        JSON.stringify({
          blockedVersions: ['4.1.13'],
          supportedVersions: ['4.1.0', '4.2.0'],
        }),
      )
      const { status, stdout } = run(['--block', '4.2.0'])
      expect(status).toBe(0)
      expect(stdout).toMatch(/already blocked in the signed index/)
      expect(existsSync(stored('versions-3.json'))).toBe(false)
      expect(legacy().blockedVersions).toEqual(['4.1.13', '4.2.0'])
    },
  )

  itPosix('a dry run shows the new list and changes nothing', () => {
    run('--initialize')
    const { status, stdout } = run(['--block', '4.2.0'], { dryRun: true })
    expect(status).toBe(0)
    expect(stdout).toMatch(/Dry run: would publish versions-2.json/)
    expect(stdout).toMatch(/"4.2.0"/)
    expect(pointer()).toBe('1\n')
    expect(existsSync(stored('versions-2.json'))).toBe(false)
    expect(legacy().blockedVersions).toEqual(['4.1.13'])
  })

  itPosix(
    'a dry run changes nothing when only versions.json is missing the change',
    () => {
      run('--initialize')
      run(['--block', '4.2.0'])
      const before = JSON.stringify({
        blockedVersions: ['4.1.13'],
        supportedVersions: ['4.1.0', '4.2.0'],
      })
      writeFileSync(stored('versions.json'), before)
      const { status, stdout } = run(['--block', '4.2.0'], { dryRun: true })
      expect(status).toBe(0)
      expect(stdout).toMatch(
        /Dry run: would set blockedVersions in versions.json to \["4.1.13","4.2.0"\]/,
      )
      expect(readFileSync(stored('versions.json'), 'utf8')).toBe(before)
    },
  )

  itPosix('needs a version number', () => {
    run('--initialize')
    const { status, stderr } = run(['--block', 'latest'])
    expect(status).toBe(1)
    expect(stderr).toMatch(/--block needs a version such as 4.48.0/)
  })
})

describe('sign-versions-index.sh', () => {
  itPosix('creates versions-1.json from versions.json and points to it', () => {
    expect(run('--initialize').status).toBe(0)
    expect(pointer()).toBe('1\n')
    expect(readIndex()).toEqual({
      sequence: 1,
      supportedVersions: ['4.1.0', '4.2.0'],
      blockedVersions: ['4.1.13'],
    })
  })

  // Launchers refuse a lower list number and a blocked version must reach
  // them soon, so the CDN may keep the pointer and versions.json only briefly.
  itPosix(
    'uploads the pointer and versions.json with a short cache time',
    () => {
      run('--initialize')
      run('4.3.0')
      expect(cacheControl('versions-latest.txt')).toBe('max-age=300')
      run(['--block', '4.3.0'])
      expect(cacheControl('versions-latest.txt')).toBe('max-age=300')
      expect(cacheControl('versions.json')).toBe('max-age=300')
    },
  )

  itPosix('publishes the next numbered list and keeps the earlier one', () => {
    run('--initialize')
    const first = readFileSync(stored('versions-1.json'), 'utf8')
    const { status, stdout } = run('4.3.0')
    expect(status).toBe(0)
    expect(pointer()).toBe('2\n')
    expect(readIndex()).toMatchObject({
      sequence: 2,
      supportedVersions: ['4.1.0', '4.2.0', '4.3.0'],
    })
    expect(readFileSync(stored('versions-1.json'), 'utf8')).toBe(first)
    expect(stdout).toMatch(new RegExp(`sequence 2 with key ${keyId('main')}`))
  })

  itPosix('changes nothing when the version is already listed', () => {
    run('--initialize')
    run('4.3.0')
    const { status, stdout } = run('4.3.0')
    expect(status).toBe(0)
    expect(stdout).toMatch(/already in the signed index \(sequence 2\)/)
    expect(pointer()).toBe('2\n')
    expect(existsSync(stored('versions-3.json'))).toBe(false)
  })

  itPosix('finishes a run that stopped before moving the pointer', () => {
    run('--initialize')
    run('4.3.0')
    writeFileSync(stored('versions-latest.txt'), '1\n')
    const { status } = run('4.3.0')
    expect(status).toBe(0)
    expect(pointer()).toBe('2\n')
    expect(readIndex().supportedVersions).toContain('4.3.0')
  })

  itPosix('builds on the signed list, not on versions.json', () => {
    run('--initialize')
    writeFileSync(
      stored('versions.json'),
      JSON.stringify({ blockedVersions: [], supportedVersions: ['9.9.9'] }),
    )
    run('4.3.0')
    expect(readIndex().supportedVersions).toEqual(['4.1.0', '4.2.0', '4.3.0'])
  })

  itPosix('refuses to build on a list changed after it was signed', () => {
    run('--initialize')
    writeFileSync(
      stored('versions-1.json'),
      JSON.stringify({
        sequence: 1,
        supportedVersions: ['6.6.6'],
        blockedVersions: [],
      }),
    )
    const { status, stderr } = run('4.3.0')
    expect(status).not.toBe(0)
    expect(stderr).toMatch(/INDEX_SIGNATURE_INVALID: /)
    expect(pointer()).toBe('1\n')
    expect(existsSync(stored('versions-2.json'))).toBe(false)
  })

  itPosix('refuses a pointer that names a list with another sequence', () => {
    run('--initialize')
    run('4.3.0')
    // List 2 published again as versions-5.json, with a valid checksum and
    // signature for that name: only the sequence inside (2) is wrong.
    const body = readFileSync(stored('versions-2.json'))
    const checksum = Buffer.from(
      `${crypto.createHash('sha256').update(body).digest('hex')}  versions-5.json\n`,
    )
    writeFileSync(stored('versions-5.json'), body)
    writeFileSync(stored('versions-5.json.sha256'), checksum)
    writeFileSync(
      stored(`versions-5.json.sha256.${keyId('main')}.sig`),
      crypto
        .sign('sha256', checksum, readFileSync(path.join(dir, 'main.pem')))
        .toString('base64'),
    )
    writeFileSync(stored('versions-latest.txt'), '5\n')
    const { status, stderr } = run('4.4.0')
    expect(status).not.toBe(0)
    expect(stderr).toMatch(/INDEX_SIGNATURE_INVALID: /)
    expect(existsSync(stored('versions-6.json'))).toBe(false)
  })

  // A run that wrote the next list and stopped before the pointer blocks
  // every other release until it is finished; the message names its list.
  itPosix('names the list an unfinished run left behind', () => {
    run('--initialize')
    writeFileSync(
      stored('versions-2.json'),
      JSON.stringify({
        sequence: 2,
        supportedVersions: ['4.1.0', '4.2.0', '4.5.0'],
        blockedVersions: ['4.1.13'],
      }),
    )
    const { status, stderr } = run('4.4.0')
    expect(status).not.toBe(0)
    expect(stderr).toMatch(
      /INDEX_CHANGED_DURING_RELEASE: .*\(compared with the current list, that list has: 4\.5\.0 added\)\. Usually an earlier run wrote it/,
    )
    expect(pointer()).toBe('1\n')
  })

  itPosix('names only what an unfinished block run changed', () => {
    run('--initialize')
    writeFileSync(
      stored('versions-2.json'),
      JSON.stringify({
        sequence: 2,
        supportedVersions: ['4.1.0', '4.2.0'],
        blockedVersions: ['4.1.13', '4.1.0'],
      }),
    )
    const { status, stderr } = run(['--block', '4.2.0'])
    expect(status).not.toBe(0)
    expect(stderr).toMatch(
      /\(compared with the current list, that list has: 4\.1\.0 blocked\)\./,
    )
    expect(pointer()).toBe('1\n')
  })

  itPosix('names a version an unfinished unblock run changed', () => {
    run('--initialize')
    writeFileSync(
      stored('versions-2.json'),
      JSON.stringify({
        sequence: 2,
        supportedVersions: ['4.1.0', '4.2.0'],
        blockedVersions: [],
      }),
    )
    const { status, stderr } = run('4.4.0')
    expect(status).not.toBe(0)
    expect(stderr).toMatch(
      /\(compared with the current list, that list has: 4\.1\.13 unblocked\)\./,
    )
    expect(pointer()).toBe('1\n')
  })

  itPosix('stops when the pointer was moved back to an older list', () => {
    run('--initialize')
    run('4.3.0')
    writeFileSync(stored('versions-latest.txt'), '1\n')
    const { status, stderr } = run('4.4.0')
    expect(status).not.toBe(0)
    expect(stderr).toMatch(
      /INDEX_CHANGED_DURING_RELEASE: .*moved back to an older list/,
    )
    expect(readIndex().supportedVersions).toEqual(['4.1.0', '4.2.0'])
  })

  itPosix('accepts a list signed with the standby key', () => {
    run('--initialize', { signWith: 'standby' })
    expect(run('4.3.0').status).toBe(0)
    expect(readIndex()).toMatchObject({ sequence: 2 })
  })

  itPosix('refuses a list signed with a key that is not trusted', () => {
    run('--initialize')
    const checksum = readFileSync(stored('versions-1.json.sha256'))
    rmSync(stored(`versions-1.json.sha256.${keyId('main')}.sig`))
    writeFileSync(
      stored(`versions-1.json.sha256.${keyId('other')}.sig`),
      crypto
        .sign('sha256', checksum, readFileSync(path.join(dir, 'other.pem')))
        .toString('base64'),
    )
    const { status, stderr } = run('4.3.0')
    expect(status).not.toBe(0)
    expect(stderr).toMatch(/INDEX_SIGNATURE_INVALID: /)
  })

  itPosix('signs only with a key launchers trust', () => {
    const { status, stderr } = run('--initialize', { signWith: 'other' })
    expect(status).not.toBe(0)
    expect(stderr).toMatch(
      /SIGNING_KEY_MISMATCH: .*not one of the trusted keys/,
    )
    expect(existsSync(stored('versions-1.json'))).toBe(false)
  })

  itPosix('needs --initialize for the first index, and only then', () => {
    expect(run('4.3.0').stderr).toMatch(/INDEX_MISSING: /)
    run('--initialize')
    expect(run('--initialize').stderr).toMatch(/INDEX_EXISTS: /)
  })

  itPosix('stops when the pointer changes while the job runs', () => {
    run('--initialize')
    const { status, stderr } = run('4.3.0', { changePointer: true })
    expect(status).not.toBe(0)
    expect(stderr).toMatch(/INDEX_CHANGED_DURING_RELEASE: /)
  })

  itPosix('never prints the KMS key name', () => {
    const { stdout, stderr } = run('--initialize')
    expect(stdout + stderr).not.toMatch(/alias\/release/)
  })
})
