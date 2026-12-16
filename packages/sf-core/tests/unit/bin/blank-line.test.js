import { spawnSync } from 'child_process'
import path from 'path'
import { fileURLToPath } from 'url'
import { startsWithBlankLine } from '../../../bin/blankLine.js'

const blankLine = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../bin/blankLine.js',
)
const outputOf = (args) => {
  const result = spawnSync(process.execPath, [blankLine, ...args], {
    encoding: 'utf8',
  })
  return { stdout: result.stdout, stderr: result.stderr }
}

test('every command starts with a blank line, except one run with --json', () => {
  expect(startsWithBlankLine(['node', 'sf-core.js', 'deploy'])).toBe(true)
  expect(startsWithBlankLine(['node', 'sf-core.js', 'dev', '--json'])).toBe(
    false,
  )
  expect(
    startsWithBlankLine(['node', 'sf-core.js', 'dev', 'status', '--json=true']),
  ).toBe(false)
  expect(
    startsWithBlankLine(['node', 'sf-core.js', 'dev', '--json=false']),
  ).toBe(true)
  // The node binary and the script path are not the command's arguments.
  expect(startsWithBlankLine(['--json', '--json'])).toBe(true)
})

test('the blank line follows the rule that turns JSON on in the parsed options', () => {
  const blank = (...args) =>
    startsWithBlankLine(['node', 'sf-core.js', ...args])
  expect(blank('dev', '--detach', '--json=1')).toBe(false)
  expect(blank('dev', '--detach', '--json', 'true')).toBe(false)
  expect(blank('dev', '--detach', '--json', '--stage', 'dev')).toBe(false)
  expect(blank('dev', '--detach', '--json=0')).toBe(true)
  expect(blank('dev', '--detach', '--json', 'false')).toBe(true)
  expect(blank('dev', '--detach', '--json', '--no-json')).toBe(true)
  expect(blank('dev', '--detach', '--no-json', '--json')).toBe(false)
  // Arguments after `--` are not options.
  expect(blank('dev', 'status', '--json', '--', '--json=false')).toBe(false)
  expect(blank('dev', 'status', '--', '--json')).toBe(true)
})

test('the blank line goes to stderr only without --json, and never to stdout', () => {
  expect(outputOf(['dev', 'status'])).toEqual({ stdout: '', stderr: '\n' })
  expect(outputOf(['dev', 'status', '--json'])).toEqual({
    stdout: '',
    stderr: '',
  })
  expect(outputOf(['dev', 'status', '--json=true', '--stage', 'dev'])).toEqual({
    stdout: '',
    stderr: '',
  })
  expect(outputOf(['dev', 'status', '--json=1'])).toEqual({
    stdout: '',
    stderr: '',
  })
  expect(outputOf(['dev', 'status', '--json=false'])).toEqual({
    stdout: '',
    stderr: '\n',
  })
})
