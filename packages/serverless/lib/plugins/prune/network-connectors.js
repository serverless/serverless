/**
 * Network connector version pruning for web apps and sandboxes.
 *
 * Every update of an `AWS::Lambda::NetworkConnector` publishes a new version,
 * and Lambda keeps every earlier version, with its network interfaces and any
 * Elastic IP addresses (billed), until that version is deleted. CloudFormation
 * deletes versions only with the whole connector. Unlike a function version,
 * an old connector version has no use once nothing runs on it: new web app
 * revisions pin the latest version, and new MicroVMs start on it.
 *
 * Deleting a version that something still uses cuts that compute's outbound
 * traffic at once (a web app revision answers 502; a MicroVM keeps running
 * with no egress), so the keep rules are the safety line, and any doubt keeps
 * the version: a failed check throws, and the caller deletes nothing.
 */

const SDK = { sdkVersion: 3 }

export const CONNECTOR_PRUNE_PERMISSIONS =
  'lambda:GetNetworkConnector, lambda:ListNetworkConnectorVersions, lambda:DeleteNetworkConnector, lambda:ListWebFunctionRevisions, lambda:GetWebFunctionRevision, lambda:ListMicrovms and lambda:GetMicrovm'

// Versions that are on their way out already
const GONE_STATES = new Set(['DELETING'])

// Versions still being created: the deploy that creates them may not be done
const CREATING_STATES = new Set(['PENDING'])

// Versions that never became active, so nothing started on them
const NEVER_ACTIVE_STATES = new Set(['FAILED'])

// MicroVMs that no longer run or resume; any other state may use a version
const ENDED_MICROVM_STATES = new Set(['TERMINATED'])

// A version can take several minutes to become active after its update
// starts, and a MicroVM started with the unqualified ARN meanwhile runs on the
// version before it. Versions modified within this window before a MicroVM
// started count as possibly the one it runs on.
const VERSION_ACTIVATION_WINDOW_MS = 15 * 60 * 1000

/**
 * The connector ID and version in a connector ARN.
 *
 * @param {string} [arn]
 * @returns {{ id: string, version?: number } | undefined}
 */
export function parseConnectorArn(arn) {
  const match = /:network-connector:([^:]+)(?::(\d+))?$/.exec(arn ?? '')
  if (!match) return undefined
  return {
    id: match[1],
    ...(match[2] !== undefined && { version: Number(match[2]) }),
  }
}

/**
 * Pick the versions of one connector to delete.
 *
 * Never the latest version. Versions already being deleted are skipped,
 * versions still being created and versions in `keep` are retained; every
 * other version is a candidate, failed ones included (a failed version can
 * still hold billed addresses).
 *
 * @param {object} params
 * @param {Array<{ Version: number, State: string }>} params.versions
 * @param {number} params.latestVersion
 * @param {Map<number, string>} params.keep - version → why it is in use
 * @returns {{ candidates: number[], retained: Array<{ version: number,
 *   reason: string }> }}
 */
export function selectConnectorVersionsToDelete({
  versions,
  latestVersion,
  keep,
}) {
  const candidates = []
  const retained = []
  for (const { Version: version, State: state } of [...versions].sort(
    (a, b) => a.Version - b.Version,
  )) {
    if (version === latestVersion || version > latestVersion) continue
    if (GONE_STATES.has(state)) continue
    if (CREATING_STATES.has(state)) {
      retained.push({ version, reason: 'still being created' })
      continue
    }
    if (keep.has(version)) {
      retained.push({ version, reason: keep.get(version) })
      continue
    }
    candidates.push(version)
  }
  return { candidates, retained }
}

async function listPages(fetchPage, itemsOf, nextOf) {
  const items = []
  let token
  do {
    const page = await fetchPage(token)
    items.push(...(itemsOf(page) || []))
    token = nextOf(page)
  } while (token)
  return items
}

/**
 * The connector's latest version and every version Lambda lists.
 *
 * @param {object} provider
 * @param {string} connectorArn - unqualified
 * @returns {Promise<{ latestVersion: number, versions: Array<object> }>}
 */
export async function describeConnectorVersions(provider, connectorArn) {
  const [connector, versions] = await Promise.all([
    provider.request(
      'LambdaCore',
      'getNetworkConnector',
      { Identifier: connectorArn },
      SDK,
    ),
    listPages(
      (Marker) =>
        provider.request(
          'LambdaCore',
          'listNetworkConnectorVersions',
          { Identifier: connectorArn, ...(Marker && { Marker }) },
          SDK,
        ),
      (page) => page?.NetworkConnectorVersions,
      (page) => page?.NextMarker,
    ),
  ])
  const latestVersion = connector?.LatestVersion
  // The highest listed version may be one that failed: never guess
  if (!Number.isInteger(latestVersion)) {
    throw new Error(
      `Lambda did not report the latest version of ${connectorArn}.`,
    )
  }
  return { latestVersion, versions }
}

const isNotFound = (error) =>
  error?.providerError?.code === 'ResourceNotFoundException' ||
  error?.name === 'ResourceNotFoundException' ||
  error?.code === 'ResourceNotFoundException'

/**
 * The connector versions that existing revisions of these web apps pin. Every
 * revision Lambda still has counts, not only the one the stack serves, so a
 * revision kept for rollback or traffic shifting keeps its version too.
 *
 * @param {object} provider
 * @param {string} connectorId
 * @param {Array<{ name: string, functionName: string }>} webApps
 * @returns {Promise<Map<number, string>>}
 */
