import fse from 'fs-extra'
import path from 'path'
import spawn from 'child-process-ext/spawn.js'
import semver from 'semver'
import { ServerlessError } from '@serverless/util'

/**
 * Where a Pipfile or uv.lock export is written: `.serverless/requirements.txt`
 * for the service directory (functions, agents), or
 * `.serverless/<module>/requirements.txt` for a web app's module directory.
 * @param {string} servicePath
 * @param {string} [modulePath] - set only for a web app
 * @return {string}
 */
function generatedRequirementsPath(servicePath, modulePath) {
  return path.join(
    servicePath,
    '.serverless',
    modulePath || '.',
    'requirements.txt',
  )
}

async function getUvVersion(pluginInstance) {
  try {
    const res = await spawn('uv', ['--version'], {
      cwd: pluginInstance.servicePath,
    })
    const stdoutBuffer =
      (res.stdoutBuffer && res.stdoutBuffer.toString().trim()) || ''
    const version = stdoutBuffer.split(' ')[1]
    if (semver.valid(version)) return version
    throw new ServerlessError(
      `Unable to parse uv version!`,
      'PYTHON_REQUIREMENTS_UV_VERSION_ERROR',
    )
  } catch (e) {
    const stderr = (e.stderrBuffer && e.stderrBuffer.toString()) || ''
    const stdout = (e.stdoutBuffer && e.stdoutBuffer.toString()) || ''
    const code = e && e.code
    const message = (e && e.message) || ''
    // Detect missing executable (ENOENT) across platforms
    if (
      code === 'ENOENT' ||
      message.includes('ENOENT') ||
      stderr.includes('command not found') ||
      stdout.includes('command not found') ||
      // Windows-style message if a shell were involved
      stderr.includes('is not recognized as an internal or external command') ||
      stdout.includes('is not recognized as an internal or external command')
    ) {
      throw new ServerlessError(
        `uv not found! Install it according to the uv docs.`,
        'PYTHON_REQUIREMENTS_UV_NOT_FOUND',
        { stack: false },
      )
    }
    throw e
  }
}

/**
 * Export uv.lock as a requirements.txt for the install: from the service
 * directory to `.serverless/requirements.txt`, or, for a web app (`modulePath`
 * given), from its module directory to `.serverless/<module>/requirements.txt`.
 * @param {Object} pluginInstance
 * @param {Object} [opts]
 * @param {string} [opts.modulePath] - a web app's module directory, relative
 *   to the service ('.' for the service directory)
 */
async function uvToRequirements(pluginInstance, { modulePath } = {}) {
  const { servicePath, options, serverless, log, progress } = pluginInstance

  if (!options.useUv) return

  const moduleProjectPath = path.join(servicePath, modulePath || '.')
  const uvLockPath = path.join(moduleProjectPath, 'uv.lock')
  if (!fse.existsSync(uvLockPath)) return

  let generateRequirementsProgress
  if (progress && log) {
    generateRequirementsProgress = progress.get(
      'python-generate-requirements-uv',
    )
    generateRequirementsProgress.update(
      'Generating requirements.txt from uv.lock',
    )
    log.info('Generating requirements.txt from uv.lock')
  } else {
    serverless.cli.log('Generating requirements.txt from uv.lock...')
  }

  try {
    await getUvVersion(pluginInstance)
    const outPath = generatedRequirementsPath(servicePath, modulePath)
    fse.ensureDirSync(path.dirname(outPath))
    const args = [
      'export',
      '--no-dev',
      '--frozen',
      '--no-hashes',
      '--no-emit-project',
      '-o',
      outPath,
      ...(options.uvOptionalDependencies.length
        ? options.uvOptionalDependencies.flatMap((group) => ['--extra', group])
        : []),
      ...(options.uvWithGroups.length
        ? options.uvWithGroups.flatMap((group) => ['--group', group])
        : []),
      ...(options.uvWithoutGroups.length
        ? options.uvWithoutGroups.flatMap((group) => ['--no-group', group])
        : []),
      ...(options.uvOnlyGroups.length
        ? options.uvOnlyGroups.flatMap((group) => ['--only-group', group])
        : []),
    ]

    await spawn('uv', args, { cwd: moduleProjectPath })
  } finally {
    generateRequirementsProgress && generateRequirementsProgress.remove()
  }
}

export { uvToRequirements, getUvVersion, generatedRequirementsPath }
