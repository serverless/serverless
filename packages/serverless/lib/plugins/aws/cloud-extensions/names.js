// Names and descriptions of the Cloud Extensions profiles the Framework
// creates. A profile name is unique per account and Region, 2-32 characters,
// matching ^[a-z][a-z0-9]+([_-][a-z0-9]+)*$.

import crypto from 'crypto'

const NAME_MAX_LENGTH = 32
const TRUNCATED_LENGTH = 25
const HASH_LENGTH = 6
const DESCRIPTION_MAX_LENGTH = 256

// The name pattern wants at least two characters before the first dash, and
// a service name may have one (`x-api`): such a first dash is dropped.
const normalize = (value) =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/^([a-z0-9])-/, '$1')

const md5Prefix = (value) =>
  crypto.createHash('md5').update(value).digest('hex').slice(0, HASH_LENGTH)

const truncate = (name, hashed) =>
  `${name.slice(0, TRUNCATED_LENGTH).replace(/-+$/, '')}-${md5Prefix(hashed)}`

/**
 * `<service>-<stage>` for the provider's set, `<service>-<stage>-<function>`
 * for any other set. Lowercased, each run of other characters replaced with a
 * dash, a dash after a one-character first part dropped; past 32
 * characters, the first 25 characters, a dash and the start of the full
 * name's md5 hash.
 *
 * @param {string} service
 * @param {string} stage
 * @param {string} [functionName] - the set's owner function
 * @returns {string}
 */
export const profileName = (service, stage, functionName) => {
  const parts = [service, stage]
  if (functionName !== undefined) parts.push(functionName)
  const name = normalize(parts.join('-'))
  if (name.length <= NAME_MAX_LENGTH) return name
  return truncate(name, name)
}

/**
 * The name of a profile whose `profileName` another profile of the service
 * already has: the first 25 characters of the normalized name, a dash and the
 * start of the md5 hash of the owner function's name as written.
 *
 * @param {string} service
 * @param {string} stage
 * @param {string} functionName - the set's owner function
 * @returns {string}
 */
export const clashingProfileName = (service, stage, functionName) =>
  truncate(normalize(`${service}-${stage}-${functionName}`), functionName)

/**
 * `Managed by Serverless Framework for <service>-<stage>: <fn1>, <fn2>, …`;
 * past 256 characters, cut at a whole function name and ended with
 * `, and <n> more`.
 *
 * @param {string} service
 * @param {string} stage
 * @param {string[]} functions - the functions using the profile, in order
 * @returns {string}
 */
export const profileDescription = (service, stage, functions) => {
  const prefix = `Managed by Serverless Framework for ${service}-${stage}: `
  const full = `${prefix}${functions.join(', ')}`
  if (full.length <= DESCRIPTION_MAX_LENGTH) return full

  for (let listed = functions.length - 1; listed > 0; listed--) {
    const description = `${prefix}${functions
      .slice(0, listed)
      .join(', ')}, and ${functions.length - listed} more`
    if (description.length <= DESCRIPTION_MAX_LENGTH) return description
  }
  // Not even one function name fits beside the prefix
  return `${prefix}${functions.length} functions`.slice(
    0,
    DESCRIPTION_MAX_LENGTH,
  )
}
