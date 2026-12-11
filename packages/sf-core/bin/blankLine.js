import { jsonInArgs } from '@serverless/util/src/cli/json-flag.js'

// Always start with a blank line, for readability, on stderr: stdout carries only a command's
// result, so it can be piped or captured. A command run with --json prints one JSON result and
// nothing else for people to read, so it starts without one.
export const startsWithBlankLine = (argv) => !jsonInArgs(argv.slice(2))

if (startsWithBlankLine(process.argv)) process.stderr.write('\n')
