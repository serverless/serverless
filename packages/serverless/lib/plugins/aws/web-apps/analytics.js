'use strict'

/**
 * Pure builder for the `webApps` block of the sfcore.analysis.generated.v1
 * analytics event. Consumed by the sf-core framework runner's
 * getAnalysisEventDetails(), like the sandboxes block
 * (`../sandboxes/analytics.js`), whose contract this mirrors:
 *
 *  - Fixed keys and closed vocabularies only — never web app names, entry
 *    paths, hostnames, ARNs or any other user-authored string.
 *  - Explicit-only: a knob is counted only when a web app sets it in
 *    serverless.yml (an explicit value equal to the default IS counted).
 *  - Omit-empty: absent key ≡ 0 ≡ "no web app sets this".
 *  - HARD REQUIREMENT: total function — never throws. Every config read
 *    happens inside the try/catch; a throw escaping into the runner would
 *    abort finalization and drop the billing usage event.
 */

import path from 'path'
import Esbuild, { isTypeScriptFile } from '../../esbuild/index.js'
import { requirementsSource } from '../../python/lib/pip.js'
import { listDomainEntries } from '../domains/utils.js'
import { normalizeModulePath } from './packaging/bootstrap.js'
import { getWebAppLanguage } from './runtime.js'

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

/** `true`, `false`, or the string forms the domains plugin accepts. */
const isFalse = (value) =>
  value !== undefined && ['false', '0'].includes(String(value).toLowerCase())

/** Per-web-app knobs counted when set, each with how to read it. */
const EXPLICIT_KNOBS = {
  timeout: (webApp) => webApp.timeout,
  maxConcurrency: (webApp) => webApp.maxConcurrency,
  maxEnvironments: (webApp) =>
    isObj(webApp.url) ? webApp.url.maxEnvironments : undefined,
  rateLimit: (webApp) => (isObj(webApp.url) ? webApp.url.rateLimit : undefined),
  logs: (webApp) => webApp.logs,
  role: (webApp) => webApp.role,
  vpc: (webApp) => webApp.vpc,
  kmsKeyArn: (webApp) => webApp.kmsKeyArn,
  devCommand: (webApp) => (isObj(webApp.dev) ? webApp.dev.command : undefined),
  buildFalse: (webApp) => (webApp.build === false ? true : undefined),
  artifact: (webApp) =>
    isObj(webApp.package) ? webApp.package.artifact : undefined,
}

/** How a Python web app's dependencies install: the closed vocabulary. */
const PYTHON_INSTALLERS = ['uv', 'poetry', 'pipenv', 'pip', 'noInstall']

/**
 * The `custom.pythonRequirements` settings the installer checks read, with
 * the Python packaging's defaults, and whether installs are turned off
 * (`false` or `enabled: false`, as the packaging's `shouldLoad` reads them).
 */
const pythonInstallSettingsOf = (custom) => {
  const block = isObj(custom) ? custom.pythonRequirements : undefined
  const options = isObj(block) ? block : {}
  return {
    disabled: block === false || options.enabled === false,
    options: {
      usePoetry: options.usePoetry ?? true,
      usePipenv: options.usePipenv ?? true,
      useUv: options.useUv ?? true,
    },
    fileName:
      typeof options.fileName === 'string'
        ? options.fileName
        : 'requirements.txt',
  }
}

/**
 * How a Python web app's dependencies install, as the Python packaging
 * decides it (`requirementsSource`, run on the module directory when set):
 * `noInstall` when it installs nothing (no requirements, `build: false`,
 * `package.artifact`, installs turned off). Throws when a file can't be read
 * (an invalid pyproject.toml); the caller leaves that web app uncounted.
 */
const pythonInstallerOf = (webApp, serviceDir, settings) => {
  if (settings.disabled || webApp.build === false) return 'noInstall'
  if (isObj(webApp.package) && webApp.package.artifact != null)
    return 'noInstall'
  const sourceDir = path.join(serviceDir, normalizeModulePath(webApp.module))
  return (
    requirementsSource(
      sourceDir,
      settings.options,
      path.join(sourceDir, settings.fileName),
    ) ?? 'noInstall'
  )
}

/**
 * The fixed-key object of the positive counts, or `undefined` when every
 * count is 0.
 *
 * @param {Record<string, number>} counts
 * @returns {Record<string, number>|undefined}
 */
