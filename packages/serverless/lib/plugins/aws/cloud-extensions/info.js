// The `cloud extensions` section of `serverless info`: for each profile the
// stack created and each existing profile a function attaches, the version
// each extension runs and the newest release. Reading never throws: a profile
// that can't be read gets a line saying so.

const PROFILE_TYPE = 'AWS::CloudExtensions::Profile'

// The stack's physical ID of a profile is its ARN; ListProfileEntries takes
// its name or id, the ARN's last segment
const profileIdOf = (physicalId) =>
  /:profiles\/([^/]+)$/.exec(physicalId)?.[1] ?? physicalId

// The AWS error code (AccessDeniedException), which provider.request keeps
// in providerError
const errorCodeOf = (error) =>
  error?.providerError?.code || error?.name || 'Error'

// The profiles in the stack, as { logicalId, id }, in stack order
const listStackProfiles = async (provider) => {
  const profiles = []
  let NextToken
  do {
    const page = await provider.request(
      'CloudFormation',
      'listStackResources',
      {
        StackName: provider.naming.getStackName(),
        ...(NextToken ? { NextToken } : {}),
      },
    )
    for (const resource of page?.StackResourceSummaries ?? []) {
      if (resource.ResourceType !== PROFILE_TYPE) continue
      if (!resource.PhysicalResourceId) continue
      profiles.push({
        logicalId: resource.LogicalResourceId,
        id: profileIdOf(resource.PhysicalResourceId),
      })
    }
    NextToken = page?.NextToken
  } while (NextToken)
  return profiles
}

const listProfileEntries = async (provider, profileIdentifier) => {
  const entries = []
  let nextToken
  do {
    const page = await provider.request(
      'CloudExtensions',
      'listProfileEntries',
      { profileIdentifier, ...(nextToken ? { nextToken } : {}) },
      { sdkVersion: 3 },
    )
    entries.push(...(page?.items ?? []))
    nextToken = page?.nextToken
  } while (nextToken)
  return entries
}

// `<profile>: <extensionId> <resolvedVersion> (latest <latestVersion>)`,
// the latest part only when it differs
const formatEntry = (label, { extensionId, resolvedVersion, latestVersion }) =>
  [
    `${label}: ${extensionId}`,
    resolvedVersion,
    latestVersion && latestVersion !== resolvedVersion
      ? `(latest ${latestVersion})`
      : undefined,
  ]
    .filter(Boolean)
    .join(' ')

const byExtensionId = (a, b) =>
  (a.extensionId > b.extensionId) - (a.extensionId < b.extensionId)

/**
 * The lines of one profile, its entries sorted by extension ID, and the
 * names and id it is known by. A profile is named by its entries' profile
 * name, the name it has in AWS; else by its label, else by its identifier.
 * The label is the name the plan gives it, which a profile deployed before
 * a rename still lacks.
 *
 * @returns {Promise<{ lines: string[], names: string[] }>}
 */
const readProfileLines = async (provider, { label, identifier }) => {
  try {
    const entries = await listProfileEntries(provider, identifier)
    const deployedName = entries[0]?.profileName
    const shownLabel = deployedName ?? label ?? identifier
    return {
      lines: [...entries]
        .sort(byExtensionId)
        .map((entry) => formatEntry(shownLabel, entry)),
      names: [deployedName ?? label, identifier],
    }
  } catch (error) {
    return {
      lines: [`${label ?? identifier}: not readable (${errorCodeOf(error)})`],
      names: [label, identifier],
    }
  }
}

/**
 * Reads the lines of the `cloud extensions` section: the stack's profiles in
 * the order of the plan (those the plan no longer has after them), then the
 * attached profiles. Intrinsic attached profiles are skipped, and so are
 * those the stack holds, attached by name or id. When the stack can't be
 * read, only the attached profiles are read.
 *
 * @param {object} options
 * @param {object} options.provider - the AWS provider plugin
 * @param {import('./resolve.js').ProfilePlan[]} options.profiles
 * @param {Map<string, import('./resolve.js').Attachment>} options.attachments
 * @returns {Promise<string[]>} no lines when there is no profile to read
 */
export const readCloudExtensionsInfo = async ({
  provider,
  profiles,
  attachments,
}) => {
  const planned = profiles.map((profile) => [
    provider.naming.getCloudExtensionsProfileLogicalId(profile.ownerFunction),
    profile.name,
  ])
  const nameByLogicalId = new Map(planned)
  const planOrder = (logicalId) => {
    const index = planned.findIndex(([plannedId]) => plannedId === logicalId)
    return index === -1 ? planned.length : index
  }

  let stackProfiles = []
  try {
    stackProfiles = await listStackProfiles(provider)
  } catch {
    // The attached profiles are still read
  }
  const created = stackProfiles
    .sort((a, b) => planOrder(a.logicalId) - planOrder(b.logicalId))
    .map(({ logicalId, id }) => ({
      label: nameByLogicalId.get(logicalId),
      identifier: id,
    }))

  const createdRead = await Promise.all(
    created.map((profile) => readProfileLines(provider, profile)),
  )
  const shown = new Set(createdRead.flatMap(({ names }) => names))

  const attached = [
    ...new Set(
      [...attachments.values()]
        .filter(
          (attachment) =>
            attachment.mode === 'attached' &&
            typeof attachment.profileName === 'string' &&
            !shown.has(attachment.profileName),
        )
        .map((attachment) => attachment.profileName),
    ),
  ].map((name) => ({ label: name, identifier: name }))
  const attachedRead = await Promise.all(
    attached.map((profile) => readProfileLines(provider, profile)),
  )

  return [...createdRead, ...attachedRead].flatMap(({ lines }) => lines)
}
