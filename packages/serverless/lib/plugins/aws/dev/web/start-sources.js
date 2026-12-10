/**
 * How a web app's server starts on this machine: the first of START_SOURCES that applies.
 *  - `config`: `webApps.<name>.dev.command`, run in the user's shell like an npm script.
 *  - `python-entry`: a Python web app's `entry` (`<path>.py:<callable>`), when its file is in the
 *    code root (the `module` directory, else the service directory), run from source with the
 *    developer's Python from that directory (python-entry.js).
 *  - `entry`: a Node.js web app's `entry`, when it is a source file in the service directory (also
 *    for a `package.artifact` zip whose entry path exists there), run with Node.js from source.
 * None applies to a Node.js entry that is a build output (under BUILD_OUTPUT_DIRECTORIES, without
 * case on macOS and Windows), to a web app with `build: false`, or to an entry whose file is not
 * here: its row then says `build_output_entry`. A Python entry is never a build output: the file it
 * names is the source Lambda runs, whatever its directory is called.
 * Another way to start a server later (a CLI flag, framework detection) is one more entry in
 * START_SOURCES.
 */
import fs from 'fs'
import path from 'path'
import { getWebAppLanguage } from '../../web-apps/runtime.js'
import {
  normalizeModulePath,
  parsePythonEntry,
} from '../../web-apps/packaging/bootstrap.js'

/** Directories whose files are a build's output, never a server's source. */
export const BUILD_OUTPUT_DIRECTORIES = Object.freeze([
  '.next',
  '.output',
  'dist',
  'build',
  '.serverless',
])

const isFile = (file, stat) => {
  try {
    return stat(file).isFile()
  } catch {
    return false
  }
}

const fromConfig = ({ webApp, serviceDir }) => {
  const command = webApp?.dev?.command
  if (typeof command !== 'string' || command.trim() === '') return null
  return { source: 'config', command, cwd: serviceDir }
}

/** Whether `file` is `dir` or inside it. */
const within = (dir, file) => {
  const relative = path.relative(dir, file)
  return (
    relative === '' ||
    (relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  )
}

/**
 * Where a Python web app's code runs from: its `module` directory, else the service directory;
 * null for a module outside the service directory.
 */
export const pythonCodeRoot = ({ webApp, serviceDir }) => {
  const module = normalizeModulePath(webApp?.module)
  if (!module) return serviceDir
  const codeRoot = path.resolve(serviceDir, ...module.split('/'))
  return within(serviceDir, codeRoot) ? codeRoot : null
}

const fromPythonEntry = ({ webApp, serviceDir, stat = fs.statSync }) => {
  if (getWebAppLanguage(webApp) !== 'python' || webApp.build === false) {
    return null
  }
  const parsed = parsePythonEntry(webApp.entry)
  const codeRoot = pythonCodeRoot({ webApp, serviceDir })
  if (!parsed || !codeRoot) return null
  const entryFile = path.resolve(codeRoot, ...parsed.file.split('/'))
  if (!within(codeRoot, entryFile) || !isFile(entryFile, stat)) return null
  return {
    source: 'python-entry',
    entryFile,
    cwd: codeRoot,
    // What Lambda imports: AWS_LAMBDA_PYTHON_ENTRYPOINT.
    app: `${parsed.module}:${parsed.callable}`,
  }
}

// File systems that compare names without case by default.
const CASELESS = new Set(['darwin', 'win32'])

const fromEntry = ({
  webApp,
  serviceDir,
  stat = fs.statSync,
  platform = process.platform,
}) => {
  const entry = webApp?.entry
  if (
    typeof entry !== 'string' ||
    !entry ||
    webApp.build === false ||
    getWebAppLanguage(webApp) === 'python'
  ) {
    return null
  }
  const entryFile = path.resolve(serviceDir, entry)
  const relative = path.relative(serviceDir, entryFile)
  if (
    !relative ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    return null
  }
  if (
    relative
      .split(/[\\/]/)
      .slice(0, -1)
      .some((part) =>
        BUILD_OUTPUT_DIRECTORIES.includes(
          CASELESS.has(platform) ? part.toLowerCase() : part,
        ),
      )
  ) {
    return null
  }
  if (!isFile(entryFile, stat)) return null
  return { source: 'entry', entryFile, cwd: serviceDir }
}

export const START_SOURCES = Object.freeze([
  Object.freeze({ name: 'config', resolve: fromConfig }),
  Object.freeze({ name: 'python-entry', resolve: fromPythonEntry }),
  Object.freeze({ name: 'entry', resolve: fromEntry }),
])

/**
 * `{ source: 'config', command, cwd }`, `{ source: 'python-entry', entryFile, cwd, app }`,
 * `{ source: 'entry', entryFile, cwd }` (entryFile absolute), or null when nothing can start the
 * web app `key` on this machine.
 */
export const resolveStartSource = ({
  key,
  webApp,
  serviceDir,
  stat,
  platform,
}) => {
  for (const { resolve } of START_SOURCES) {
    const found = resolve({ key, webApp, serviceDir, stat, platform })
    if (found) return found
  }
  return null
}