export async function listWebAppPinnedVersions(provider, connectorId, webApps) {
  const keep = new Map()
  for (const { name, functionName } of webApps) {
    // Any error throws, so nothing is deleted. That includes a web function
    // that isn't found: a web app renamed or added since the last deploy may
    // still have revisions under its deployed name.
    const revisions = await listPages(
      (nextToken) =>
        provider.request(
          'LambdaWeb',
          'listWebFunctionRevisions',
          { functionName, ...(nextToken && { nextToken }) },
          SDK,
        ),
      (page) => page?.revisions,
      (page) => page?.nextToken,
    )
    for (const { revisionId } of revisions) {
      let revision
      try {
        revision = await provider.request(
          'LambdaWeb',
          'getWebFunctionRevision',
          { functionName, revisionId },
          SDK,
        )
      } catch (error) {
        if (isNotFound(error)) continue
        throw error
      }
      const pinned = parseConnectorArn(
        revision?.serviceConfig?.egressNetworkConnectorArn,
      )
      if (pinned?.id !== connectorId || pinned.version === undefined) continue
      if (!keep.has(pinned.version)) {
        keep.set(
          pinned.version,
          `revision ${revisionId} of web app ${name} uses it`,
        )
      }
    }
  }
  return keep
}

/**
 * The versions a MicroVM started with the connector's unqualified ARN may run
 * on: the version that was latest and active when it started, and every later
 * one. The version list says when each version was last modified, not when it
 * became active, so versions modified shortly before the start count too, and
 * a version that failed is never the one it started on.
 *
 * @param {Array<{ Version: number, LastModified?: Date|string }>} versions
 * @param {Date|string} startedAt
 * @returns {number[]}
 */
export function versionsPossiblyInUseSince(versions, startedAt) {
  const started = new Date(startedAt).getTime()
  const sorted = [...versions].sort((a, b) => a.Version - b.Version)
  // Without both timestamps nothing can be ruled out
  if (
    !Number.isFinite(started) ||
    sorted.some((v) => !Number.isFinite(new Date(v.LastModified).getTime()))
  ) {
    return sorted.map((v) => v.Version)
  }
  const cutoff = started - VERSION_ACTIVATION_WINDOW_MS
  const before = sorted.filter(
    (v) =>
      new Date(v.LastModified).getTime() <= cutoff &&
      !NEVER_ACTIVE_STATES.has(v.State),
  )
  const lastBefore = before[before.length - 1]
  return sorted
    .filter(
      (v) => v === lastBefore || new Date(v.LastModified).getTime() > cutoff,
    )
    .map((v) => v.Version)
}

/**
 * The connector versions that MicroVMs of a sandbox still use or can resume
 * on. MicroVMs don't report their connector version: `GetMicrovm` returns the
 * ARN each was started with, so a qualified ARN keeps exactly its version and
 * an unqualified one keeps every version that may have been latest when it
 * started.
 *
 * @param {object} provider
 * @param {object} params
 * @param {string} params.connectorId
 * @param {string} params.imageArn - the sandbox's image
 * @param {string} params.name - the sandbox
 * @param {Array<object>} params.versions - from describeConnectorVersions
 * @returns {Promise<Map<number, string>>}
 */
export async function listSandboxInUseVersions(
  provider,
  { connectorId, imageArn, name, versions },
) {
  const keep = new Map()
  const microvms = await listPages(
    (nextToken) =>
      provider.request(
        'LambdaMicrovms',
        'listMicrovms',
        { imageIdentifier: imageArn, ...(nextToken && { nextToken }) },
        SDK,
      ),
    (page) => page?.items,
    (page) => page?.nextToken,
  )
  for (const item of microvms) {
    if (ENDED_MICROVM_STATES.has(item.state)) continue
    let microvm
    try {
      microvm = await provider.request(
        'LambdaMicrovms',
        'getMicrovm',
        { microvmIdentifier: item.microvmId },
        SDK,
      )
    } catch (error) {
      // Terminated and gone since it was listed
      if (isNotFound(error)) continue
      throw error
    }
    const reason = `MicroVM ${item.microvmId} of sandbox ${name} may use it`
    for (const arn of microvm?.egressNetworkConnectors || []) {
      const connector = parseConnectorArn(arn)
      // A connector named without an ARN may be this one: keep every version
      if (!connector) {
        for (const { Version: version } of versions) {
          if (!keep.has(version)) keep.set(version, reason)
        }
        continue
      }
      if (connector.id !== connectorId) continue
      const inUse =
        connector.version !== undefined
          ? [connector.version]
          : versionsPossiblyInUseSince(
              versions,
              microvm.startedAt ?? item.startedAt,
            )
      for (const version of inUse) {
        if (!keep.has(version)) keep.set(version, reason)
      }
    }
  }
  return keep
}

/**
 * Delete one version by its qualified ARN, which releases its network
 * interfaces and addresses.
 *
 * @param {object} provider
 * @param {string} connectorArn - unqualified
 * @param {number} version
 */
export async function deleteConnectorVersion(provider, connectorArn, version) {
  await provider.request(
    'LambdaCore',
    'deleteNetworkConnector',
    { Identifier: `${connectorArn}:${version}` },
    SDK,
  )
}
