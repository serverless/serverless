/**
 * A reader that stops early, such as `serverless logs | head -n 5`, closes stdout. The next
 * write then fails with EPIPE. Instead of reporting that as an error, drop what is still written
 * to stdout and let the command run to its end with its own exit code: a Compose deploy keeps
 * deploying its services, and a failure still exits non-zero. `stdout.closedByReader` tells
 * commands that would otherwise run forever (`logs --tail`) to stop, and the `closedByReader` event
 * ends a wait they are in.
 */
export const endQuietlyOnClosedStdout = (stdout = process.stdout) => {
  stdout.on('error', (error) => {
    if (error?.code !== 'EPIPE') throw error
    stdout.closedByReader = true
    stdout.write = (chunk, encoding, callback) => {
      const done = typeof encoding === 'function' ? encoding : callback
      if (typeof done === 'function') process.nextTick(done)
      return true
    }
    stdout.emit('closedByReader')
  })
}
