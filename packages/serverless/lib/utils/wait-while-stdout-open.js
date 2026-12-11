/**
 * Waits `ms`, or less when the reader of stdout goes away meanwhile (`logs --tail | head -n 5`):
 * the CLI then sets `stdout.closedByReader` and emits `closedByReader` on it. A tail loop checks the
 * flag again after this, before its next request.
 */
export default (ms, stdout = process.stdout) =>
  new Promise((resolve) => {
    if (stdout.closedByReader) {
      resolve()
      return
    }
    const done = () => {
      clearTimeout(timer)
      stdout.off('closedByReader', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    stdout.on('closedByReader', done)
  })
