import deepSortObjectByKey from '../../../utils/deep-sort-object-by-key.js'
import _ from 'lodash'

// Placeholder a variable's value is replaced with when change detection is
// told to ignore it. The variable's name stays, so adding or removing the
// variable still counts as a change.
const IGNORED_VALUE = ''

const isMap = (value) =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)

const maskVariables = (variables, names) => {
  if (!isMap(variables)) return
  for (const name of names) {
    if (Object.hasOwn(variables, name)) variables[name] = IGNORED_VALUE
  }
}

// Parts of the service configuration whose `environment` maps are not
// environment variables the Framework deploys: `custom` holds plugin settings
// and `resources` raw CloudFormation, whose resources are masked by type, as
// in the template. The two compiled templates are deleted from the state
// anyway.
const SKIPPED_SERVICE_KEYS = new Set(['custom', 'resources'])
const SKIPPED_PROVIDER_KEYS = new Set([
  'compiledCloudFormationTemplate',
  'coreCloudFormationTemplate',
])

// Calls `visit` with every map stored under a key named `environment` in the
// service configuration: the provider's, each function's, web app's, sandbox's
// and agent's, AppSync's, and any a plugin adds, with the path of keys that
// leads to it.
const forEachEnvironment = (service, visit) => {
  const walk = (value, keys) => {
    if (!value || typeof value !== 'object') return
    for (const [key, child] of Object.entries(value)) {
      if (keys.length === 0 && SKIPPED_SERVICE_KEYS.has(key)) continue
      if (
        keys.length === 1 &&
        keys[0] === 'provider' &&
        SKIPPED_PROVIDER_KEYS.has(key)
      ) {
        continue
      }
      if (key === 'environment' && isMap(child)) visit(child, keys.join('.'))
      else walk(child, [...keys, key])
    }
  }
  walk(service, [])
}

// Where each resource type that takes the service's `environment` keeps it.
const maskResourceEnvironment = (resource, names) => {
  const properties = resource?.Properties
  if (!isMap(properties)) return
  switch (resource.Type) {
    case 'AWS::Lambda::Function':
      maskVariables(properties.Environment?.Variables, names)
      break
    case 'AWS::BedrockAgentCore::Runtime':
      maskVariables(properties.EnvironmentVariables, names)
      break
    case 'AWS::Lambda::WebFunctionRevision':
      maskVariables(properties.ServiceConfig?.EnvironmentVariables, names)
      break
    case 'AWS::Lambda::MicrovmImage':
      // A list of { Key, Value }; a hand-written intrinsic is left as is
      if (!Array.isArray(properties.EnvironmentVariables)) break
      for (const entry of properties.EnvironmentVariables) {
        if (isMap(entry) && names.includes(entry.Key)) {
          entry.Value = IGNORED_VALUE
        }
      }
      break
    case 'AWS::AppSync::GraphQLApi':
      maskVariables(properties.EnvironmentVariables, names)
      break
    default:
  }
}

// The variables of a resource that maskResourceEnvironment masks, as a map
const resourceVariables = (resource) => {
  const properties = resource?.Properties
  if (!isMap(properties)) return undefined
  switch (resource.Type) {
    case 'AWS::Lambda::Function':
      return properties.Environment?.Variables
    case 'AWS::BedrockAgentCore::Runtime':
    case 'AWS::AppSync::GraphQLApi':
      return properties.EnvironmentVariables
    case 'AWS::Lambda::WebFunctionRevision':
      return properties.ServiceConfig?.EnvironmentVariables
    case 'AWS::Lambda::MicrovmImage':
      if (!Array.isArray(properties.EnvironmentVariables)) return undefined
      return Object.fromEntries(
        properties.EnvironmentVariables.filter(
          (entry) => isMap(entry) && typeof entry.Key === 'string',
        ).map((entry) => [entry.Key, entry.Value]),
      )
    default:
      return undefined
  }
}

