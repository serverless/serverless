const crypto = require('node:crypto')
const http = require('node:http')

const { parseKeys } = require('../verify')

// A throwaway P-256 key and its parsed form, as the package's trusted keys.
const makeKey = () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
  })
  const pem = publicKey.export({ type: 'spki', format: 'pem' })
  return { privateKey, pem, key: parseKeys([pem])[0] }
}

// The files a launcher release publishes for one build, signed by signer:
// latest.txt, the build, its .sha256 and its key-named .sig.
const signedFiles = ({ version, platform, body, signer }) => {
  const name = `serverless-${version}-${platform}`
  const sum = crypto.createHash('sha256').update(body).digest('hex')
  const checksum = Buffer.from(`${sum}  ${name}\n`)
  const signature = Buffer.from(
    crypto.sign('sha256', checksum, signer.privateKey).toString('base64'),
  )
  return {
    '/latest.txt': Buffer.from(`${version}\n`),
    [`/${name}`]: body,
    [`/${name}.sha256`]: checksum,
    [`/${name}.sha256.${signer.key.id}.sig`]: signature,
  }
}

// Serves files (path → Buffer) under /installer-builds; 404 otherwise. A
// number in place of a Buffer is answered with that status and no body.
const startHost = async (files) => {
  const host = { files, requests: [] }
  host.server = http.createServer((req, res) => {
    host.requests.push(req.url)
    const body = host.files[req.url.replace(/^\/installer-builds/, '')]
    if (body === undefined || typeof body === 'number') {
      res.writeHead(body ?? 404)
      return res.end()
    }
    return res.end(body)
  })
  await new Promise((resolve) => host.server.listen(0, '127.0.0.1', resolve))
  host.baseUrl = `http://127.0.0.1:${host.server.address().port}/installer-builds`
  host.close = () => new Promise((resolve) => host.server.close(resolve))
  return host
}

module.exports = { makeKey, signedFiles, startHost }
