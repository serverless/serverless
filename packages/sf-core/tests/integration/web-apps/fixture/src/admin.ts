// A TypeScript entry in a "type": "module" service: the Framework bundles it
// with esbuild as an ES module, Express, the AWS SDK client and their CommonJS
// dependencies inside. Express's `debug` loads `tty` and the SDK loads
// `node:https` at runtime, which needs a `require` in the bundle. Lambda Web
// Functions ship no AWS SDK, so the client has to be in the bundle.
import express from 'express'
import { STSClient, GetCallerIdentityCommand } from '@aws-sdk/client-sts'

const app = express()
const sts = new STSClient({})

app.get('/sts', async (req, res) => {
  const identity = await sts.send(new GetCallerIdentityCommand({}))
  res.json({ app: 'admin', sts: typeof identity.Arn === 'string' })
})

app.get('/{*path}', (req, res) => {
  res.json({ app: 'admin', path: req.path })
})

const port: number = Number(process.env.PORT ?? 3000)
app.listen(port)
