#!/usr/bin/env node
import fs from 'fs'
import gracefulFs from 'graceful-fs'
import { startsWithBlankLine } from './blankLine.js'
import { endQuietlyOnClosedStdout } from './closedStdout.js'
import { hideBin } from 'yargs/helpers'
import {
  noteStartupBlankLine,
  progress,
  ServerlessError,
} from '@serverless/util'
import ServerlessCore from '../src/index.js'
import { printError } from './print-error.js'

import {
  extractCommandsAndOptions,
  parseCommandLine,
} from '../src/utils/cli/cli.js'
import { failOnStall } from '../src/utils/cli/fail-on-stall.js'

gracefulFs.gracefulify(fs)

// The blank line the CLI starts with is on stderr, right above its first line.
noteStartupBlankLine(startsWithBlankLine(process.argv))

endQuietlyOnClosedStdout()

/**
 * CLI Entry Point
 */
const run = async () => {
  // Parse the command line arguments
  const argv = parseCommandLine(hideBin(process.argv))
  // Sanitize the command line arguments
  const { command, options } = extractCommandsAndOptions(argv)
  await ServerlessCore.run({
    command,
    options,
    debug: options.debug,
    verbose: options.verbose,
  })
}

export const errorHandler = (error) => {
  printError(error)
  process.exit(1)
}
const command = run()

failOnStall(command, () =>
  errorHandler(
    new ServerlessError(
      'The command stopped before it finished: an operation it was waiting for never completed. Run the command again with "--debug" to see the last operation it started.',
      'COMMAND_STALLED',
      { stack: false },
    ),
  ),
)

command.catch(errorHandler).finally(() => {
  // Remove all Progress renderers
  progress.cleanup()
})

process.once('uncaughtException', errorHandler)
process.once('unhandledRejection', errorHandler)
