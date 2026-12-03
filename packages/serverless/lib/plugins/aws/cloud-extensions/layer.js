// Reads the ARN of the Cloud Extensions runtime layer for an architecture from
// AWS's public SSM parameter in the deployment Region. The publisher account
// differs per Region, so the ARN is read rather than built.
//
// The live parameter is /aws/service/aws-cloudextensions/lambda-layer-<arch>.
// The path AWS's user guide documents, .../lambda-extension/<amd64|arm64>/latest,
// is read only when the live one is missing.
//
// A local container (`invoke local --docker`) runs this machine's
// architecture, so it gets the runtime layer for that architecture.

import os from 'node:os'
import { ServerlessError } from '@serverless/util'
import { RUNTIME_LAYER_PATTERN } from './compile.js'

const PARAMETER_PREFIX = '/aws/service/aws-cloudextensions'

const liveParameter = (architecture) =>
  `${PARAMETER_PREFIX}/lambda-layer-${architecture}`

const documentedParameter = (architecture) =>
  `${PARAMETER_PREFIX}/lambda-extension/${
    architecture === 'x86_64' ? 'amd64' : architecture
  }/latest`

// provider.request keeps AWS's error code on `providerError`
const isParameterNotFound = (error) =>
  error?.providerError?.code === 'ParameterNotFound'

/**
 * @param {object} provider - the AWS provider plugin
 * @returns {{ getLayerArn: (architecture: 'x86_64' | 'arm64') => Promise<string> }}
 *   `getLayerArn` reads each architecture once per resolver
 */
export const createLayerResolver = (provider) => {
  const arns = new Map()

  const readParameter = async (name) => {
    try {
      const { Parameter } = await provider.request('SSM', 'getParameter', {
        Name: name,
      })
      return Parameter.Value
    } catch (error) {
      if (isParameterNotFound(error)) return null
      throw error
    }
  }

  const readLayerArn = async (architecture) => {
    const arn =
      (await readParameter(liveParameter(architecture))) ??
      (await readParameter(documentedParameter(architecture)))
    if (arn) return arn
    throw new ServerlessError(
      `Cloud Extensions has no runtime layer for ${architecture} in ${provider.getRegion()}: the public parameter ${liveParameter(
        architecture,
      )} doesn't exist there.`,
      'CLOUD_EXTENSIONS_LAYER_NOT_FOUND',
      { stack: false },
    )
  }

  const getLayerArn = (architecture) => {
    if (!arns.has(architecture)) {
      arns.set(architecture, readLayerArn(architecture))
    }
    return arns.get(architecture)
  }

  return { getLayerArn }
}

/**
 * @param {string} [arch] - Node's (`x64`) or Docker's (`amd64`) name for it,
 *   this machine's (`os.arch()`) by default
 * @returns {'x86_64' | 'arm64' | null} the architecture as Lambda names it,
 *   null for one Lambda doesn't run
 */
export const hostArchitecture = (arch = os.arch()) =>
  ({ x64: 'x86_64', amd64: 'x86_64', arm64: 'arm64' })[arch] ?? null

/**
 * The layers a local container runs a function with: a Cloud Extensions
 * runtime layer for another architecture becomes the one for `architecture`,
 * read from the public parameter as for a deploy.
 *
 * @param {Array} layers - the function's layers
 * @param {object} options
 * @param {object} options.provider - the AWS provider plugin
 * @param {'x86_64' | 'arm64' | null} [options.architecture] - the
 *   container's, this machine's by default
 * @returns {Promise<Array>} `layers` itself when no layer changes
 */
export const withHostRuntimeLayer = async (
  layers,
  { provider, architecture = hostArchitecture() },
) => {
  const otherRuntimeLayer = (layer) => {
    const layerArchitecture =
      typeof layer === 'string' && RUNTIME_LAYER_PATTERN.exec(layer)?.[1]
    return Boolean(layerArchitecture) && layerArchitecture !== architecture
  }
  if (!architecture || !layers.some(otherRuntimeLayer)) return layers
  const arn = await createLayerResolver(provider).getLayerArn(architecture)
  return layers.map((layer) => (otherRuntimeLayer(layer) ? arn : layer))
}
