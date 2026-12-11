// The longest delay one timer takes: a longer one would fire at once.
const MAX_TIMER_MS = 2 ** 31 - 1

/**
 * Waits `ms`, or less when the reader of stdout goes away meanwhile (`logs --tail | head -n 5`):
 * the CLI then sets `stdout.closedByReader` and emits `closedByReader` on it. A tail loop checks the
 * flag again after this, before its next request. A wait longer than one timer allows is made of
 * several timers.
 */
export default (ms, stdout = process.stdout) =>
  new Promise((resolve) => {
    if (stdout.closedByReader) {
      resolve()
      return
    }
    let left = Math.max(0, Number(ms) || 0)
    let timer
    const done = () => {
      clearTimeout(timer)
      stdout.off('closedByReader', done)
      resolve()
    }
    const next = () => {
      if (left <= 0) {
        done()
        return
      }
      const step = Math.min(left, MAX_TIMER_MS)
      left -= step
      timer = setTimeout(next, step)
    }
    stdout.on('closedByReader', done)
    next()
  })
