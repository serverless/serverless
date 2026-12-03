// The trust policy of each extension role the Framework creates, built once
// function names and roles are final, after resource overrides, so a
// FunctionName or Role set in resources.extensions counts.
//
// The runtime assumes an entry's role for the function it runs in, so the
// role trusts any principal of the account whose call comes from one of the
// profile's functions, in the first of three shapes that fits IAM's limit:
//
// - 'functions': lambda:SourceFunctionArn lists each function's ARN.
// - 'roles': any function of the account and Region, run by one of the
//   functions' roles, listed exactly in aws:PrincipalArn.
// - 'rolePattern': as 'roles', with the roles the Framework names
//   `<service>-<stage>-…` collapsed into one pattern per path.

import { ServerlessError } from '@serverless/util'

/** IAM's limit for a trust policy, in characters without whitespace. */
export const TRUST_POLICY_LIMIT = 2048

// The longest role or function name, and the longest role path, counted for
// a name or path only known at deploy
const UNKNOWN_NAME = 'x'.repeat(64)
const UNKNOWN_PATH = `/${'x'.repeat(510)}/`
const SHARED_ROLE_LOGICAL_ID = 'IamRoleLambdaExecution'
const PSEUDO_PARAMETERS = {
  'AWS::Region': 'region',
  'AWS::AccountId': 'accountId',
  'AWS::Partition': 'partition',
}
const FUNCTION_ARN_SUB =
  'arn:${AWS::Partition}:lambda:${AWS::Region}:${AWS::AccountId}:function:${Name}'

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

/**
 * A value as the policy writes it (`value`) and as IAM counts it once
 * deployed (`measure`: the concrete text, with a name only known at deploy
 * counted at 64 characters).
 *
 * The account, partition and Region are written as pseudo parameters, so a
 * package deployed with other credentials trusts its own account.
 *
 * @typedef {{ value: string|object, measure: string }} Arn
 */

// Pieces of an Fn::Sub string: text, escaped as Fn::Sub reads it, and the
// pseudo parameters, with the values they take for measuring
const text = (value) => ({
  sub: value.replaceAll('${', '${!'),
  concrete: value,
})
const pseudo = (name, context) => ({
  sub: `\${${name}}`,
  concrete: context[PSEUDO_PARAMETERS[name]],
})
const substituted = (pieces) => ({
  value: { 'Fn::Sub': pieces.map(({ sub }) => sub).join('') },
  measure: pieces.map(({ concrete }) => concrete).join(''),
})

const lambdaArnPieces = (context) => [
  text('arn:'),
  pseudo('AWS::Partition', context),
  text(':lambda:'),
  pseudo('AWS::Region', context),
  text(':'),
  pseudo('AWS::AccountId', context),
  text(':function:'),
]

const roleArnPieces = (context) => [
  text('arn:'),
  pseudo('AWS::Partition', context),
  text(':iam::'),
  pseudo('AWS::AccountId', context),
  text(':role'),
]

const concrete = (pieces) => pieces.map((piece) => piece.concrete).join('')

// A role name: a string, or an Fn::Join of strings and the Region, account
// and partition, as Fn::Sub pieces. null when only known at deploy.
const namePieces = (name, context) => {
  if (typeof name === 'string') return [text(name)]
  const join = isPlainObject(name) ? name['Fn::Join'] : undefined
  if (
    !Array.isArray(join) ||
    join.length !== 2 ||
    typeof join[0] !== 'string' ||
    !Array.isArray(join[1])
  ) {
    return null
  }
  const parts = join[1].map((part) => {
    if (typeof part === 'string') return text(part)
    const ref = isPlainObject(part) ? part.Ref : undefined
    return PSEUDO_PARAMETERS[ref] ? pseudo(ref, context) : null
  })
  if (parts.includes(null)) return null
  return parts.flatMap((part, i) => (i === 0 ? [part] : [text(join[0]), part]))
}

const SUB_VARIABLE = /\$\{(!?)([^}]*)\}/g

