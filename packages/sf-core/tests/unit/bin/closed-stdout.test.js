import { spawnSync } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { fileURLToPath, pathToFileURL } from 'url'

const helper = pathToFileURL(
  path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    '../../../bin/closedStdout.js',
  ),
).href

// A child that writes far more than a pipe holds, read by `head -n 1`, then says it finished on
// stderr and exits with code 3. `sh` reports the child's exit code through a file.
const run = (withHandler, dir) =>
  spawnSync(
    'sh',
    [
      '-c',
      `{ "${process.execPath}" --input-type=module -e '
        ${withHandler ? `const { endQuietlyOnClosedStdout } = await import("${helper}"); endQuietlyOnClosedStdout()` : ''}
        process.on("uncaughtException", (e) => { process.stderr.write("ERR " + e.code + "\\n"); process.exit(1) })
        const write = (i) => {
          if (i < 200000) return process.stdout.write("line " + i + "\\n", () => write(i + 1))
          // Like a tail loop, look again after a pause
          setTimeout(() => {
            process.stderr.write("finished " + process.stdout.closedByReader + "\\n")
            process.exitCode = 3
          }, 50)
        }
        write(0)
      '; echo $? > "${dir}/code"; } | head -n 1`,
    ],
    { encoding: 'utf8' },
  )

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'closed-stdout-'))
const codeIn = (dir) => fs.readFileSync(path.join(dir, 'code'), 'utf8').trim()

test('after a reader closes stdout, the command runs to its end with its own exit code', () => {
  const dir = tempDir()
  const result = run(true, dir)
  expect(result.stdout).toBe('line 0\n')
  expect(result.stderr).toBe('finished true\n')
  expect(codeIn(dir)).toBe('3')
})

test('without the handler the closed pipe is reported as an error', () => {
  const dir = tempDir()
  const result = run(false, dir)
  expect(result.stderr).toMatch(/ERR EPIPE/)
  expect(codeIn(dir)).toBe('1')
})
