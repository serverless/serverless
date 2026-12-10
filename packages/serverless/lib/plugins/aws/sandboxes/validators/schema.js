'use strict'

/**
 * Helper function for case-insensitive enum matching in JSON Schema.
 * Creates a schema that matches the string case-insensitively.
 * Copied from bedrock-agentcore/validators/schema.js
 *
 * @param {string} str - The string value to match
 * @returns {object} JSON Schema object with case-insensitive regex
 */
function caseInsensitive(str) {
  // Escape regex metacharacters so literals match exactly — without this the
  // '.' in values like 'python3.13' would act as a wildcard.
  const escaped = str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return { type: 'string', regexp: new RegExp(`^${escaped}$`, 'i').toString() }
}

/**
 * A single lifecycle hook value: `true` to enable with the default timeout, or
 * an object with a custom `{ timeout }`. Mirrors what compilers/image.js reads.
 */
const hookValue = {
  anyOf: [
    { type: 'boolean' },
    {
      type: 'object',
      additionalProperties: false,
      properties: { timeout: { type: 'number', minimum: 1 } },
    },
  ],
}

/**
 * An IAM role customization (iam.buildRole / iam.executionRole): either an
 * existing role ARN string, or an object adding inline `statements` and/or
 * `managedPolicies` to the generated role. Mirrors iam/policies.js.
 */
const roleCustomization = {
  anyOf: [
    // An existing role ARN string.
    { type: 'string' },
    // Extend the generated role with extra statements / managed policies /
    // a permissions boundary.
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        statements: { type: 'array', items: { type: 'object' } },
        managedPolicies: { type: 'array', items: { type: 'string' } },
        permissionsBoundary: { type: 'string' },
      },
    },
    // A CloudFormation intrinsic that resolves to an existing role ARN
    // (skips role generation): Ref / Fn::GetAtt / Fn::ImportValue / Fn::Sub.
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        Ref: {},
        'Fn::GetAtt': {},
        'Fn::ImportValue': {},
        'Fn::Sub': {},
      },
    },
  ],
}

/**
 * Per-filter alarm threshold overrides (observability.alarms.thresholds.<filter>).
 * Mirrors DEFAULT_THRESHOLD in compilers/observability.js.
 */
const thresholdConfig = {
  type: 'object',
  additionalProperties: false,
  properties: {
    threshold: { type: 'number' },
    period: { type: 'number' },
    evaluationPeriods: { type: 'number' },
    datapointsToAlarm: { type: 'number' },
    comparisonOperator: { type: 'string' },
    treatMissingData: { type: 'string' },
  },
}

/**
 * Per-sandbox configuration schema.
 * artifact is required; memory must be one of the supported MiB values.
 */
const sandboxConfigSchema = {
  type: 'object',
  properties: {
    artifact: { type: 'string' },
    // Same contract as `functions[].package.patterns`: globs relative to the
    // service directory, applied after the service-level patterns. Only a
    // local `artifact` directory is filtered; an s3:// zip is used as is.
    package: {
      type: 'object',
      properties: {
        patterns: { type: 'array', items: { type: 'string' } },
      },
      additionalProperties: false,
    },
    // The functions' vocabulary (awsLambdaArchitecture), in any case. Default
    // arm64; not inherited from `provider.architecture`.
    architecture: { anyOf: ['arm64', 'x86_64'].map(caseInsensitive) },
    minimumMemory: { enum: [512, 1024, 2048, 4096, 8192] },
    description: { type: 'string' },
    // Same contract as `functions[].environment`: strings or CloudFormation
    // intrinsics (Ref / Fn::GetAtt / Fn::ImportValue / Fn::Sub / Fn::If / Fn::Select).
    environment: { $ref: '#/definitions/awsLambdaEnvironment' },
    osCapabilities: {
      type: 'array',
      items: { anyOf: ['all'].map(caseInsensitive) },
    },
    hooks: {
      type: 'object',
      additionalProperties: false,
      properties: {
        port: { type: 'integer', minimum: 1, maximum: 65535 },
        // Image (build-time) hooks.
        ready: hookValue,
        validate: hookValue,
        // Runtime (per-instance) hooks.
        run: hookValue,
        resume: hookValue,
        suspend: hookValue,
        terminate: hookValue,
      },
    },
    vpc: {
      type: 'object',
      additionalProperties: false,
      properties: {
        // Same value shapes and item limits as a function's `vpc` (1–16
        // subnets, up to 5 security groups, matching the network connector):
        // a list of ids or references, or one expression that yields the list
        // (`Fn::Split`, `Fn::FindInMap`). The connector compiler passes the
        // value through unchanged.
        subnetIds: {
          $ref: '#/definitions/awsLambdaVpcConfig/properties/subnetIds',
        },
        securityGroupIds: {
          $ref: '#/definitions/awsLambdaVpcConfig/properties/securityGroupIds',
        },
        protocol: { anyOf: ['ipv4', 'dualstack'].map(caseInsensitive) },
        elasticIp: {
          description: `Give the sandbox's network connector a service-managed Elastic IP address in each subnet, for a known outbound IP address without a NAT gateway. The subnets need a route to an internet gateway.
@see https://www.serverless.com/framework/docs/providers/aws/guide/sandboxes#elastic-ips
@default false`,
          type: 'boolean',
        },
      },
    },
    iam: {
      type: 'object',
      additionalProperties: false,
      properties: {
        buildRole: roleCustomization,
        executionRole: roleCustomization,
        operatorRole: roleCustomization,
      },
    },
    observability: {
      anyOf: [
        { type: 'boolean' },
        {
          type: 'object',
          additionalProperties: false,
          properties: {
            logs: {
              type: 'object',
              additionalProperties: false,
              properties: {
                enabled: { type: 'boolean' },
                retentionDays: { type: 'number' },
                logGroup: { type: 'string' },
              },
            },
            metrics: {
              type: 'object',
              additionalProperties: false,
              properties: {
                enabled: { type: 'boolean' },
                filters: {
                  type: 'object',
                  additionalProperties: { type: 'string' },
                },
              },
            },
            alarms: {
              type: 'object',
              additionalProperties: false,
              properties: {
                notify: {},
                thresholds: {
                  type: 'object',
                  additionalProperties: thresholdConfig,
                },
              },
            },
            dashboard: {
              type: 'object',
              additionalProperties: false,
              properties: { enabled: { type: 'boolean' } },
            },
          },
        },
      ],
    },
    tags: { type: 'object', additionalProperties: { type: 'string' } },
  },
  required: ['artifact'],
  additionalProperties: false,
}

/**
 * Define JSON Schema validation for the 'sandboxes' top-level configuration.
 *
 * @param {object} serverless - Serverless framework instance
 */
export function defineSandboxesSchema(serverless) {
  if (!serverless.configSchemaHandler) return
  serverless.configSchemaHandler.defineTopLevelProperty('sandboxes', {
    type: 'object',
    additionalProperties: sandboxConfigSchema,
  })
}

export { sandboxConfigSchema, caseInsensitive }
