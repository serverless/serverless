import http from 'node:http'

http
  .createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({ app: 'site', runtime: 'node', node: process.version }),
    )
  })
  .listen(process.env.PORT ?? 3000)
