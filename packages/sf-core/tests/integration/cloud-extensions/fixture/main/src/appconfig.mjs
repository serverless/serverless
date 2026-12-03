// Reads the configuration through the AppConfig extension with a signed
// request, as the docs show.
import { SignatureV4 } from '@smithy/signature-v4'
import { Sha256 } from '@aws-crypto/sha256-js'

const ENDPOINT = 'http://localhost:5333/appconfig/'

// Signs with the function's own credentials, which Lambda sets in the environment
const signer = new SignatureV4({
  service: 'appconfig',
  region: process.env.AWS_REGION,
  credentials: {
    accessKeyId: process.env.AWS_ACCESS_KEY_ID,
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
    sessionToken: process.env.AWS_SESSION_TOKEN,
  },
  sha256: Sha256,
})

const getConfiguration = async (params) => {
  const body = JSON.stringify(params)
  const { headers } = await signer.sign({
    method: 'POST',
    protocol: 'http:',
    hostname: 'localhost',
    port: 5333,
    path: '/appconfig/',
    headers: {
      host: 'localhost:5333',
      'content-type': 'application/x-amz-json-1.1',
      'x-amz-target': 'AppConfig.GetConfiguration',
    },
    body,
  })
  const response = await fetch(ENDPOINT, { method: 'POST', headers, body })
  const result = await response.json()
  if (!response.ok) throw new Error(`${result.__type}: ${result.message}`)
  return JSON.parse(Buffer.from(result.content, 'base64').toString())
}

export const handler = async () => {
  const settings = await getConfiguration({
    application: process.env.APPCONFIG_APPLICATION,
    environment: 'test',
    configuration: 'settings',
  })
  return { greeting: settings.greeting }
}
