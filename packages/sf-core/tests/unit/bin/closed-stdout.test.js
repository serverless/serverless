import { spawn } from 'child_process'
import path from 'path'
import { fileURLToPath, pathToFileURL } from 'url'

const helper = pathToFileURL(
  path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    '../../../bin/closedStdout.js',
  ),
).href

// A child that writes far more than a pipe holds, then, after a pause like a tail loop's, says on
// stderr that it finished and exits with code 3.
const child = (withHandler) => `
  ${withHandler ? `const { endQuietlyOnClosedStdout } = await import(${JSON.stringify(helper)}); endQuietlyOnClosedStdout()` : ''}
  process.on("uncaughtException", (e) => { process.stderr.write("ERR " + e.code + "\\n"); process.exit(1) })
  const write = (i) => {
    if (i < 200000) return process.stdout.write("line " + i + "\\n", () => write(i + 1))
    setTimeout(() => {
      process.stderr.write("finished " + process.stdout.closedByReader + "\\n")
      process.exitCode = 3
    }, 50)
  }
  write(0)
`

// Read the child's first line, then close the pipe, as `head -n 1` does
const run = (withHandler) =>
  new Promise((resolve) => {
    const proc = spawn(
      process.execPath,
      ['--input-type=module', '-e', child(withHandler)],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    )
    let stdout = ''
    let stderr = ''
    proc.stdout.on('data', (chunk) => {
      stdout += chunk
      if (stdout.includes('\n')) proc.stdout.destroy()
    })
    proc.stderr.on('data', (chunk) => (stderr += chunk))
    proc.on('close', (code) =>
      resolve({ firstLine: stdout.split('\n')[0], stderr, code }),
    )
  })

test('after a reader closes stdout, the command runs to its end with its own exit code', async () => {
  const result = await run(true)
  expect(result.firstLine).toBe('line 0')
  expect(result.stderr).toBe('finished true\n')
  expect(result.code).toBe(3)
})

test('without the handler the closed pipe is reported as an error', async () => {
  const result = await run(false)
  expect(result.stderr).toMatch(/ERR EPIPE/)
  expect(result.code).toBe(1)
})