const positiveCounts = (counts) => {
  const out = {}
  for (const [key, n] of Object.entries(counts)) {
    if (n > 0) out[key] = n
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * How the web app's endpoint is reached: `domain` behind a custom domain
 * (CloudFront signs requests to an IAM endpoint), `aws_iam` for
 * `url.authorizer: aws_iam` (any case), else `public`. Mirrors
 * `getWebAppAuthType` in `compilers/endpoint.js`; validation rejects an authorizer
 * on a web app with a domain.
 */
const urlKindOf = (webApp, behindDomain) => {
  if (behindDomain) return 'domain'
  const authorizer = webApp.url?.authorizer
  return typeof authorizer === 'string' &&
    authorizer.toLowerCase() === 'aws_iam'
    ? 'aws_iam'
    : 'public'
}

/**
 * The enabled `provider.domain(s)` entries with `webApp`, as the domains
 * plugin and the web-app domain validator select them.
 */
const webAppDomainEntriesOf = (provider) =>
  listDomainEntries(isObj(provider) ? provider : {})
    .map(({ config }) => config)
    .filter((entry) => isObj(entry) && entry.webApp != null)
    .filter((entry) => !isFalse(entry.enabled))

/**
 * Runner-facing entry: takes the full service config and returns a spreadable
 * details fragment — `{ webApps: <block> }` when the service defines web apps,
 * `{}` otherwise.
 *
 * @param {object} config - the service configuration
 * @param {string} [serviceDir] - the directory web app entries are relative
 *   to; without it, `bundled` and `python.installer` are omitted
 * @returns {{ webApps?: object }}
 */
export const buildWebAppsAnalytics = (config, serviceDir) => {
  try {
    const webApps = config?.webApps
    if (!isObj(webApps)) return {}
    const names = Object.keys(webApps)
    if (names.length === 0) return {}

    const domainEntries = webAppDomainEntriesOf(config.provider)
    const namesBehindDomains = new Set(
      domainEntries.map((entry) => entry.webApp),
    )

    const entryKinds = { ts: 0, js: 0, py: 0 }
    const url = { public: 0, aws_iam: 0, domain: 0 }
    const explicit = Object.fromEntries(
      Object.keys(EXPLICIT_KNOBS).map((knob) => [knob, 0]),
    )
    let bundled = 0
    const pythonSettings = pythonInstallSettingsOf(config.custom)
    const python = {
      installer: Object.fromEntries(PYTHON_INSTALLERS.map((kind) => [kind, 0])),
      module: 0,
    }
    const elasticIp = { count: 0, dualStack: 0 }
    const providerDualStack =
      isObj(config.provider?.vpc) &&
      config.provider.vpc.ipv6AllowedForDualStack === true

    // Malformed entries count toward `count` (they exist in config) but
    // contribute nothing else.
    for (const name of names) {
      const webApp = webApps[name]
      if (!isObj(webApp)) continue

      const isPython = getWebAppLanguage(webApp) === 'python'
      if (typeof webApp.entry === 'string') {
        entryKinds[
          isPython ? 'py' : isTypeScriptFile(webApp.entry) ? 'ts' : 'js'
        ] += 1
      }
      if (isPython) {
        if (webApp.module != null) python.module += 1
        if (typeof serviceDir === 'string') {
          try {
            python.installer[
              pythonInstallerOf(webApp, serviceDir, pythonSettings)
            ] += 1
          } catch {
            // An unreadable pyproject.toml: packaging reports it; leave this
            // web app out of the installer counts only.
          }
        }
      }
      if (
        typeof serviceDir === 'string' &&
        Esbuild.WillEsBuildWebApp(config, serviceDir, webApp)
      ) {
        bundled += 1
      }
      url[urlKindOf(webApp, namesBehindDomains.has(name))] += 1
      for (const [knob, read] of Object.entries(EXPLICIT_KNOBS)) {
        if (read(webApp) != null) explicit[knob] += 1
      }
      // Only a web app's own vpc takes elasticIp; its connector is
      // dual-stack by its own setting or, without one, provider.vpc's
      if (isObj(webApp.vpc) && webApp.vpc.elasticIp === true) {
        elasticIp.count += 1
        const dualStack =
          webApp.vpc.ipv6AllowedForDualStack ?? providerDualStack
        if (dualStack === true) elasticIp.dualStack += 1
      }
    }

    const block = { count: names.length }
    const add = (key, value) => {
      if (value !== undefined) block[key] = value
    }
    add('entryKinds', positiveCounts(entryKinds))
    add('bundled', bundled > 0 ? bundled : undefined)
    add('url', positiveCounts(url))
    add('explicit', positiveCounts(explicit))
    const pythonBlock = {}
    const installer = positiveCounts(python.installer)
    if (installer) pythonBlock.installer = installer
    if (python.module > 0) pythonBlock.module = python.module
    add('python', Object.keys(pythonBlock).length > 0 ? pythonBlock : undefined)
    add('elasticIp', positiveCounts(elasticIp))
    add(
      'domains',
      positiveCounts({
        entries: domainEntries.length,
        withCertificateArn: domainEntries.filter(
          (entry) => entry.certificateArn != null,
        ).length,
      }),
    )
    return { webApps: block }
  } catch {
    // Last-resort guard: analytics must never throw into the CLI run.
    return {}
  }
}
