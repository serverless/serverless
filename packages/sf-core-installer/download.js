const { isIP } = require('net')
const { Agent, Pool, ProxyAgent, fetch } = require('undici')

// Downloads a URL into memory, optionally through an HTTP(S) proxy.
//
// fetch() comes from the same undici package as ProxyAgent on purpose. The
// global fetch() runs on the undici that Node.js bundles, and a ProxyAgent
// from a different undici major is not compatible with it: Node.js 26
// (bundled undici 8) rejects a ProxyAgent from undici 6.
//
// undici stays on 6.x because it is the last line that supports Node.js 18
// (7.x needs Node.js 20.18.1, 8.x needs 22.19). 6.x reaches its end of life
// on 2027-04-30.
//
// `timeouts` ({ connect, idle } in ms) is for tests only; without it undici's
// defaults apply (10 s to connect, 300 s for headers and body).
// `maxBytes`, when set, stops reading a body past that many bytes and rejects
// with code ERR_TOO_LARGE, so a runaway response never fills memory.
const download = async (url, proxyUrl, timeouts, maxBytes) => {
  const limits = timeouts
    ? {
        connect: { timeout: timeouts.connect },
        headersTimeout: timeouts.idle,
        bodyTimeout: timeouts.idle,
      }
    : {}
  let dispatcher
  if (proxyUrl) {
    dispatcher = new ProxyAgent({
      ...limits,
      uri: proxyUrl,
      // The CONNECT request to the proxy is sent by a separate client, so the
      // limits above (for requests through the tunnel) are repeated here.
      // undici names the proxy's host as the TLS server name even when it is
      // an IP address (an IPv6 one in brackets), which Node.js 26 rejects;
      // without a server name the proxy's certificate is still checked
      // against its address.
      clientFactory: (origin, options) =>
        new Pool(origin, {
          ...options,
          ...limits,
          connect: (opts, callback) =>
            options.connect(
              isIP((opts.servername || '').replace(/^\[(.*)\]$/, '$1'))
                ? { ...opts, servername: undefined }
                : opts,
              callback,
            ),
        }),
    })
  } else if (timeouts) {
    dispatcher = new Agent(limits)
  }

  const res = await fetch(url, dispatcher ? { dispatcher } : {})
  if (!res.ok) {
    // An unread body keeps the connection, and with it the process, alive.
    await res.body?.cancel()
    return { ok: false, status: res.status, statusText: res.statusText }
  }
  return {
    ok: true,
    status: res.status,
    statusText: res.statusText,
    body: maxBytes
      ? await readLimited(res, url, maxBytes)
      : Buffer.from(await res.arrayBuffer()),
  }
}

const tooLarge = (url, maxBytes) =>
  Object.assign(new Error(`${url} is larger than ${maxBytes} bytes`), {
    code: 'ERR_TOO_LARGE',
  })

const readLimited = async (res, url, maxBytes) => {
  if (Number(res.headers.get('content-length')) > maxBytes) {
    await res.body?.cancel()
    throw tooLarge(url, maxBytes)
  }
  // A 204 or 205 response has no body at all.
  if (!res.body) return Buffer.alloc(0)
  const chunks = []
  let size = 0
  for await (const chunk of res.body) {
    size += chunk.length
    if (size > maxBytes) {
      throw tooLarge(url, maxBytes)
    }
    chunks.push(Buffer.from(chunk))
  }
  return Buffer.concat(chunks)
}

module.exports = { download }