// The names an intrinsic refers to, logical IDs and parameters alike: Ref,
// Fn::GetAtt and the variables of Fn::Sub
const references = (value, found = new Set()) => {
  if (Array.isArray(value)) {
    for (const item of value) references(item, found)
    return found
  }
  if (!isPlainObject(value)) return found
  for (const [key, item] of Object.entries(value)) {
    if (key === 'Ref' && typeof item === 'string') found.add(item)
    else if (key === 'Fn::GetAtt') found.add(getAttTarget(value))
    else if (key === 'Fn::Sub') {
      const [string, variables] = Array.isArray(item) ? item : [item, {}]
      if (typeof string === 'string') {
        for (const [, literal, name] of string.matchAll(SUB_VARIABLE)) {
          if (literal) continue
          if (isPlainObject(variables) && Object.hasOwn(variables, name)) {
            continue
          }
          found.add(name.split('.')[0])
        }
      }
      references(variables, found)
    } else references(item, found)
  }
  return found
}

const functionArn = (resource, { template, context }) => {
  const name = resource.Properties?.FunctionName
  if (typeof name === 'string') {
    return substituted([...lambdaArnPieces(context), text(name)])
  }
  // Named by CloudFormation: its ARN can't be listed
  if (name === undefined || name === null) return null
  // A name from another resource isn't listed either: the extension role
  // would depend on that resource, which may itself depend on the role, as
  // an attached function does through the profile's entries
  for (const id of references(name)) {
    if (template.Resources[id]) return null
  }
  return {
    value: { 'Fn::Sub': [FUNCTION_ARN_SUB, { Name: name }] },
    measure: `${concrete(lambdaArnPieces(context))}${UNKNOWN_NAME}`,
  }
}

const getAttTarget = (role) => {
  const getAtt = role['Fn::GetAtt']
  if (Array.isArray(getAtt)) return getAtt[0]
  if (typeof getAtt === 'string') return getAtt.split('.')[0]
  return null
}

// The text an Fn::Sub string of text and pseudo parameters deploys as; null
// when it has other variables
const subMeasure = (value, context) => {
  const string = isPlainObject(value) ? value['Fn::Sub'] : undefined
  if (typeof string !== 'string' || Object.keys(value).length !== 1) {
    return null
  }
  let known = true
  const measure = string.replace(SUB_VARIABLE, (match, literal, name) => {
    if (literal) return `\${${name}}`
    if (PSEUDO_PARAMETERS[name]) return context[PSEUDO_PARAMETERS[name]]
    known = false
    return match
  })
  return known ? measure : null
}

/**
 * The ARN of a function's role as `Properties.Role` gives it.
 *
 * @returns {Arn & { pattern?: Arn }} with `pattern`, the shape-3 pattern for
 *   a role the Framework generates and names `<service>-<stage>-…`
 */
const roleArn = (role, { template, generatedRoles, context }) => {
  if (role === undefined || role === null) {
    throw new ServerlessError(
      'A function to trust has no role.',
      'CLOUD_EXTENSIONS_INTERNAL_ERROR',
      { stack: false },
    )
  }
  if (typeof role === 'string' && role.startsWith('arn:')) {
    return { value: role, measure: role }
  }
  const logicalId =
    typeof role === 'string'
      ? role
      : isPlainObject(role)
        ? getAttTarget(role)
        : null
  const unknown = (path) =>
    `${concrete(roleArnPieces(context))}${path}${UNKNOWN_NAME}`
  // Fn::ImportValue, Fn::Sub and other intrinsics, as written; a Sub of text
  // and pseudo parameters counted as it deploys
  if (!logicalId) {
    return { value: role, measure: subMeasure(role, context) ?? unknown('/') }
  }

  const resource = template.Resources[logicalId]
  const properties =
    resource?.Type === 'AWS::IAM::Role' ? (resource.Properties ?? {}) : null
  const path = properties?.Path ?? '/'
  const name = properties ? namePieces(properties.RoleName, context) : null
  if (name === null || typeof path !== 'string') {
    return {
      value: { 'Fn::GetAtt': [logicalId, 'Arn'] },
      measure: unknown(typeof path === 'string' ? path : UNKNOWN_PATH),
    }
  }

  const arn = substituted([...roleArnPieces(context), text(path), ...name])
  const prefix = `${context.service}-${context.stage}-`
  return generatedRoles.has(logicalId) && concrete(name).startsWith(prefix)
    ? {
        ...arn,
        pattern: substituted([
          ...roleArnPieces(context),
          text(path),
          text(`${prefix}*`),
        ]),
      }
    : arn
}

