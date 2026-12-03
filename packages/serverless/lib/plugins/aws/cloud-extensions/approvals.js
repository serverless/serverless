// Reads the capabilities an extension requires, for an entry whose `approve`
// is omitted: the Framework then approves the required top-level capabilities
// of the newest release matching `version`, or of the latest release when
// `version` is omitted. For an entry that lists `approve`, checks that a
// release matches its `version`: the template needs nothing from that read,
// so only its two answers about the configuration stop the deploy.

import { ServerlessError } from '@serverless/util'
import semver from 'semver'

const request = (provider, method, params) =>
  provider.request('CloudExtensions', method, params, { sdkVersion: 3 })

const isResourceNotFound = (error) =>
  error?.providerError?.code === 'ResourceNotFoundException'

const noReleaseError = (extensionId, version, configPath) =>
  new ServerlessError(
    version == null
      ? `Cloud Extensions lists no release of ${extensionId}. List the capabilities in ${configPath}.approve.`
      : `Cloud Extensions lists no release of ${extensionId} that matches version ${version}. Set ${configPath}.version to a released version or a range that includes one.`,
    'CLOUD_EXTENSIONS_NO_MATCHING_RELEASE',
    { stack: false },
  )

// The answers about the configuration, as opposed to the read itself
const CONFIGURATION_ERROR_CODES = new Set([
  'CLOUD_EXTENSIONS_NO_MATCHING_RELEASE',
  'CLOUD_EXTENSIONS_UNKNOWN_EXTENSION',
])

const unknownExtensionError = (extensionId, region, configPath) =>
  new ServerlessError(
    `Cloud Extensions lists no extension ${extensionId} in ${region}. Check the extension ID in ${configPath}: "aws cloudextensions list-extensions" lists the available ones.`,
    'CLOUD_EXTENSIONS_UNKNOWN_EXTENSION',
    { stack: false },
  )

/**
 * @param {object} provider - the AWS provider plugin
 * @returns {{
 *   getRequiredApprovals: (extensionId: string, version?: string, configPath?: string) => Promise<string[]>,
 *   checkVersion: (extensionId: string, version?: string, configPath?: string) => Promise<void>,
 * }}
 *   `getRequiredApprovals` resolves to the sorted ids of the required
 *   capabilities; `checkVersion` resolves when a release matches or the
 *   releases can't be read. Both read each extension and version once per
 *   resolver and stop when no release matches or the extension doesn't
 *   exist; `getRequiredApprovals` also stops on any other error.
 *   `configPath` is the extension's place in serverless.yml, which messages
 *   name (`functions.billing.cloudExtensions['aws:secretsmanager']`);
 *   `cloudExtensions['<id>']` by default.
 */
export const createApprovalsResolver = (provider) => {
  const releases = new Map()
  const approvals = new Map()

  const listVersions = async (extensionId, version) => {
    const versions = []
    let nextToken
    do {
      const page = await request(provider, 'listExtensionVersions', {
        identifier: extensionId,
        ...(version == null ? {} : { versionSelector: version }),
        ...(nextToken ? { nextToken } : {}),
      })
      for (const item of page.items || []) {
        if (semver.valid(item.version)) versions.push(item.version)
      }
      nextToken = page.nextToken
    } while (nextToken)
    return versions.sort(semver.rcompare)
  }

  // ListExtensionVersions answers both an unknown extension and a selector
  // no release matches with ResourceNotFoundException; GetExtension without
  // a version tells them apart. Any other answer keeps AWS's error.
  const readReleases = async (extensionId, version) => {
    try {
      return { versions: await listVersions(extensionId, version) }
    } catch (error) {
      if (!isResourceNotFound(error)) throw error
      try {
        await request(provider, 'getExtension', { identifier: extensionId })
      } catch (getError) {
        if (isResourceNotFound(getError)) return { unknown: true }
        throw error
      }
      return { versions: [] }
    }
  }

  // The releases matching the version, newest first; stops when there are
  // none, naming the caller's path
  const matchingReleases = async (extensionId, version, configPath) => {
    const key = JSON.stringify([extensionId, version ?? null])
    if (!releases.has(key)) {
      releases.set(key, readReleases(extensionId, version))
    }
    const { unknown, versions } = await releases.get(key)
    if (unknown) {
      throw unknownExtensionError(extensionId, provider.getRegion(), configPath)
    }
    if (!versions.length) throw noReleaseError(extensionId, version, configPath)
    return versions
  }

  const readRequiredApprovals = async (extensionId, newest) => {
    const extension = await request(provider, 'getExtension', {
      identifier: extensionId,
      extensionVersion: newest,
    })
    return (extension.configuration?.capabilities || [])
      .filter((capability) => capability.required === true)
      .map((capability) => capability.id)
      .sort()
  }

  const getRequiredApprovals = async (
    extensionId,
    version,
    configPath = `cloudExtensions['${extensionId}']`,
  ) => {
    const [newest] = await matchingReleases(extensionId, version, configPath)
    const key = JSON.stringify([extensionId, version ?? null])
    if (!approvals.has(key)) {
      approvals.set(key, readRequiredApprovals(extensionId, newest))
    }
    return [...(await approvals.get(key))]
  }

  // Stops only when no release matches or the extension doesn't exist. Any
  // other error, such as a refused or throttled read, skips the check:
  // CloudFormation checks the version itself.
  const checkVersion = async (
    extensionId,
    version,
    configPath = `cloudExtensions['${extensionId}']`,
  ) => {
    try {
      await matchingReleases(extensionId, version, configPath)
    } catch (error) {
      if (CONFIGURATION_ERROR_CODES.has(error?.code)) throw error
    }
  }

  return { getRequiredApprovals, checkVersion }
}