// The logical id the Framework gives a function version,
// `<Fn>LambdaVersion<digest>`, carries a digest of the function's
// configuration, environment included, so it changes with an ignored value.
// Everything else in that digest is compared elsewhere (the function's
// properties in the template, its code through the artifact hashes), so each
// such id is replaced with `<Fn>LambdaVersion` wherever it is referenced.
// Versions declared by hand keep their ids, and so does a version whose
// stable id would collide with another resource, so a change is never hidden.
const FRAMEWORK_VERSION_ID = /^(.+)LambdaVersion[0-9A-Za-z]+$/

const renameFunctionVersions = (template) => {
  const resources = isMap(template.Resources) ? template.Resources : {}
  const candidates = new Map()
  for (const [logicalId, resource] of Object.entries(resources)) {
    if (resource?.Type !== 'AWS::Lambda::Version') continue
    const match = FRAMEWORK_VERSION_ID.exec(logicalId)
    if (!match) continue
    if (resource.Properties?.FunctionName?.Ref !== `${match[1]}LambdaFunction`)
      continue
    candidates.set(logicalId, `${match[1]}LambdaVersion`)
  }
  const targets = [...candidates.values()]
  const renames = new Map(
    [...candidates].filter(
      ([, stableId]) =>
        !Object.hasOwn(resources, stableId) &&
        targets.indexOf(stableId) === targets.lastIndexOf(stableId),
    ),
  )
  if (!renames.size) return template

  const renameInSub = (text) =>
    text.replace(/\$\{([^}!.]+)((?:\.[^}]*)?)\}/g, (token, id, attribute) =>
      renames.has(id) ? `\${${renames.get(id)}${attribute}}` : token,
    )
  // Only references are renamed (Ref, Fn::GetAtt, Fn::Sub, DependsOn), so a
  // literal string that happens to equal a version id is still compared
  const rename = (value, key) => {
    if (typeof value === 'string') {
      if ((key === 'Ref' || key === 'DependsOn') && renames.has(value)) {
        return renames.get(value)
      }
      if (key === 'Fn::GetAtt') {
        const dot = value.indexOf('.')
        const id = dot > 0 ? value.slice(0, dot) : value
        return renames.has(id)
          ? renames.get(id) + value.slice(id.length)
          : value
      }
      return key === 'Fn::Sub' ? renameInSub(value) : value
    }
    if (Array.isArray(value)) {
      return value.map((item, index) => {
        if (key === 'DependsOn') return rename(item, 'DependsOn')
        if (index !== 0) return rename(item, undefined)
        return rename(
          item,
          key === 'Fn::Sub' || key === 'Fn::GetAtt' ? key : undefined,
        )
      })
    }
    if (!value || typeof value !== 'object') return value
    return Object.fromEntries(
      Object.entries(value).map(([childKey, child]) => [
        childKey,
        rename(child, childKey),
      ]),
    )
  }
  const renamed = rename(template)
  renamed.Resources = Object.fromEntries(
    Object.entries(renamed.Resources).map(([logicalId, resource]) => [
      renames.get(logicalId) ?? logicalId,
      resource,
    ]),
  )
  return renamed
}