const policy = (accountId, arnLike) => ({
  Version: '2012-10-17',
  Statement: [
    {
      Effect: 'Allow',
      Principal: { AWS: '*' },
      Action: 'sts:AssumeRole',
      Condition: {
        StringEquals: { 'aws:PrincipalAccount': accountId },
        ArnLike: arnLike,
      },
    },
  ],
})

// Distinct by what the policy writes, in order
const distinct = (arns) => {
  const seen = new Map()
  for (const arn of arns) {
    const key = JSON.stringify(arn.value)
    if (!seen.has(key)) seen.set(key, arn)
  }
  return [...seen.values()]
}

const fits = (document) => JSON.stringify(document).length <= TRUST_POLICY_LIMIT

/**
 * The trust policy of one extension role: the first shape whose policy,
 * counted as IAM does, fits.
 *
 * @param {object} options
 * @param {string} options.partition - for measuring; the policy writes
 *   AWS::Partition, AWS::Region and AWS::AccountId
 * @param {string} options.region - for measuring
 * @param {string} options.accountId - for measuring
 * @param {Array<{ name: string, arn: Arn|null, role: Arn & { pattern?: string } }>} options.functions -
 *   each function of the profile: its ARN (null when CloudFormation names
 *   it) and its role's ARN
 * @param {string} options.extensionId - for the error
 * @param {string} options.profileName - for the error
 * @returns {{ shape: 'functions' | 'roles' | 'rolePattern', document: object }}
 * @throws when even the role pattern lists too many custom roles
 */
export const buildTrustPolicy = ({
  partition,
  region,
  accountId,
  functions,
  extensionId,
  profileName,
}) => {
  const context = { partition, region, accountId }
  const account = { value: { Ref: 'AWS::AccountId' }, measure: accountId }
  // Both renderings of a shape: as written and as counted
  const shape = (arnLike) => ({
    document: policy(
      account.value,
      arnLike((arn) => arn.value),
    ),
    measured: policy(
      account.measure,
      arnLike((arn) => arn.measure),
    ),
  })

  if (functions.every(({ arn }) => arn !== null)) {
    const arns = distinct(functions.map(({ arn }) => arn))
    const { document, measured } = shape((side) => ({
      'lambda:SourceFunctionArn': arns.map(side),
    }))
    if (fits(measured)) return { shape: 'functions', document }
  }

  const anyFunction = substituted([...lambdaArnPieces(context), text('*')])
  const roles = distinct(functions.map(({ role }) => role))
  const byRole = (arns) =>
    shape((side) => ({
      'lambda:SourceFunctionArn': side(anyFunction),
      'aws:PrincipalArn': arns.map(side),
    }))

  const exactly = byRole(roles)
  if (fits(exactly.measured)) {
    return { shape: 'roles', document: exactly.document }
  }

  const collapsed = distinct(roles.map((role) => role.pattern ?? role))
  const withPattern = byRole(collapsed)
  if (fits(withPattern.measured)) {
    return { shape: 'rolePattern', document: withPattern.document }
  }

  const customRoles = roles.filter((role) => !role.pattern)
  const customKeys = new Set(
    customRoles.map((role) => JSON.stringify(role.value)),
  )
  const names = functions
    .filter(({ role }) => customKeys.has(JSON.stringify(role.value)))
    .map(({ name }) => name)
  throw new ServerlessError(
    `The role for cloudExtensions['${extensionId}'] on profile ${profileName} must trust ${customRoles.length} different custom roles, more than an IAM trust policy holds. For functions ${names.join(', ')}: remove role to use the Framework's role, let them share one role, or move some to another profile.`,
    'CLOUD_EXTENSIONS_TOO_MANY_ROLES',
    { stack: false },
  )
}

// Whether resource `fromId` depends on resource `targetId` in the template,
// through Ref, Fn::GetAtt, Fn::Sub or DependsOn
const dependsOn = (template, fromId, targetId) => {
  const seen = new Set()
  const pending = [fromId]
  while (pending.length > 0) {
    const id = pending.pop()
    if (id === targetId) return true
    if (seen.has(id)) continue
    seen.add(id)
    const resource = template.Resources[id]
    if (!resource) continue
    const next = references(resource.Properties)
    if (resource.DependsOn)
      for (const d of [].concat(resource.DependsOn)) next.add(d)
    pending.push(...next)
  }
  return false
}

