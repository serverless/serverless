const crypto = require('crypto')

const trustedKeyPems = require('./trustedKeys')

// The launcher is installed only after its signed checksum verifies, the same
// check the launcher makes before `serverless update` replaces it:
//
//   installer-builds/latest.txt                       the current version
//   installer-builds/serverless-<v>-<os>-<arch>        the build, written once
//   ...<build>.sha256                                 "<sha256>  <file name>"
//   ...<build>.sha256.<key id>.sig                    base64 ECDSA P-256 over
//                                                     the .sha256 file
//
// The key id is the first 8 hex digits of the SHA-256 of the key's DER
// (SubjectPublicKeyInfo) encoding. latest.txt is not signed: it can only name
// a version, and a version older than MIN_LAUNCHER_VERSION is refused, so an
// old copy served again cannot bring back a launcher without these checks.

// INVALID when a file was served but does not verify; UNAVAILABLE when
// latest.txt, the checksum, every trusted signature or the build was not
// served.
const CODE = 'LAUNCHER_SIGNATURE_INVALID'
const UNAVAILABLE_CODE = 'LAUNCHER_SIGNATURE_UNAVAILABLE'
const DOCS_URL =
  'https://www.serverless.com/framework/docs/guides/verifying-downloads'

// The first launcher version that verifies what it downloads.
const MIN_LAUNCHER_VERSION = '1.0.0'

const MAX_LAUNCHER_BYTES = 128 * 1024 * 1024
const MAX_SMALL_FILE_BYTES = 4096

class VerificationError extends Error {
  constructor(detail, code = CODE) {
    const anchor = code.toLowerCase().replaceAll('_', '-')
    super(
      `Serverless Framework was not installed: ${detail}. Nothing was installed (${code}). See ${DOCS_URL}#${anchor}`,
    )
    this.name = 'VerificationError'
    this.code = code
  }
}

const isVerificationError = (e) => e instanceof VerificationError

const parseKeys = (pems) =>
  pems.map((pem) => {
    const publicKey = crypto.createPublicKey(pem)
    if (
      publicKey.asymmetricKeyType !== 'ec' ||
      publicKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1'
    ) {
      throw new Error('a trusted key is not an ECDSA P-256 public key')
    }
    const der = publicKey.export({ type: 'spki', format: 'der' })
    const id = crypto.createHash('sha256').update(der).digest('hex').slice(0, 8)
    return { id, publicKey }
  })

const VERSION_FORMAT = /^\d+\.\d+\.\d+$/

const compareVersions = (a, b) => {
  const [x, y] = [a, b].map((v) => v.split('.').map(Number))
  for (let i = 0; i < 3; i++) {
    if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1
  }
  return 0
}

const CHECKSUM_LINE = /^([0-9a-f]{64}) {2}(\S+)\n?$/
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/

// Returns the SHA-256 the checksum file states for fileName, once the
// signature by key verifies over the file's exact bytes.
const verifyChecksumFile = (checksum, signature, key, fileName) => {
  const encoded = signature.toString('utf8').trim()
  if (!BASE64.test(encoded)) {
    throw new VerificationError(
      `the signature by key ${key.id} for ${fileName} is not valid base64`,
    )
  }
  const valid = crypto.verify(
    'sha256',
    checksum,
    key.publicKey,
    Buffer.from(encoded, 'base64'),
  )
  if (!valid) {
    throw new VerificationError(
      `the checksum file for ${fileName} does not verify with key ${key.id}`,
    )
  }
  const match = CHECKSUM_LINE.exec(checksum.toString('utf8'))
  if (!match) {
    throw new VerificationError(
      `the signed checksum file for ${fileName} is not a single sha256sum line`,
    )
  }
  if (match[2] !== fileName) {
    throw new VerificationError(
      `the signed checksum names ${match[2]}, not ${fileName}`,
    )
  }
  return match[1]
}

