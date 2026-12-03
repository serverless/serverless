// JSON schema for `provider.cloudExtensions` and `functions.<name>.cloudExtensions`.
//
// Extension IDs sit directly under `cloudExtensions`. An ID always contains a
// colon (`aws:parameterstore`) and a Framework key never does, so the schema
// tells them apart by pattern. The only Framework key is `profile`, which
// attaches an existing profile and so excludes extension IDs beside it.
//
// Exported as a factory: `validateConfig` resolves `$ref`s by mutating the
// registered schema in place, so every Serverless instance gets its own copy.

// Cloud Extensions' own patterns (the AWS::CloudExtensions resource schemas)
const EXTENSION_ID_PATTERN = '^[a-z0-9]{3,16}:[a-z][a-z0-9]+([_-][a-z0-9]+)*$'
const PROFILE_NAME_PATTERN = '^[a-z][a-z0-9]+([_-][a-z0-9]+)*$'
const PROFILE_ID_PATTERN = '^[a-z0-9]{10,63}$'
// Cloud Extensions' version selector, as AWS validates it: a range (`1`,
// `1.x`, `1.x.x`, `1.*`, `1.2`, `1.2.x`) or an exact version (`1.2.3`). The
// major version is always a number: there is no selector for any version.
const VERSION_PATTERN =
  '^(0|[1-9]\\d{0,7})(\\.[xX*](\\.[xX*])?|\\.(0|[1-9]\\d{0,7})(\\.([xX*]|0|[1-9]\\d{0,7}))?)?$'

// `false`, or a value matching `schema`. Written as if/else rather than
// anyOf: the config schema handler reports an anyOf whose variants both fail
// as "unsupported configuration format", while the `else` branch reports the
// object's own errors (an unrecognized property, a pattern). No `type`
// keyword in `if`: validation coerces types in place, so `type: 'boolean'`
// would turn the string 'false' into an opt-out.
const falseOr = (schema) => ({
  if: { const: false },
  else: schema,
})

/**
 * @param {object} options
 * @param {'provider' | 'function'} options.level - where the key sits:
 *   `false` for the whole key or for one extension is only meaningful on a
 *   function, which inherits the provider's extensions
 * @param {object} options.entryIamSchema - the schema `getEntryIamSchema`
 *   (provider.js) returns; its `role` object is one shape of `iam.role`.
 *   Passed in, as provider.js imports this module.
 * @returns {object}
 */
const getCloudExtensionsSchema = ({ level, entryIamSchema }) => {
  const isFunctionLevel = level === 'function'

  const extensionSchema = {
    description: `One Cloud Extensions extension: the Framework creates a profile entry for it.`,
    type: 'object',
    properties: {
      version: {
        description: `Extension version selector: a range such as 1.x.x or 1.2.x follows new releases automatically, an exact version such as 1.2.3 pins it.
@default AWS's default for a new entry`,
        // No `type`: validation coerces types in place, and would turn the
        // number YAML reads from `version: 1.10` into '1.1'. The Framework
        // stops for a version that isn't a string; `pattern` checks strings.
        pattern: VERSION_PATTERN,
      },
      approve: {
        description: `Capabilities to approve, exactly as listed. When omitted, the Framework approves the extension's required capabilities.`,
        type: 'array',
        minItems: 1,
        maxItems: 100,
        items: { type: 'string' },
      },
      settings: {
        description: `Extension settings, passed to the profile entry as they are.`,
        type: 'object',
      },
      iam: {
        description: `IAM settings of this extension.`,
        type: 'object',
        properties: {
          role: {
            description: `The role the extension calls AWS with: an object makes the Framework create the role, an ARN or CloudFormation reference uses an existing role. When iam is omitted, the extension uses the function's role.`,
            anyOf: [
              { $ref: '#/definitions/awsLambdaRole' },
              entryIamSchema.properties.role,
            ],
          },
        },
        required: ['role'],
        additionalProperties: false,
      },
    },
    additionalProperties: false,
  }

  const description = isFunctionLevel
    ? `AWS Systems Manager Cloud Extensions for this function, merged into provider.cloudExtensions by extension ID: false drops all of them, an extension ID set to false drops one, profile attaches an existing profile instead.
@see https://www.serverless.com/framework/docs/providers/aws/guide/cloud-extensions`
    : `AWS Systems Manager Cloud Extensions for every function: extension IDs, such as aws:parameterstore, or profile to attach an existing profile.
@see https://www.serverless.com/framework/docs/providers/aws/guide/cloud-extensions`

  const schema = {
    type: 'object',
    properties: {
      profile: {
        description: `An existing Cloud Extensions profile to attach, by name or Id. Excludes extension IDs at the same level.`,
        anyOf: [
          {
            type: 'string',
            minLength: 2,
            maxLength: 32,
            pattern: PROFILE_NAME_PATTERN,
          },
          { type: 'string', pattern: PROFILE_ID_PATTERN },
          { $ref: '#/definitions/awsCfFunction' },
        ],
      },
    },
    patternProperties: {
      [EXTENSION_ID_PATTERN]: isFunctionLevel
        ? falseOr(extensionSchema)
        : extensionSchema,
    },
    additionalProperties: false,
    // With profile set, no extension ID may sit beside it. The error names
    // the extension ID as an unrecognized property.
    if: { required: ['profile'] },
    then: { properties: { profile: true }, additionalProperties: false },
  }

  return isFunctionLevel
    ? { description, ...falseOr(schema) }
    : { description, ...schema }
}

export default getCloudExtensionsSchema
