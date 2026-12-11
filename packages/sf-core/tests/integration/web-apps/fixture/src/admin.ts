// A TypeScript entry in a "type": "module" service: the Framework bundles it
// with esbuild as an ES module, Express and its CommonJS dependencies inside.
// Express's `debug` loads `tty` at runtime, which needs a `require` in the bundle.
import express from 'express'

const app = express()

app.get('/{*path}', (req, res) => {
  res.json({ app: 'admin', path: req.path })
})

const port: number = Number(process.env.PORT ?? 3000)
app.listen(port)