// Downloads the latest launcher build for platform ("<os>-<arch>") from
// baseUrl (the installer-builds directory) with fetchFile(url, maxBytes), which
// resolves to { ok, status, body } and rejects on network failures, or with
// code ERR_TOO_LARGE past maxBytes. Resolves to
// { version, body } once the build verifies with one of keys.
const fetchVerifiedLauncher = async ({
  baseUrl,
  platform,
  fetchFile,
  keys = parseKeys(trustedKeyPems),
  onDownload = () => {},
}) => {
  // fetchFile(url, maxBytes) rejects with code ERR_TOO_LARGE past maxBytes:
  // a response that is not the file, such as a proxy's block page.
  const fetchLimited = async (url, maxBytes) => {
    try {
      return await fetchFile(url, maxBytes)
    } catch (e) {
      if (e.code === 'ERR_TOO_LARGE') {
        throw new VerificationError(`${url} is larger than ${maxBytes} bytes`)
      }
      throw e
    }
  }
  const fetchSmall = (url) => fetchLimited(url, MAX_SMALL_FILE_BYTES)

  const pointerUrl = `${baseUrl}/latest.txt`
  const pointer = await fetchSmall(pointerUrl)
  if (!pointer.ok) {
    throw new VerificationError(
      `${pointerUrl} returned HTTP ${pointer.status}`,
      UNAVAILABLE_CODE,
    )
  }
  const version = pointer.body.toString('utf8').trim()
  if (!VERSION_FORMAT.test(version)) {
    throw new VerificationError(`${pointerUrl} did not name a launcher version`)
  }
  if (compareVersions(version, MIN_LAUNCHER_VERSION) < 0) {
    throw new VerificationError(
      `${pointerUrl} names version ${version}, older than ${MIN_LAUNCHER_VERSION}, the oldest launcher this package installs`,
    )
  }

  const name = `serverless-${version}-${platform}`
  const buildUrl = `${baseUrl}/${name}`
  const checksum = await fetchSmall(`${buildUrl}.sha256`)
  if (!checksum.ok) {
    throw new VerificationError(
      `${buildUrl}.sha256 returned HTTP ${checksum.status}`,
      UNAVAILABLE_CODE,
    )
  }

  // Checked here, not first, so a network failure is reported as one.
  if (keys.length === 0) {
    throw new VerificationError('this package has no trusted keys')
  }
  let want
  let lastError
  for (const key of keys) {
    try {
      const signature = await fetchSmall(`${buildUrl}.sha256.${key.id}.sig`)
      if (!signature.ok) continue // not signed by this key; try the next one
      want = verifyChecksumFile(checksum.body, signature.body, key, name)
      break
    } catch (e) {
      // A signature that does not verify, or is not a signature at all,
      // leaves the next trusted key to try; a network failure stops here.
      if (!isVerificationError(e)) throw e
      lastError = e
    }
  }
  if (want === undefined) {
    throw (
      lastError ||
      new VerificationError(
        `no signature by a trusted key was found for ${buildUrl}`,
        UNAVAILABLE_CODE,
      )
    )
  }

  // The build is downloaded only once its checksum and signature verify.
  onDownload(buildUrl, version)
  const build = await fetchLimited(buildUrl, MAX_LAUNCHER_BYTES)
  if (!build.ok) {
    throw new VerificationError(
      `${buildUrl} returned HTTP ${build.status}`,
      UNAVAILABLE_CODE,
    )
  }
  const got = crypto.createHash('sha256').update(build.body).digest('hex')
  if (got !== want) {
    throw new VerificationError(
      `${name} (${build.body.length} bytes) has sha256 ${got}; its signed checksum is ${want}`,
    )
  }
  return { version, body: build.body }
}

module.exports = {
  CODE,
  UNAVAILABLE_CODE,
  MIN_LAUNCHER_VERSION,
  VerificationError,
  compareVersions,
  isVerificationError,
  fetchVerifiedLauncher,
  parseKeys,
  verifyChecksumFile,
}