export default {
  /**
   * Options for the two normalizers below, read from
   * `provider.changeDetection` of the service.
   */
  changeDetectionOptions(service) {
    const names = service?.provider?.changeDetection?.ignoreEnvironment
    // `configValidationMode: warn` lets a wrong shape through
    return {
      ignoredEnvironmentVariables: Array.isArray(names)
        ? names.filter((name) => typeof name === 'string')
        : [],
    }
  },
  /**
   * Names of the ignored variables whose value in the service configuration
   * differs between two state files, sorted. Values are never returned: they
   * can be secrets.
   */
  changedIgnoredEnvironmentVariables(
    previousState,
    currentState,
    { ignoredEnvironmentVariables = [] } = {},
  ) {
    if (!previousState || !currentState) return []
    const valuesOf = (state) => {
      const values = new Map()
      forEachEnvironment(state.service, (variables, location) => {
        for (const name of ignoredEnvironmentVariables) {
          if (Object.hasOwn(variables, name)) {
            values.set(`${location}\0${name}`, variables[name])
          }
        }
      })
      // Resources a plugin adds, such as the AppSync API, and hand-written ones
      const resources = state.service?.resources?.Resources
      for (const [logicalId, resource] of Object.entries(
        isMap(resources) ? resources : {},
      )) {
        const variables = resourceVariables(resource)
        if (!isMap(variables)) continue
        for (const name of ignoredEnvironmentVariables) {
          if (Object.hasOwn(variables, name)) {
            values.set(`resources.${logicalId}\0${name}`, variables[name])
          }
        }
      }
      return values
    }
    const previous = valuesOf(previousState)
    const changed = new Set()
    for (const [key, value] of valuesOf(currentState)) {
      if (previous.has(key) && !_.isEqual(previous.get(key), value)) {
        changed.add(key.split('\0')[1])
      }
    }
    return [...changed].sort()
  },
  normalizeCloudFormationTemplate(
    template,
    { ignoredEnvironmentVariables = [] } = {},
  ) {
    let normalizedTemplate = _.cloneDeep(template)

    if (ignoredEnvironmentVariables.length) {
      normalizedTemplate = renameFunctionVersions(normalizedTemplate)
      for (const resource of Object.values(normalizedTemplate.Resources)) {
        maskResourceEnvironment(resource, ignoredEnvironmentVariables)
      }
    }

    Object.entries(normalizedTemplate.Resources).forEach(([key, value]) => {
      if (key.startsWith('ApiGatewayDeployment')) {
        delete Object.assign(normalizedTemplate.Resources, {
          ApiGatewayDeployment: normalizedTemplate.Resources[key],
        })[key]
      }
      if (
        key.startsWith('WebsocketsDeployment') &&
        key !== 'WebsocketsDeploymentStage'
      ) {
        delete Object.assign(normalizedTemplate.Resources, {
          WebsocketsDeployment: normalizedTemplate.Resources[key],
        })[key]
      }
      if (
        key === 'WebsocketsDeploymentStage' &&
        _.get(value.Properties, 'DeploymentId')
      ) {
        const newVal = value
        newVal.Properties.DeploymentId.Ref = 'WebsocketsDeployment'
      }
      if (
        value.Type &&
        value.Type === 'AWS::Lambda::Function' &&
        _.get(value.Properties, 'Code')
      ) {
        const newVal = value
        newVal.Properties.Code.S3Key = ''
        delete newVal.Properties.Code.S3ObjectVersion
      }
      if (
        value.Type &&
        value.Type === 'AWS::Lambda::LayerVersion' &&
        _.get(value.Properties, 'Content')
      ) {
        const newVal = value
        newVal.Properties.Content.S3Key = ''
        delete newVal.Properties.Content.S3ObjectVersion
      }
    })

    // Sort resources and outputs to ensure consistent hashing
    normalizedTemplate.Resources = deepSortObjectByKey(
      normalizedTemplate.Resources,
    )
    if (normalizedTemplate.Outputs) {
      normalizedTemplate.Outputs = deepSortObjectByKey(
        normalizedTemplate.Outputs,
      )
    }

    return normalizedTemplate
  },
  normalizeState(state, { ignoredEnvironmentVariables = [] } = {}) {
    const result = deepSortObjectByKey(state)
    if (ignoredEnvironmentVariables.length) {
      forEachEnvironment(result.service, (variables) =>
        maskVariables(variables, ignoredEnvironmentVariables),
      )
      // Resources a plugin adds, such as the AppSync API, and hand-written
      // ones, which the template masks too
      const resources = result.service.resources?.Resources
      if (isMap(resources)) {
        for (const resource of Object.values(resources)) {
          maskResourceEnvironment(resource, ignoredEnvironmentVariables)
        }
      }
      // Carries the same digest as the version's logical id in the template
      for (const functionObject of Object.values(
        result.service.functions || {},
      )) {
        if (isMap(functionObject)) delete functionObject.versionLogicalId
      }
    }
    delete result.service.initialServerlessConfig
    delete result.service.provider.coreCloudFormationTemplate
    delete result.service.provider.compiledCloudFormationTemplate
    delete result.package.artifactDirectoryName
    return result
  },
}