/**
 * Stops when a role shape names a role through an intrinsic, such as
 * Fn::GetAtt or Fn::Sub, and that role depends on the extension role, for
 * example through a policy that names an attached function: the extension
 * role would then depend on itself.
 */
const checkRoleCycle = (
  template,
  logicalId,
  functions,
  { extensionId, profileName },
) => {
  const cyclic = new Map()
  for (const { name, role } of functions) {
    // Fn::GetAtt, or a Ref or variable in another intrinsic such as Fn::Sub
    for (const roleId of references(role.value)) {
      if (!template.Resources[roleId]) continue
      if (!dependsOn(template, roleId, logicalId)) continue
      cyclic.set(roleId, [...(cyclic.get(roleId) ?? []), name])
    }
  }
  if (cyclic.size === 0) return
  const [[roleId, names]] = cyclic
  throw new ServerlessError(
    `The role for cloudExtensions['${extensionId}'] on profile ${profileName} must trust role ${roleId} of functions ${names.join(', ')}, but ${roleId} depends on that profile, a dependency cycle CloudFormation doesn't deploy. Set RoleName on ${roleId}, so the trust policy names the role without depending on it.`,
    'CLOUD_EXTENSIONS_TRUST_CYCLE',
    { stack: false },
  )
}

const isPlaceholder = (document, placeholder) =>
  document === placeholder &&
  document.Version === '2012-10-17' &&
  Array.isArray(document.Statement) &&
  document.Statement.length === 0 &&
  Object.keys(document).length === 2

/**
 * Writes the trust policy of each extension role compile.js created, from
 * the final template, changing it in place. A role whose trust no longer is
 * its placeholder (set in resources) keeps it.
 *
 * @param {object} template - the compiled CloudFormation template, after
 *   resource overrides
 * @param {Array<{ logicalId: string, profile: { name: string, functions: string[] }, extensionId: string, placeholder: object }>} roles -
 *   from compileCloudExtensions
 * @param {object} context
 * @param {string} context.partition
 * @param {string} context.region
 * @param {string} context.accountId
 * @param {string} context.service
 * @param {string} context.stage
 * @param {object} context.naming - the provider's naming
 * @returns {Array<{ logicalId: string, shape: string }>} the roles written
 */
export const applyTrust = (template, roles, context) => {
  const { naming } = context
  const written = []
  for (const { logicalId, profile, extensionId, placeholder } of roles) {
    const properties = template.Resources[logicalId]?.Properties
    if (!properties) continue
    if (!isPlaceholder(properties.AssumeRolePolicyDocument, placeholder)) {
      continue
    }

    const generatedRoles = new Set([
      SHARED_ROLE_LOGICAL_ID,
      ...profile.functions.map(
        (name) =>
          `${naming.getNormalizedFunctionName(name)}${SHARED_ROLE_LOGICAL_ID}`,
      ),
    ])
    const functions = []
    for (const name of profile.functions) {
      const resource = template.Resources[naming.getLambdaLogicalId(name)]
      if (!resource) continue
      functions.push({
        name,
        arn: functionArn(resource, { template, context }),
        role: roleArn(resource.Properties?.Role, {
          template,
          generatedRoles,
          context,
        }),
      })
    }
    if (functions.length === 0) {
      throw new ServerlessError(
        `No function to trust was found for ${logicalId}.`,
        'CLOUD_EXTENSIONS_INTERNAL_ERROR',
        { stack: false },
      )
    }

    const { shape, document } = buildTrustPolicy({
      partition: context.partition,
      region: context.region,
      accountId: context.accountId,
      functions,
      extensionId,
      profileName: profile.name,
    })
    if (shape !== 'functions') {
      checkRoleCycle(template, logicalId, functions, {
        extensionId,
        profileName: profile.name,
      })
    }
    properties.AssumeRolePolicyDocument = document
    written.push({ logicalId, shape })
  }
  return written
}
