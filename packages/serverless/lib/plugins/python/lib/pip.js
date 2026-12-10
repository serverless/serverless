import fse from 'fs-extra'
import path from 'path'
import spawn from 'child-process-ext/spawn.js'
import shellQuote from 'shell-quote'
import os from 'os'
import { ServerlessError } from '@serverless/util'
import {
  buildImage,
  dockerImageForTarget,
  dockerPlatformForTarget,
  getBindPath,
  getDockerUid,
  isPlatformMismatch,
} from './docker.js'
import { deleteFiles, getStripCommand, getStripMode } from './slim.js'
import { isPoetryProject, pyprojectTomlToRequirements } from './poetry.js'
import {
  generatedRequirementsPath,
  getUvVersion,
  uvToRequirements,
} from './uv.js'
import { pipfileToRequirements } from './pipenv.js'
import tomlParse from '@iarna/toml/parse-string.js'
import {
  checkForAndDeleteMaxCacheVersions,
  explicitPythonBin,
  getRequirementsWorkingPath,
  getSourceDateEpoch,
  getUserCachePath,
  resolveInstallTarget,
  sha256Path,
  targetPythonVersion,
} from './shared.js'
import { pythonCandidates } from '../../aws/dev/local/adapters/python.js'

const { quote } = shellQuote

const SAM_IMAGE_PREFIX = 'public.ecr.aws/sam/build-'

function isSamBuildImage(image) {
  if (!image) return false
  return image.startsWith(SAM_IMAGE_PREFIX)
}

function prependUvBootstrapCommands(pipCmds) {
  // Recent SAM build images ship `uv` on the PATH, so only bootstrap it when
  // it is missing. Install into /usr/local/bin (on the PATH in all image
  // generations) rather than the installer's default ~/.local/bin, which
  // requires sourcing a shell profile afterwards — a step that does not
  // survive shell-quote escaping (`~` is escaped and never expands).
  pipCmds.unshift([
    '/bin/sh',
    '-c',
    'command -v uv > /dev/null 2>&1 || curl -LsSf https://astral.sh/uv/install.sh | UV_UNMANAGED_INSTALL=/usr/local/bin sh',
  ])
}

/**
 * Omit empty commands.
 * In this context, a "command" is a list of arguments. An empty list or falsy value is ommitted.
 * @param {string[][]} many commands to merge.
 * @return {string[][]} a list of valid commands.
 */
function filterCommands(commands) {
  return commands.filter((cmd) => Boolean(cmd) && cmd.length > 0)
}

/**
 * Render zero or more commands as a single command for a Unix environment.
 * In this context, a "command" is a list of arguments. An empty list or falsy value is ommitted.
 *
 * @param {string[][]} many commands to merge.
 * @return {string[]} a single list of words.
 */
function mergeCommands(commands) {
  const cmds = filterCommands(commands)
  if (cmds.length === 0) {
    throw new Error('Expected at least one non-empty command')
  } else if (cmds.length === 1) {
    return cmds[0]
  } else {
    // Quote the arguments in each command and join them all using &&.
    const script = cmds.map(quote).join(' && ')
    return ['/bin/sh', '-c', script]
  }
}

/**
 * Where an install reads a Pipfile or uv.lock (`dir`) and where their export
 * is written (`generated`): the service directory for functions and agents,
 * as always; a web app's module directory for a web app.
 * @param {string} servicePath
 * @param {string} [webAppModule] - a web app's module path ('.' for none)
 * @return {{ dir: string, generated: string }}
 */
function lockFileLocation(servicePath, webAppModule) {
  return {
    dir: path.join(servicePath, webAppModule || '.'),
    generated: generatedRequirementsPath(servicePath, webAppModule),
  }
}

/**
 * Just generate the requirements file in the .serverless folder
 * @param {string} requirementsPath
 * @param {string} targetFile
 * @param {Object} serverless
 * @param {string} servicePath
 * @param {Object} options
 * @return {undefined}
 */
function generateRequirementsFile(
  requirementsPath,
  targetFile,
  pluginInstance,
  lockFiles = lockFileLocation(pluginInstance.servicePath),
) {
  const { serverless, options, log } = pluginInstance
  const { dir: lockDir, generated } = lockFiles
  const modulePath = path.dirname(requirementsPath)
  // A web app's requirements (its requirements.txt, or what Pipenv or uv
  // export in its module directory) name local paths relative to the module,
  // but pip resolves them from where it runs, the service directory.
  const servicePath = pluginInstance.servicePath
  const filterOptions =
    servicePath && path.resolve(lockDir) !== path.resolve(servicePath)
      ? { options, serverless, log, rebase: { from: lockDir, to: servicePath } }
      : pluginInstance
  if (options.usePoetry && isPoetryProject(modulePath)) {
    filterRequirementsFile(targetFile, targetFile, filterOptions)
    if (log) {
      log.info(`Parsed requirements.txt from pyproject.toml in ${targetFile}`)
    } else {
      serverless.cli.log(
        `Parsed requirements.txt from pyproject.toml in ${targetFile}...`,
      )
    }
  } else if (
    options.usePipenv &&
    fse.existsSync(path.join(lockDir, 'Pipfile'))
  ) {
    filterRequirementsFile(generated, targetFile, filterOptions)
    if (log) {
      log.info(`Parsed requirements.txt from Pipfile in ${targetFile}`)
    } else {
      serverless.cli.log(
        `Parsed requirements.txt from Pipfile in ${targetFile}...`,
      )
    }
  } else if (options.useUv && fse.existsSync(path.join(lockDir, 'uv.lock'))) {
    filterRequirementsFile(generated, targetFile, filterOptions)
    if (log) {
      log.info(`Parsed requirements.txt from uv.lock in ${targetFile}`)
    } else {
      serverless.cli.log(
        `Parsed requirements.txt from uv.lock in ${targetFile}...`,
      )
    }
  } else {
    filterRequirementsFile(requirementsPath, targetFile, filterOptions)
    if (log) {
      log.info(
        `Generated requirements from ${requirementsPath} in ${targetFile}`,
      )
    } else {
      serverless.cli.log(
        `Generated requirements from ${requirementsPath} in ${targetFile}...`,
      )
    }
  }
}

async function pipAcceptsSystem(pythonBin, pluginInstance) {
  // Check if pip has Debian's --system option and set it if so
  try {
    const pipTestRes = await spawn(pythonBin, ['-m', 'pip', 'help', 'install'])
    return (
      pipTestRes.stdoutBuffer &&
      pipTestRes.stdoutBuffer.toString().indexOf('--system') >= 0
    )
  } catch (e) {
    if (
      e.code === 'ENOENT' ||
      (e.stderrBuffer &&
        e.stderrBuffer.toString().includes('command not found'))
    ) {
      throw new ServerlessError(
        pythonNotFoundMessage(pythonBin),
        'PYTHON_REQUIREMENTS_PYTHON_NOT_FOUND',
        { stack: false },
      )
    }
    throw e
  }
}

// The interpreter defaults to the one named after provider.runtime
// (python3.13 for python3.13), which is often installed only as `python3`.
function pythonNotFoundMessage(pythonBin) {
  return `"${pythonBin}" was not found. Python requirements are installed with the interpreter named after the runtime unless custom.pythonRequirements.pythonBin names another; install ${pythonBin}, or set pythonBin to the interpreter you have (for example "python3"), which must be the runtime's Python version.`
}

/**
 * Who a target install is for, as error messages name it.
 * @param {Object} funcOptions
 * @return {string}
 */
function targetSubject(funcOptions) {
  if (funcOptions.isWebApp) return `Web app "${funcOptions.name}"`
  if (funcOptions.isAgent) return `Agent "${funcOptions.name}"`
  return 'This service'
}

function targetPythonNotFoundError(funcOptions, tried) {
  return new ServerlessError(
    `${targetSubject(funcOptions)} needs a local Python 3 with pip to download its dependencies, and none was found (tried ${tried.join(', ')}). Install Python 3, activate a virtual environment, or set custom.pythonRequirements.pythonBin.`,
    funcOptions.isWebApp
      ? 'WEB_APPS_PYTHON_NOT_FOUND'
      : 'PYTHON_REQUIREMENTS_PYTHON_NOT_FOUND',
    { stack: false },
  )
}

function wheelMissingError(funcOptions, requirement) {
  const { target } = funcOptions
  const remedies = funcOptions.isWebApp
    ? 'Use a version that publishes one, remove it, build in Docker (custom.pythonRequirements.dockerizePip: true), or bring your own dependencies with build: false.'
    : 'Use a version that publishes one, remove it, or build in Docker (custom.pythonRequirements.dockerizePip: true).'
  return new ServerlessError(
    `${targetSubject(funcOptions)} needs ${requirement}, which publishes no wheel for Linux ${target.architecture} and Python ${targetPythonVersion(target.runtime)} (it may ship source only). ${remedies}`,
    funcOptions.isWebApp
      ? 'WEB_APPS_PYTHON_WHEEL_MISSING'
      : 'PYTHON_REQUIREMENTS_WHEEL_MISSING',
    { stack: false },
  )
}

function dockerArm64Error(funcOptions) {
  const hostArch =
    { x64: 'x86_64', arm64: 'arm64' }[process.arch] || process.arch
  return new ServerlessError(
    `Docker can't run the Linux arm64 build image on this ${hostArch} machine. Turn on arm64 emulation in Docker (Docker Desktop has it; on Linux, install QEMU binfmt handlers), or remove dockerizePip to download arm64 wheels without Docker.`,
    funcOptions.isWebApp
      ? 'WEB_APPS_PYTHON_DOCKER_ARM64'
      : 'PYTHON_REQUIREMENTS_DOCKER_ARM64',
    { stack: false },
  )
}

/**
 * A user dockerImage or dockerFile that Docker can't run as the target's
 * platform because the image has no variant for it.
 * @param {Object} funcOptions
 * @param {Object} options - custom.pythonRequirements
 * @return {ServerlessError}
 */
function dockerImageNotArm64Error(funcOptions, options) {
  const image = options.dockerFile
    ? `the Docker image built from "${options.dockerFile}"`
    : `Docker image "${options.dockerImage}"`
  return new ServerlessError(
    `${targetSubject(funcOptions)} installs its Python packages in ${image}, which has no linux/arm64 variant. Use an arm64 or multi-arch image (for example ${dockerImageForTarget(funcOptions.target)}), or remove dockerImage/dockerFile to use the default.`,
    funcOptions.isWebApp
      ? 'WEB_APPS_PYTHON_DOCKER_IMAGE_NOT_ARM64'
      : 'PYTHON_REQUIREMENTS_DOCKER_IMAGE_NOT_ARM64',
    { stack: false },
  )
}

// Written to stderr by the version check that runs before pip in a user
// dockerImage or dockerFile, followed by the image's major.minor.
const PYTHON_MISMATCH_MARKER = 'SLS_PYTHON_VERSION_MISMATCH'

/**
 * A command that exits 0 when pythonBin is the target runtime's Python and
 * otherwise fails with PYTHON_MISMATCH_MARKER and the version it found. It
 * runs first in the same container as pip, so it costs no extra container.
 * @param {string} pythonBin
 * @param {InstallTarget} target
 * @return {string[]}
 */
function pythonVersionCheckCommand(pythonBin, target) {
  const [major, minor] = targetPythonVersion(target.runtime).split('.')
  return [
    pythonBin,
    '-c',
    `import sys; v=sys.version_info[:2]; sys.exit(0 if v==(${Number(major)}, ${Number(minor)}) else '${PYTHON_MISMATCH_MARKER} %d.%d' % v)`,
  ]
}

/**
 * A user dockerImage or dockerFile whose Python isn't the target runtime's:
 * pip there installs packages built for another Python, which deploy but fail
 * to import on Lambda.
 * @param {Object} funcOptions
 * @param {Object} options - custom.pythonRequirements
 * @param {string} found - the image's Python version, e.g. 3.13
 * @param {string} pythonBin
 * @return {ServerlessError}
 */
function dockerPythonMismatchError(funcOptions, options, found, pythonBin) {
  const version = targetPythonVersion(funcOptions.target.runtime)
  const image = options.dockerFile
    ? `the Docker image built from "${options.dockerFile}"`
    : `the Docker image "${options.dockerImage}"`
  return new ServerlessError(
    `${targetSubject(funcOptions)} runs on python${version}, but ${image} runs Python ${found} (${pythonBin}), so its packages would not load on Lambda. Use an image with Python ${version}, for example ${dockerImageForTarget(funcOptions.target)}, or set custom.pythonRequirements.pythonBin to its Python ${version}.`,
    funcOptions.isWebApp
      ? 'WEB_APPS_PYTHON_DOCKER_PYTHON_MISMATCH'
      : 'PYTHON_REQUIREMENTS_DOCKER_PYTHON_MISMATCH',
    { stack: false },
  )
}

function processOutput(e) {
  return [e && e.message, e && e.stderrBuffer, e && e.stdoutBuffer]
    .filter(Boolean)
    .map(String)
    .join('\n')
}

// pip and uv also report "no version" when the index can't be reached; that
// isn't a missing wheel.
const NETWORK_FAILURE =
  /NewConnectionError|Failed to establish a new connection|ProxyError|SSLError|ConnectTimeout|ReadTimeout|Max retries exceeded|Name or service not known|Temporary failure in name resolution|nodename nor servname|error sending request|dns error/i

/**
 * The requirement a binary-only install found no wheel for, from pip's or
 * uv's output, or null.
 * @param {string} output
 * @return {string|null}
 */
function missingWheelRequirement(output) {
  const text = output.replace(/\s+/g, ' ')
  if (NETWORK_FAILURE.test(text)) return null
  const pip =
    /Could not find a version that satisfies the requirement (.+?) \(from versions: none\)/.exec(
      text,
    )
  if (pip) return pip[1]
  // uv names the package in a hint when no version of it has a usable wheel
  // (an unpinned requirement explains itself over several "and because"
  // clauses that carry version ranges, not the requirement).
  const uvHint =
    /Wheels are required for `([^`]+)` because building from source is disabled/.exec(
      text,
    )
  if (uvHint) return uvHint[1]
  const uv = /Because (\S+) has no (?:usable )?wheels/.exec(text)
  return uv ? uv[1] : null
}

/**
 * Whether `pythonBin -m pip` runs, on Python 3.
 * @param {string} pythonBin
 * @return {Promise<boolean>}
 */
async function runsPython3WithPip(pythonBin) {
  try {
    const res = await spawn(pythonBin, ['-m', 'pip', '--version'])
    const stdout = (res.stdoutBuffer && res.stdoutBuffer.toString()) || ''
    return /\(python 3\.\d+\)/.test(stdout)
  } catch {
    return false
  }
}

/**
 * The interpreter that runs pip for a cross-target download. pip only
 * downloads wheels for the target there, so any local Python 3 with pip
 * works: the user's pythonBin when set, else the first of Dev Mode's
 * candidates (active virtual environment, .venv in the requirements'
 * directory, then in the service directory, python3, python), and on
 * Windows the interpreter the py launcher picks. Never the one named after
 * provider.runtime, which may not exist and has nothing to do with the target.
 * @param {Object} pluginInstance
 * @param {Object} funcOptions
 * @return {Promise<string>}
 */
async function resolveTargetPython(pluginInstance, funcOptions) {
  const { options, serverless, servicePath } = pluginInstance
  const explicit = explicitPythonBin(options, serverless)
  const tried = explicit
    ? [explicit]
    : pythonCandidates({
        serviceDir: servicePath,
        codeRoot: path.join(servicePath, funcOptions.module || '.'),
      })
  // On Windows, then the Python 3 the py launcher picks, as Dev Mode does: a
  // python.org install doesn't put python on PATH by default.
  const useLauncher = !explicit && process.platform === 'win32'
  pluginInstance.targetPythonBins ??= new Map()
  const key = tried.join('\0')
  if (!pluginInstance.targetPythonBins.get(key)) {
    for (const candidate of tried) {
      if (await runsPython3WithPip(candidate)) {
        pluginInstance.targetPythonBins.set(key, candidate)
        break
      }
    }
  }
  if (!pluginInstance.targetPythonBins.get(key) && useLauncher) {
    const launched = await pyLauncherPython()
    if (launched && (await runsPython3WithPip(launched))) {
      pluginInstance.targetPythonBins.set(key, launched)
    }
  }
  const found = pluginInstance.targetPythonBins.get(key)
  if (!found) {
    throw targetPythonNotFoundError(
      funcOptions,
      useLauncher ? [...tried, 'py -3'] : tried,
    )
  }
  return found
}

/**
 * The interpreter the Windows py launcher starts for `py -3` (its own path,
 * so the launcher itself never runs pip), or null.
 * @return {Promise<string|null>}
 */
async function pyLauncherPython() {
  try {
    const res = await spawn('py', [
      '-3',
      '-c',
      'import sys; print(sys.executable)',
    ])
    const executable = (
      (res.stdoutBuffer && res.stdoutBuffer.toString()) ||
      ''
    ).trim()
    return executable || null
  } catch {
    return null
  }
}

/**
 * Python that runs pip as `python -m pip` does, with environment markers
 * (`python_version`, `sys_platform`, `platform_machine`, ...) judged for the
 * target, Linux and the target's Python, instead of the machine running pip.
 * `--python-version` and `--platform` only choose wheels: without this, a
 * requirement such as `uvloop; sys_platform != "win32"` (or one of its own
 * dependencies) would be skipped on Windows, or one gated on the target's
 * Python skipped on an older local Python, and the install would succeed
 * without it. uv's `--python-platform` covers this for uv.
 * @param {Object} target
 * @return {string}
 */
function targetMarkersPipBootstrap(target) {
  const version = targetPythonVersion(target.runtime)
  const environment = {
    implementation_name: 'cpython',
    implementation_version: `${version}.0`,
    os_name: 'posix',
    platform_machine: target.architecture === 'arm64' ? 'aarch64' : 'x86_64',
    platform_python_implementation: 'CPython',
    platform_system: 'Linux',
    python_full_version: `${version}.0`,
    python_version: version,
    sys_platform: 'linux',
  }
  return [
    'import runpy,sys',
    'from pip._vendor.packaging import markers as m',
    'e=m.default_environment()',
    `e.update(${JSON.stringify(environment)})`,
    'm.default_environment=lambda:dict(e)',
    "sys.argv[0]='pip'",
    "runpy.run_module('pip',run_name='__main__',alter_sys=True)",
  ].join(';')
}

/**
 * The installer flags that make pip or uv download for a binary-only target,
 * placed before the user's pipCmdExtraArgs. Both manylinux tags: wheels
 * built for glibc 2.28 (numpy 2.3 and later, for example) carry only the
 * second, and the Lambda runtimes (Amazon Linux 2023) load both.
 * @param {Object} target
 * @param {boolean} usingUv
 * @return {string[]}
 */
function targetInstallArgs(target, usingUv) {
  if (!target || !target.binaryOnly) return []
  const machine = target.architecture === 'arm64' ? 'aarch64' : 'x86_64'
  const pythonVersion = targetPythonVersion(target.runtime)
  if (usingUv) {
    return [
      '--python-platform',
      `${machine}-manylinux_2_28`,
      '--python-version',
      pythonVersion,
      '--only-binary=:all:',
    ]
  }
  return [
    '--platform',
    `manylinux2014_${machine}`,
    '--platform',
    `manylinux_2_28_${machine}`,
    '--implementation',
    'cp',
    '--python-version',
    pythonVersion,
    '--only-binary=:all:',
  ]
}

// Each item is one pip argument (or an option and its value, split on the
// first space). A YAML item like `- --only-binary=:all:` parses as a map
// because of the trailing colon; say so instead of failing inside pip's
// command construction.
function assertPipCmdExtraArgs(extraArgs) {
  if (extraArgs === undefined || extraArgs === null) return
  if (
    !Array.isArray(extraArgs) ||
    extraArgs.some((arg) => typeof arg !== 'string')
  ) {
    throw new ServerlessError(
      'custom.pythonRequirements.pipCmdExtraArgs must be a list of strings. Quote items that contain a colon, for example - "--only-binary=:all:".',
      'PYTHON_REQUIREMENTS_INVALID_PIP_CMD_EXTRA_ARGS',
      { stack: false },
    )
  }
}

/**
 * Install requirements described from requirements in the targetFolder into that same targetFolder
 * @param {string} targetFolder
 * @param {Object} pluginInstance
 * @param {Object} funcOptions
 * @return {undefined}
 */
async function installRequirements(targetFolder, pluginInstance, funcOptions) {
  const { options, serverless, log, progress, dockerImageForFunction } =
    pluginInstance
  const targetRequirementsTxt = path.join(targetFolder, 'requirements.txt')

  let installProgress
  if (progress) {
    log.info(`Installing requirements from "${targetRequirementsTxt}"`)
    installProgress = progress.get('python-install')
    installProgress.update('Installing requirements')
  } else {
    serverless.cli.log(
      `Installing requirements from ${targetRequirementsTxt} ...`,
    )
  }

  try {
    const dockerCmd = []

    // Decide installer (pip or uv). Default: pip unless user selects uv.
    // If installer === 'uv', we require uv to be present.
    const usingUv = options.installer === 'uv'
    if (usingUv && !options.dockerizePip) {
      // Will throw a helpful error if uv is not available
      await getUvVersion(pluginInstance)
    }

    // An install for a target (web apps, agents). Functions have none and
    // install exactly as before.
    const target = funcOptions.target
    let pythonBin = options.pythonBin
    if (target && options.dockerizePip) {
      // The default build image's own interpreter, whatever pythonBin names
      // locally. In a user dockerImage or dockerFile, the pythonBin the user
      // set (it may have only python3.x), else python.
      const userImage = Boolean(options.dockerImage || options.dockerFile)
      pythonBin =
        (userImage && explicitPythonBin(options, serverless)) || 'python'
    } else if (target && target.binaryOnly && !usingUv) {
      pythonBin = await resolveTargetPython(pluginInstance, funcOptions)
    }

    // A local pip downloading for a binary-only target judges environment
    // markers by the machine's Python unless told the target's.
    const localTargetPip =
      target && target.binaryOnly && !usingUv && !options.dockerizePip
    const pipCmd = usingUv
      ? ['uv', 'pip', 'install']
      : localTargetPip
        ? [pythonBin, '-c', targetMarkersPipBootstrap(target), 'install']
        : [pythonBin, '-m', 'pip', 'install']
    // In a user image, uv would pick the first Python on PATH; install for
    // the interpreter the version check runs.
    if (
      usingUv &&
      target &&
      options.dockerizePip &&
      (options.dockerImage || options.dockerFile)
    ) {
      pipCmd.push('--python', pythonBin)
    }

    if (target && target.binaryOnly) {
      if (log) {
        log.info(
          `Downloading wheels for Linux ${target.architecture} and Python ${targetPythonVersion(target.runtime)}`,
        )
      }
      pipCmd.push(...targetInstallArgs(target, usingUv))
    }

    const extraArgs = options.pipCmdExtraArgs
    assertPipCmdExtraArgs(extraArgs)
    if (Array.isArray(extraArgs) && extraArgs.length > 0) {
      extraArgs.forEach((cmd) => {
        const parts = cmd.split(/\s+/, 2)
        pipCmd.push(...parts)
      })
    }

    // uv caches local packages (e.g. -e .).
    // Passing --reinstall-package for local packages prevents stale deployments.
    // See: https://github.com/astral-sh/uv/issues/13876
    if (usingUv) {
      const localPackages = getLocalPackagesFromRequirements(
        targetRequirementsTxt,
        pluginInstance.servicePath,
      )

      for (const name of localPackages) {
        pipCmd.push('--reinstall-package', name)
        if (log) {
          log.info(`Force reinstalling local package: ${name}`)
        }
      }
    }

    const pipCmds = [pipCmd]
    const postCmds = []
    // Check if we're using the legacy --cache-dir command...
    if (options.pipCmdExtraArgs.indexOf('--cache-dir') > -1) {
      if (options.dockerizePip) {
        throw new ServerlessError(
          'You cannot use --cache-dir with Docker any more, please use the new option useDownloadCache instead. Please see: https://github.com/UnitedIncome/serverless-python-requirements#caching for more details.',
          'PYTHON_REQUIREMENTS_CACHE_DIR_DOCKER_INVALID',
          { stack: false },
        )
      } else {
        if (log) {
          log.warning(
            'You are using a deprecated --cache-dir inside\n' +
              '            your pipCmdExtraArgs which may not work properly, please use the\n' +
              '            useDownloadCache option instead.  Please see: \n' +
              '            https://github.com/UnitedIncome/serverless-python-requirements#caching',
          )
        } else {
          serverless.cli.log(
            '==================================================',
          )
          serverless.cli.log(
            'Warning: You are using a deprecated --cache-dir inside\n' +
              '            your pipCmdExtraArgs which may not work properly, please use the\n' +
              '            useDownloadCache option instead.  Please see: \n' +
              '            https://github.com/UnitedIncome/serverless-python-requirements#caching',
          )
          serverless.cli.log(
            '==================================================',
          )
        }
      }
    }

    if (!options.dockerizePip) {
      // Push our local OS-specific paths for requirements and target directory
      pipCmd.push(
        '--target',
        dockerPathForWin(targetFolder),
        '-r',
        dockerPathForWin(targetRequirementsTxt),
      )
      // If we want a download cache...
      if (options.useDownloadCache) {
        const downloadCacheDir = path.join(
          getUserCachePath(options),
          'downloadCacheslspyc',
        )
        if (log) {
          log.info(`Using download cache directory ${downloadCacheDir}`)
        } else {
          serverless.cli.log(
            `Using download cache directory ${downloadCacheDir}`,
          )
        }
        fse.ensureDirSync(downloadCacheDir)
        pipCmd.push('--cache-dir', downloadCacheDir)
      }

      if (!usingUv) {
        if (await pipAcceptsSystem(pythonBin, pluginInstance)) {
          pipCmd.push('--system')
        }
      }
    }

    // If we are dockerizing pip
    if (options.dockerizePip) {
      // Push docker-specific paths for requirements and target directory
      pipCmd.push('--target', '/var/task/', '-r', '/var/task/requirements.txt')

      // Build docker image if required
      let dockerImage
      if (options.dockerFile) {
        let buildDockerImageProgress
        if (progress) {
          buildDockerImageProgress = progress.get('python-install-build-docker')
          buildDockerImageProgress.update(
            `Building custom docker image from ${options.dockerFile}`,
          )
        } else {
          serverless.cli.log(
            `Building custom docker image from ${options.dockerFile}...`,
          )
        }
        try {
          // For a target, built as the target's platform, like the default
          // image runs.
          dockerImage = await buildImage(
            options.dockerFile,
            options.dockerBuildCmdExtraArgs,
            pluginInstance,
            target && dockerPlatformForTarget(target),
          )
        } catch (e) {
          if (target) {
            const output = processOutput(e)
            if (output.includes('exec format error'))
              throw dockerArm64Error(funcOptions)
            if (isPlatformMismatch(output))
              throw dockerImageNotArm64Error(funcOptions, options)
          }
          throw e
        } finally {
          buildDockerImageProgress && buildDockerImageProgress.remove()
        }
      } else if (target) {
        // A user dockerImage or the default build image, run as the target's
        // platform.
        dockerImage = options.dockerImage || dockerImageForTarget(target)
      } else {
        dockerImage = dockerImageForFunction(funcOptions)
      }
      const shouldAutoInstallUvInDocker =
        usingUv && isSamBuildImage(dockerImage)
      if (log) {
        log.info(`Docker Image: ${dockerImage}`)
      } else {
        serverless.cli.log(`Docker Image: ${dockerImage}`)
      }

      // Prepare bind path depending on os platform
      const bindPath = dockerPathForWin(
        await getBindPath(targetFolder, pluginInstance),
      )

      dockerCmd.push('docker', 'run', '--rm')
      // For a target, any image (default or the user's) runs as the target's
      // platform, so pip can build from source in it.
      if (target) {
        dockerCmd.push('--platform', dockerPlatformForTarget(target))
      }
      dockerCmd.push('-v', `${bindPath}:/var/task:z`)
      if (options.dockerSsh) {
        const homePath = os.homedir()
        const sshKeyPath = options.dockerPrivateKey || `${homePath}/.ssh/id_rsa`

        // Mount necessary ssh files to work with private repos
        dockerCmd.push(
          '-v',
          `${sshKeyPath}:/root/.ssh/${sshKeyPath.split('/').splice(-1)[0]}:z`,
          '-v',
          `${homePath}/.ssh/known_hosts:/root/.ssh/known_hosts:z`,
          '-v',
          `${process.env.SSH_AUTH_SOCK}:/tmp/ssh_sock:z`,
          '-e',
          'SSH_AUTH_SOCK=/tmp/ssh_sock',
        )
      }

      if (shouldAutoInstallUvInDocker) {
        prependUvBootstrapCommands(pipCmds)
      }

      // If we want a download cache...
      const dockerDownloadCacheDir = '/var/useDownloadCache'
      if (options.useDownloadCache) {
        const downloadCacheDir = path.join(
          getUserCachePath(options),
          'downloadCacheslspyc',
        )
        if (log) {
          log.info(`Using download cache directory ${downloadCacheDir}`)
        } else {
          serverless.cli.log(
            `Using download cache directory ${downloadCacheDir}`,
          )
        }
        fse.ensureDirSync(downloadCacheDir)
        // This little hack is necessary because getBindPath requires something inside of it to test...
        // Ugh, this is so ugly, but someone has to fix getBindPath in some other way (eg: make it use
        // its own temp file)
        fse.closeSync(
          fse.openSync(path.join(downloadCacheDir, 'requirements.txt'), 'w'),
        )
        const windowsized = await getBindPath(downloadCacheDir, pluginInstance)
        // And now push it to a volume mount and to pip...
        dockerCmd.push('-v', `${windowsized}:${dockerDownloadCacheDir}:z`)
        pipCmd.push('--cache-dir', dockerDownloadCacheDir)
      }

      // Have pip write bytecode that is still valid once packaged (see
      // getSourceDateEpoch). Before dockerEnv, so a value set there wins
      dockerCmd.push('-e', `SOURCE_DATE_EPOCH=${getSourceDateEpoch()}`)

      if (options.dockerEnv) {
        // Add environment variables to docker run cmd
        options.dockerEnv.forEach(function (item) {
          dockerCmd.push('-e', item)
        })
      }

      if (process.platform === 'linux') {
        // Use same user so requirements folder is not root and so --cache-dir works
        if (options.useDownloadCache) {
          // Set the ownership of the download cache dir to root
          pipCmds.unshift(['chown', '-R', '0:0', dockerDownloadCacheDir])
        }
        // Install requirements with pip
        // Set the ownership of the current folder to user
        // If you use docker-rootless, you don't need to set the ownership
        if (options.dockerRootless !== true) {
          pipCmds.push([
            'chown',
            '-R',
            `${process.getuid()}:${process.getgid()}`,
            '/var/task',
          ])
        } else {
          pipCmds.push(['chown', '-R', '0:0', '/var/task'])
        }
      } else {
        // Use same user so --cache-dir works
        dockerCmd.push('-u', await getDockerUid(bindPath, pluginInstance))
      }

      for (let path of options.dockerExtraFiles) {
        pipCmds.push(['cp', path, '/var/task/'])
      }

      if (process.platform === 'linux') {
        if (options.useDownloadCache) {
          // Set the ownership of the download cache dir back to user
          if (options.dockerRootless !== true) {
            pipCmds.push([
              'chown',
              '-R',
              `${process.getuid()}:${process.getgid()}`,
              dockerDownloadCacheDir,
            ])
          } else {
            pipCmds.push(['chown', '-R', '0:0', dockerDownloadCacheDir])
          }
        }
      }

      if (Array.isArray(options.dockerRunCmdExtraArgs)) {
        dockerCmd.push(...options.dockerRunCmdExtraArgs)
      } else {
        throw new ServerlessError(
          'dockerRunCmdExtraArgs option must be an array',
          'PYTHON_REQUIREMENTS_INVALID_DOCKER_EXTRA_ARGS',
          { stack: false },
        )
      }

      dockerCmd.push(dockerImage)

      // A user image may have any Python; the default one is named after the
      // runtime. Check first, so a mismatch stops before pip installs.
      if (target && (options.dockerImage || options.dockerFile)) {
        pipCmds.unshift(pythonVersionCheckCommand(pythonBin, target))
      }
    }

    // If enabled slimming, strip so files
    switch (getStripMode(options)) {
      case 'docker':
        pipCmds.push(getStripCommand(options, '/var/task'))
        break
      case 'direct':
        postCmds.push(getStripCommand(options, dockerPathForWin(targetFolder)))
        break
    }

    let spawnArgs = { shell: true }
    if (process.env.SLS_DEBUG) {
      spawnArgs.stdio = 'inherit'
    }
    let mainCmds = []
    if (dockerCmd.length) {
      dockerCmd.push(...mergeCommands(pipCmds))
      mainCmds = [dockerCmd]
    } else {
      mainCmds = pipCmds
    }
    mainCmds.push(...postCmds)

    for (const [cmd, ...args] of mainCmds) {
      // Log the exact command about to be executed
      const rendered = quote([cmd, ...args])
      if (log) {
        log.info(`Running: ${rendered}`)
      } else {
        serverless.cli.log(`Running: ${rendered}`)
      }
      try {
        // The same for an install that runs outside docker (see getSourceDateEpoch)
        await spawn(cmd, args, {
          env: { ...process.env, SOURCE_DATE_EPOCH: getSourceDateEpoch() },
        })
      } catch (e) {
        const stderr = (e.stderrBuffer && e.stderrBuffer.toString()) || ''
        const stdout = (e.stdoutBuffer && e.stdoutBuffer.toString()) || ''
        const mentionsCommandNotFound =
          e.code === 'ENOENT' ||
          stderr.includes('command not found') ||
          stdout.includes('command not found')
        if (cmd !== 'docker' && mentionsCommandNotFound) {
          throw new ServerlessError(
            cmd.indexOf('python') > -1
              ? pythonNotFoundMessage(cmd)
              : `${cmd} not found! Please install it`,
            'PYTHON_REQUIREMENTS_COMMAND_NOT_FOUND',
            { stack: false },
          )
        }

        if (
          cmd === 'docker' &&
          target &&
          target.architecture === 'arm64' &&
          `${stderr}\n${stdout}`.includes('exec format error')
        ) {
          throw dockerArm64Error(funcOptions)
        }

        const versionMismatch =
          cmd === 'docker' &&
          target &&
          (options.dockerImage || options.dockerFile) &&
          new RegExp(`${PYTHON_MISMATCH_MARKER} (\\d+\\.\\d+)`).exec(
            `${stderr}\n${stdout}`,
          )
        if (versionMismatch) {
          throw dockerPythonMismatchError(
            funcOptions,
            options,
            versionMismatch[1],
            pythonBin,
          )
        }

        if (
          cmd === 'docker' &&
          target &&
          (options.dockerImage || options.dockerFile) &&
          isPlatformMismatch(`${stderr}\n${stdout}`)
        ) {
          throw dockerImageNotArm64Error(funcOptions, options)
        }

        if (cmd !== 'docker' && target && target.binaryOnly) {
          const requirement = missingWheelRequirement(`${stderr}\n${stdout}`)
          if (requirement) throw wheelMissingError(funcOptions, requirement)
        }

        if (cmd === 'docker') {
          const lines = [
            `Running "${cmd} ${args.join(' ')}" failed.`,
            stderr && `Error: ${stderr.trim()}`,
            stdout && `Command output: ${stdout.trim()}`,
          ].filter(Boolean)
          throw new ServerlessError(
            lines.join('\n'),
            'PYTHON_REQUIREMENTS_DOCKER_COMMAND_FAILED',
            { stack: false },
          )
        }

        if (log) {
          log.error(`Stdout: ${e.stdoutBuffer}`)
          log.error(`Stderr: ${e.stderrBuffer}`)
        } else {
          serverless.cli.log(`Stdout: ${e.stdoutBuffer}`)
          serverless.cli.log(`Stderr: ${e.stderrBuffer}`)
        }
        throw e
      }
    }
    // If enabled slimming, delete files in slimPatterns
    if (options.slim === true || options.slim === 'true') {
      deleteFiles(options, targetFolder)
    }
  } finally {
    installProgress && installProgress.remove()
  }
}

/**
 * Convert path from Windows style to Linux style, if needed.
 * @param {string} path
 * @return {string}
 */
function dockerPathForWin(path) {
  if (process.platform === 'win32') {
    return path.replace(/\\/g, '/')
  } else {
    return path
  }
}

/**
 * Read package name from pyproject.toml for a local package.
 * @param {string} packagePath - Absolute path to the package directory
 * @return {string|null} Package name or null if not found
 */
function getPackageNameFromPyproject(packagePath) {
  const pyprojectPath = path.join(packagePath, 'pyproject.toml')
  if (!fse.existsSync(pyprojectPath)) return null

  try {
    const content = fse.readFileSync(pyprojectPath, 'utf-8')
    const pyproject = tomlParse(content)
    return pyproject.project?.name || null
  } catch (e) {
    // Gracefully handle invalid TOML or missing project.name
    return null
  }
}

/**
 * Resolves local package names from requirements.txt to enable force reinstall with uv.
 * @param {string} requirementsPath - Path to requirements.txt
 * @param {string} servicePath - Base service path
 * @return {string[]} Array of local package names
 */
function getLocalPackagesFromRequirements(requirementsPath, servicePath) {
  if (!fse.existsSync(requirementsPath)) return []

  return getRequirements(requirementsPath)
    .map((req) => req.split('#')[0].trim().replace(/\\/g, '/')) // Strip comments and normalize separator
    .filter(
      (req) =>
        req === '.' ||
        req === '..' ||
        req.startsWith('./') ||
        req.startsWith('../'),
    )
    .map((normalizedPath) => {
      const fullPath = path.resolve(servicePath, normalizedPath)
      if (fse.existsSync(fullPath) && fse.statSync(fullPath).isDirectory()) {
        return getPackageNameFromPyproject(fullPath)
      }
      return null
    })
    .filter(Boolean)
}

/**
 * get requirements from requirements.txt
 * @param {string} source
 * @return {string[]}
 */
function getRequirements(source) {
  const requirements = fse
    .readFileSync(source, { encoding: 'utf-8' })
    .replace(/\\\n/g, ' ')
    .split(/\r?\n/)

  return requirements.reduce((acc, req) => {
    req = req.trim()
    if (!req.startsWith('-r')) {
      return [...acc, req]
    }
    source = path.join(path.dirname(source), req.replace(/^-r\s+/, ''))
    return [...acc, ...getRequirements(source)]
  }, [])
}

/**
 * A requirement line naming a local path (`.`, `./pkg`, `../pkg`, with or
 * without `-e`) relative to `from`, rewritten relative to `to`. Other lines
 * are returned unchanged.
 * @param {string} req
 * @param {string} from
 * @param {string} to
 * @return {string}
 */
function rebaseLocalRequirement(req, from, to) {
  const match = /^(\s*(?:-e\s+)?)(\.{1,2}(?:[\\/][^\s;[#]*)?)(.*)$/.exec(req)
  if (!match) return req
  const [, flag, localPath, rest] = match
  const rebased = path
    .relative(to, path.resolve(from, localPath))
    .split(path.sep)
    .join('/')
  const relative = !rebased
    ? '.'
    : rebased.startsWith('..')
      ? rebased
      : `./${rebased}`
  return `${flag}${relative}${rest}`
}

/** create a filtered requirements.txt without anything from noDeploy
 *  then remove all comments and empty lines, and sort the list which
 *  assist with matching the static cache.  The sorting will skip any
 *  lines starting with -- as those are typically ordered at the
 *  start of a file ( eg: --index-url / --extra-index-url ) or any
 *  lines that start with -c, -e, -f, -i or -r,  Please see:
 * https://pip.pypa.io/en/stable/reference/pip_install/#requirements-file-format
 * @param {string} source requirements
 * @param {string} target requirements where results are written
 * @param {Object} options
 */
function filterRequirementsFile(
  source,
  target,
  { options, serverless, log, rebase },
) {
  const noDeploy = new Set(options.noDeploy || [])
  const requirements = getRequirements(source).map((req) =>
    rebase ? rebaseLocalRequirement(req, rebase.from, rebase.to) : req,
  )
  var prepend = []
  const filteredRequirements = requirements.filter((req) => {
    req = req.trim()
    if (req.startsWith('#')) {
      // Skip comments
      return false
    } else if (
      req.startsWith('--') ||
      req.startsWith('-c') ||
      req.startsWith('-e') ||
      req.startsWith('-f') ||
      req.startsWith('-i') ||
      req.startsWith('-r')
    ) {
      if (req.startsWith('-e')) {
        // strip out editable flags
        // not required inside final archive and avoids pip bugs
        // see https://github.com/UnitedIncome/serverless-python-requirements/issues/240
        req = req.split('-e')[1].trim()
        if (log) {
          log.warning(`Stripping -e flag from requirement ${req}`)
        } else {
          serverless.cli.log(
            `Warning: Stripping -e flag from requirement ${req}`,
          )
        }
      }

      // Keep options for later
      prepend.push(req)
      return false
    } else if (req === '') {
      return false
    }
    return !noDeploy.has(req.split(/[=<> \t]/)[0].trim())
  })
  filteredRequirements.sort() // Sort remaining alphabetically
  // Then prepend any options from above in the same order
  for (let item of prepend.reverse()) {
    if (item && item.length > 0) {
      filteredRequirements.unshift(item)
    }
  }
  fse.writeFileSync(target, filteredRequirements.join('\n') + '\n')
}

/**
 * Copy everything from vendorFolder to targetFolder
 * @param {string} vendorFolder
 * @param {string} targetFolder
 * @param {Object} serverless
 * @return {undefined}
 */
function copyVendors(vendorFolder, targetFolder, { serverless, log }) {
  // Create target folder if it does not exist
  fse.ensureDirSync(targetFolder)

  if (log) {
    log.info(`Copying vendor libraries from ${vendorFolder} to ${targetFolder}`)
  } else {
    serverless.cli.log(
      `Copying vendor libraries from ${vendorFolder} to ${targetFolder}...`,
    )
  }

  fse.readdirSync(vendorFolder).map((file) => {
    let source = path.join(vendorFolder, file)
    let dest = path.join(targetFolder, file)
    if (fse.existsSync(dest)) {
      fse.removeSync(dest)
    }
    fse.copySync(source, dest)
  })
}

/**
 * Which file an install reads its requirements from, checked in the order
 * the install itself uses (generateRequirementsFile): a Poetry pyproject.toml
 * next to `fileName`, a Pipfile or uv.lock in `lockDir`, then `fileName`
 * itself. The usage analytics count web apps by this too.
 * @param {string} lockDir where a Pipfile or uv.lock is looked for
 * @param {Object} options - usePoetry, usePipenv and useUv
 * @param {string} fileName - the requirements file's absolute path
 * @return {'poetry'|'pipenv'|'uv'|'pip'|null} null without requirements
 */
function requirementsSource(lockDir, options, fileName) {
  if (options.usePoetry && isPoetryProject(path.dirname(fileName))) {
    return 'poetry'
  }

  if (options.usePipenv && fse.existsSync(path.join(lockDir, 'Pipfile'))) {
    return 'pipenv'
  }

  if (options.useUv && fse.existsSync(path.join(lockDir, 'uv.lock'))) {
    return 'uv'
  }

  if (fse.existsSync(fileName)) {
    return 'pip'
  }

  return null
}

/**
 * This checks if requirements file exists.
 * @param {string} lockDir where a Pipfile or uv.lock is looked for
 * @param {Object} options
 * @param {string} fileName
 */
function requirementsFileExists(lockDir, options, fileName) {
  return requirementsSource(lockDir, options, fileName) !== null
}

/**
 * This evaluates if requirements are actually needed to be installed, but fails
 * gracefully if no req file is found intentionally.  It also assists with code
 * re-use for this logic pertaining to individually packaged functions
 * @param {string} servicePath
 * @param {string} modulePath
 * @param {Object} options
 * @param {Object} funcOptions
 * @param {Object} serverless
 * @return {string}
 */
async function installRequirementsIfNeeded(
  modulePath,
  funcOptions,
  pluginInstance,
) {
  const { servicePath, options, serverless } = pluginInstance
  // Our source requirements, under our service path, and our module path (if specified)
  const fileName = path.join(servicePath, modulePath, options.fileName)

  await pyprojectTomlToRequirements(modulePath, pluginInstance)

  // A web app reads its Pipfile and uv.lock from its module directory;
  // functions and agents from the service directory.
  const lockFiles = lockFileLocation(
    servicePath,
    funcOptions.isWebApp ? modulePath : undefined,
  )

  // Skip requirements generation, if requirements file doesn't exist
  if (!requirementsFileExists(lockFiles.dir, options, fileName)) {
    return false
  }

  let requirementsTxtDirectory
  // Copy our requirements to another path in .serverless (incase of individually packaged)
  if (modulePath && modulePath !== '.') {
    requirementsTxtDirectory = path.join(servicePath, '.serverless', modulePath)
  } else {
    requirementsTxtDirectory = path.join(servicePath, '.serverless')
  }
  fse.ensureDirSync(requirementsTxtDirectory)
  const slsReqsTxt = path.join(requirementsTxtDirectory, 'requirements.txt')

  generateRequirementsFile(fileName, slsReqsTxt, pluginInstance, lockFiles)

  // If no requirements file or an empty requirements file, then do nothing
  if (!fse.existsSync(slsReqsTxt) || fse.statSync(slsReqsTxt).size == 0) {
    if (pluginInstance.log) {
      pluginInstance.log.info(
        `Skipping empty output requirements.txt file from ${slsReqsTxt}`,
      )
    } else {
      serverless.cli.log(
        `Skipping empty output requirements.txt file from ${slsReqsTxt}`,
      )
    }
    return false
  }

  // Then generate our MD5 Sum of this requirements file to determine where it should "go" to and/or pull cache from
  const reqChecksum = sha256Path(slsReqsTxt)

  // Then figure out where this cache should be, if we're caching, if we're in a module, etc.
  // An install for a target (web apps, agents) gets a folder of its own.
  const workingReqsFolder = getRequirementsWorkingPath(
    reqChecksum,
    requirementsTxtDirectory,
    options,
    serverless,
    funcOptions.target,
  )

  // Check if our static cache is present and is valid
  if (fse.existsSync(workingReqsFolder)) {
    if (
      fse.existsSync(path.join(workingReqsFolder, '.completed_requirements')) &&
      workingReqsFolder.endsWith('_slspyc')
    ) {
      if (pluginInstance.log) {
        pluginInstance.log.info(
          `Using static cache of requirements found at ${workingReqsFolder}`,
        )
      } else {
        serverless.cli.log(
          `Using static cache of requirements found at ${workingReqsFolder} ...`,
        )
      }
      // We'll "touch" the folder, as to bring it to the start of the FIFO cache
      fse.utimesSync(workingReqsFolder, new Date(), new Date())
      return workingReqsFolder
    }
    // Remove our old folder if it didn't complete properly, but _just incase_ only remove it if named properly...
    if (
      workingReqsFolder.endsWith('_slspyc') ||
      workingReqsFolder.endsWith('.requirements')
    ) {
      fse.removeSync(workingReqsFolder)
    }
  }

  // Ensuring the working reqs folder exists
  fse.ensureDirSync(workingReqsFolder)

  // Copy our requirements.txt into our working folder...
  fse.copySync(slsReqsTxt, path.join(workingReqsFolder, 'requirements.txt'))

  // Then install our requirements from this folder
  await installRequirements(workingReqsFolder, pluginInstance, funcOptions)

  // Copy vendor libraries to requirements folder
  if (options.vendor) {
    copyVendors(options.vendor, workingReqsFolder, pluginInstance)
  }
  if (funcOptions.vendor) {
    copyVendors(funcOptions.vendor, workingReqsFolder, pluginInstance)
  }

  // Then touch our ".completed_requirements" file so we know we can use this for static cache
  if (options.useStaticCache) {
    fse.closeSync(
      fse.openSync(
        path.join(workingReqsFolder, '.completed_requirements'),
        'w',
      ),
    )
  }
  return workingReqsFolder
}

/**
 * pip install the requirements to the requirements directory
 * @return {undefined}
 */
async function installAllRequirements() {
  // fse.ensureDirSync(path.join(this.servicePath, '.serverless'));
  // First, check and delete cache versions, if enabled
  checkForAndDeleteMaxCacheVersions(this)

  // Step 1: Get all Python functions and set default module
  const pythonFuncs = this.targetFuncs
    .filter((func) => {
      const runtime = func.runtime || this.serverless.service.provider.runtime
      return runtime && runtime.match(/^python.*/)
    })
    .map((func) => {
      // Default module to '.' if not specified
      if (!func.module) {
        func.module = '.'
      }
      return func
    })

  // Step 2: Separate functions by packaging mode
  // Check BOTH function-level AND service-level package.individually
  const individuallyPackagedFuncs = []
  const sharedPackagedFuncs = []

  for (const func of pythonFuncs) {
    // A function is individually packaged if EITHER:
    // 1. It has package.individually: true at function level, OR
    // 2. The service has package.individually: true at service level
    const isFunctionIndividual = func.package?.individually === true
    const isServiceIndividual =
      this.serverless.service.package?.individually === true

    if (isFunctionIndividual || isServiceIndividual) {
      individuallyPackagedFuncs.push(func)
    } else {
      sharedPackagedFuncs.push(func)
    }
  }

  // Step 3: Install requirements for individually packaged functions
  // Process each unique module once (functions can share modules)
  if (individuallyPackagedFuncs.length > 0) {
    let doneModules = []

    for (const func of individuallyPackagedFuncs) {
      // If we didn't already process this module
      if (!doneModules.includes(func.module)) {
        const reqsInstalledAt = await installRequirementsIfNeeded(
          func.module,
          func,
          this,
        )
        // Add modulePath into .serverless for each module so it's easier for injecting and for users to see where reqs are
        let modulePath = path.join(
          this.servicePath,
          '.serverless',
          `${func.module}`,
          'requirements',
        )
        // Only do if we didn't already do it
        if (
          reqsInstalledAt &&
          !fse.existsSync(modulePath) &&
          reqsInstalledAt != modulePath
        ) {
          if (this.options.useStaticCache) {
            // Windows can't symlink so we have to copy on Windows,
            // it's not as fast, but at least it works
            if (process.platform == 'win32') {
              fse.copySync(reqsInstalledAt, modulePath)
            } else {
              fse.symlink(reqsInstalledAt, modulePath)
            }
          } else {
            fse.rename(reqsInstalledAt, modulePath)
          }
        }
        doneModules.push(func.module)
      }
    }
  }

  // Step 4: Install requirements for shared package
  // Install when there are Python functions using shared packaging, or when
  // the service is layer-only (no functions but custom.pythonRequirements.layer
  // is configured) so layerRequirements() has a populated .serverless/requirements
  // directory to zip.
  const isLayerOnlyService =
    pythonFuncs.length === 0 && Boolean(this.options.layer)
  if (sharedPackagedFuncs.length > 0 || isLayerOnlyService) {
    const reqsInstalledAt = await installRequirementsIfNeeded('', {}, this)
    // Add symlinks into .serverless for so it's easier for injecting and for users to see where reqs are
    let symlinkPath = path.join(this.servicePath, '.serverless', `requirements`)
    // Only do if we didn't already do it
    if (
      reqsInstalledAt &&
      !fse.existsSync(symlinkPath) &&
      reqsInstalledAt != symlinkPath
    ) {
      // Windows can't symlink so we have to use junction on Windows
      if (process.platform == 'win32') {
        fse.symlink(reqsInstalledAt, symlinkPath, 'junction')
      } else {
        fse.symlink(reqsInstalledAt, symlinkPath)
      }
    }
  }

  // Step 5: Install requirements for agents (always ARM64, always individual)
  const targetAgents = this.targetAgents || []
  if (targetAgents.length > 0) {
    for (const agent of targetAgents) {
      if (this.log) {
        this.log.info(
          `Installing Python requirements for agent "${agent.name}" (ARM64)`,
        )
      }

      const reqsInstalledAt = await installRequirementsIfNeeded(
        agent.module,
        {
          ...agent,
          architecture: 'arm64',
          isAgent: true,
          target: resolveInstallTarget(
            { runtime: agent.runtime, architecture: 'arm64', binaryOnly: true },
            this.options,
          ),
        },
        this,
      )

      // Add requirements into .serverless/agent-{name}/requirements
      linkRequirements(
        reqsInstalledAt,
        path.join(
          this.servicePath,
          '.serverless',
          `agent-${agent.name}`,
          'requirements',
        ),
        this.options,
      )
    }
  }
}

/**
 * Make an install available at `requirementsPath` (where injection reads it):
 * a link to the static cache folder (a copy on Windows), or the folder itself
 * moved there without the static cache. Nothing happens when it is already
 * there.
 * @param {string|false} reqsInstalledAt
 * @param {string} requirementsPath
 * @param {Object} options
 * @return {undefined}
 */
function linkRequirements(reqsInstalledAt, requirementsPath, options) {
  if (
    !reqsInstalledAt ||
    fse.existsSync(requirementsPath) ||
    reqsInstalledAt == requirementsPath
  ) {
    return
  }
  // Ensure parent directory exists
  fse.ensureDirSync(path.dirname(requirementsPath))

  if (options.useStaticCache) {
    if (process.platform == 'win32') {
      fse.copySync(reqsInstalledAt, requirementsPath)
    } else {
      fse.symlinkSync(reqsInstalledAt, requirementsPath)
    }
  } else {
    fse.renameSync(reqsInstalledAt, requirementsPath)
  }
}

/**
 * Install a web app's dependencies for its target and return the folder to
 * inject into its zip: `.serverless/webapp-<name>/requirements`, or null when
 * the source directory holds no requirements (requirements.txt, Pipfile,
 * uv.lock, or pyproject.toml with Poetry, all read from the source
 * directory).
 *
 * Uses the plugin's custom.pythonRequirements options (installer, Docker,
 * pipCmdExtraArgs, slim, vendor, noDeploy, caches). The install is keyed by
 * the target, so it never shares a folder with a function's or an agent's.
 * @param {Object} pluginInstance - The Python requirements plugin instance
 * @param {Object} webApp
 * @param {string} webApp.name - The web app's name in webApps
 * @param {string} webApp.sourceDir - Where its requirements are: the module
 *   directory, or the service directory; absolute, or relative to the service
 * @param {import('./shared.js').InstallTarget} webApp.target - e.g.
 *   webAppInstallTarget('python3.15')
 * @return {Promise<string|null>}
 */
async function installWebAppRequirements(
  pluginInstance,
  { name, sourceDir, target },
) {
  const { servicePath, options } = pluginInstance
  const modulePath =
    path.relative(servicePath, path.resolve(servicePath, sourceDir || '.')) ||
    '.'
  // Export a Pipfile or uv.lock in the source directory to a
  // requirements.txt. Both write the same file, so only the source the
  // install reads runs (a Pipfile before uv.lock, as generateRequirementsFile
  // reads them).
  if (
    options.usePipenv &&
    fse.existsSync(path.join(servicePath, modulePath, 'Pipfile'))
  ) {
    await pipfileToRequirements.call(pluginInstance, { modulePath })
  } else {
    await uvToRequirements(pluginInstance, { modulePath })
  }
  const reqsInstalledAt = await installRequirementsIfNeeded(
    modulePath,
    {
      name,
      module: modulePath,
      isWebApp: true,
      target: resolveInstallTarget(target, options),
    },
    pluginInstance,
  )
  if (!reqsInstalledAt) return null
  const requirementsPath = path.join(
    servicePath,
    '.serverless',
    `webapp-${name}`,
    'requirements',
  )
  // A link left from an earlier install in this .serverless points elsewhere.
  if (reqsInstalledAt !== requirementsPath) fse.removeSync(requirementsPath)
  linkRequirements(reqsInstalledAt, requirementsPath, options)
  return requirementsPath
}

export {
  assertPipCmdExtraArgs,
  installAllRequirements,
  installWebAppRequirements,
  pipAcceptsSystem,
  requirementsSource,
}
