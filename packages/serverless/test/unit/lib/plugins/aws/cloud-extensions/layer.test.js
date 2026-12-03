import { describe, expect, it, jest } from '@jest/globals'
import { ServerlessError } from '@serverless/util'
// What provider.request throws, as lib/aws/v2/request.js builds it
import AwsRequestError from '../../../../../../lib/serverless-error.js'
import {
  createLayerResolver,
  hostArchitecture,
  withHostRuntimeLayer,
} from '../../../../../../lib/plugins/aws/cloud-extensions/layer.js'

const LIVE_X86 = '/aws/service/aws-cloudextensions/lambda-layer-x86_64'
const LIVE_ARM = '/aws/service/aws-cloudextensions/lambda-layer-arm64'
const FALLBACK_X86 =
  '/aws/service/aws-cloudextensions/lambda-extension/amd64/latest'
const FALLBACK_ARM =
  '/aws/service/aws-cloudextensions/lambda-extension/arm64/latest'

const layerArn = (arch, version = 11) =>
  `arn:aws:lambda:us-east-1:123456789012:layer:CloudExtensions-${arch}:${version}`

// The error provider.request throws for a missing parameter: AWS's error
// wrapped in a ServerlessError, with AWS's code on `providerError`
const parameterNotFound = () =>
  Object.assign(
    new AwsRequestError(
      'Parameter not found.',
      'AWS_S_S_M_GET_PARAMETER_PARAMETER_NOT_FOUND',
    ),
    {
      providerError: { code: 'ParameterNotFound', statusCode: 400 },
      providerErrorCodeExtension: 'PARAMETER_NOT_FOUND',
    },
  )

// A provider whose SSM parameters are `parameters` (name → value)
const createProvider = (parameters, region = 'us-east-1') => ({
  getRegion: () => region,
  request: jest.fn(async (service, method, params) => {
    if (service !== 'SSM' || method !== 'getParameter') {
      throw new Error(`Unexpected request ${service}.${method}`)
    }
    if (!(params.Name in parameters)) throw parameterNotFound()
    return {
      Parameter: {
        Name: params.Name,
        Type: 'String',
        Value: parameters[params.Name],
      },
    }
  }),
})

describe('Cloud Extensions runtime layer', () => {
  it('reads the live parameter for each architecture', async () => {
    const provider = createProvider({
      [LIVE_X86]: layerArn('x86_64'),
      [LIVE_ARM]: layerArn('arm64'),
    })
    const { getLayerArn } = createLayerResolver(provider)

    await expect(getLayerArn('x86_64')).resolves.toBe(layerArn('x86_64'))
    await expect(getLayerArn('arm64')).resolves.toBe(layerArn('arm64'))
    expect(provider.request.mock.calls).toEqual([
      ['SSM', 'getParameter', { Name: LIVE_X86 }],
      ['SSM', 'getParameter', { Name: LIVE_ARM }],
    ])
  })

  it.each([
    ['x86_64', LIVE_X86, FALLBACK_X86],
    ['arm64', LIVE_ARM, FALLBACK_ARM],
  ])(
    'reads the documented parameter for %s when the live one is missing',
    async (arch, live, fallback) => {
      const provider = createProvider({ [fallback]: layerArn(arch, 3) })
      const { getLayerArn } = createLayerResolver(provider)

      await expect(getLayerArn(arch)).resolves.toBe(layerArn(arch, 3))
      expect(provider.request.mock.calls).toEqual([
        ['SSM', 'getParameter', { Name: live }],
        ['SSM', 'getParameter', { Name: fallback }],
      ])
    },
  )

  it.each(['x86_64', 'arm64'])(
    'names the architecture, Region and parameter when neither parameter exists for %s',
    async (arch) => {
      const provider = createProvider({}, 'eu-central-2')
      const { getLayerArn } = createLayerResolver(provider)

      const error = await getLayerArn(arch).catch((caught) => caught)
      expect(error).toBeInstanceOf(ServerlessError)
      expect(error.code).toBe('CLOUD_EXTENSIONS_LAYER_NOT_FOUND')
      expect(error.message).toBe(
        `Cloud Extensions has no runtime layer for ${arch} in eu-central-2: the public parameter /aws/service/aws-cloudextensions/lambda-layer-${arch} doesn't exist there.`,
      )
      expect(provider.request).toHaveBeenCalledTimes(2)
    },
  )

  it('passes other errors through without reading the documented parameter', async () => {
    const accessDenied = Object.assign(
      new AwsRequestError(
        'User is not authorized to perform: ssm:GetParameter',
        'AWS_S_S_M_GET_PARAMETER_ACCESS_DENIED_EXCEPTION',
      ),
      { providerError: { code: 'AccessDeniedException', statusCode: 400 } },
    )
    const provider = {
      getRegion: () => 'us-east-1',
      request: jest.fn(async () => {
        throw accessDenied
      }),
    }
    const { getLayerArn } = createLayerResolver(provider)

    await expect(getLayerArn('x86_64')).rejects.toBe(accessDenied)
    expect(provider.request).toHaveBeenCalledTimes(1)
  })

  it('reads each architecture once, however many functions ask', async () => {
    const provider = createProvider({
      [LIVE_X86]: layerArn('x86_64'),
      [LIVE_ARM]: layerArn('arm64'),
    })
    const { getLayerArn } = createLayerResolver(provider)

    const arns = await Promise.all([
      getLayerArn('x86_64'),
      getLayerArn('x86_64'),
      getLayerArn('arm64'),
    ])
    await getLayerArn('x86_64')

    expect(arns).toEqual([
      layerArn('x86_64'),
      layerArn('x86_64'),
      layerArn('arm64'),
    ])
    expect(provider.request.mock.calls).toEqual([
      ['SSM', 'getParameter', { Name: LIVE_X86 }],
      ['SSM', 'getParameter', { Name: LIVE_ARM }],
    ])
  })

  it('keeps each resolver separate', async () => {
    const provider = createProvider({ [LIVE_X86]: layerArn('x86_64') })

    await createLayerResolver(provider).getLayerArn('x86_64')
    await createLayerResolver(provider).getLayerArn('x86_64')

    expect(provider.request).toHaveBeenCalledTimes(2)
  })
})

describe('Cloud Extensions runtime layer for a local container', () => {
  const ownLayer = 'arn:aws:lambda:us-east-1:123456789012:layer:own:1'

  it('names the architecture of this machine as Lambda does', () => {
    expect(hostArchitecture('x64')).toBe('x86_64')
    expect(hostArchitecture('arm64')).toBe('arm64')
    expect(hostArchitecture('ia32')).toBeNull()
  })

  it("names Docker's architecture as Lambda does", () => {
    expect(hostArchitecture('amd64')).toBe('x86_64')
    expect(hostArchitecture('arm64')).toBe('arm64')
    expect(hostArchitecture('s390x')).toBeNull()
  })

  it.each([
    ['x86_64', 'arm64', LIVE_X86],
    ['arm64', 'x86_64', LIVE_ARM],
  ])(
    'swaps the runtime layer for %s on a function that runs on %s',
    async (host, functionArchitecture, parameter) => {
      const provider = createProvider({ [parameter]: layerArn(host, 12) })

      await expect(
        withHostRuntimeLayer(
          [ownLayer, layerArn(functionArchitecture, 3), { Ref: 'Shared' }],
          { provider, architecture: host },
        ),
      ).resolves.toEqual([ownLayer, layerArn(host, 12), { Ref: 'Shared' }])
      expect(provider.request.mock.calls).toEqual([
        ['SSM', 'getParameter', { Name: parameter }],
      ])
    },
  )

  it('keeps the layers and reads nothing when the architectures match', async () => {
    const provider = createProvider({})
    const layers = [ownLayer, layerArn('x86_64', 3)]

    await expect(
      withHostRuntimeLayer(layers, { provider, architecture: 'x86_64' }),
    ).resolves.toBe(layers)
    await expect(
      withHostRuntimeLayer([ownLayer], { provider, architecture: 'arm64' }),
    ).resolves.toEqual([ownLayer])
    expect(provider.request).not.toHaveBeenCalled()
  })

  it('keeps the layers on a machine Lambda has no architecture for', async () => {
    const provider = createProvider({})
    const layers = [layerArn('arm64', 3)]

    await expect(
      withHostRuntimeLayer(layers, { provider, architecture: null }),
    ).resolves.toBe(layers)
    expect(provider.request).not.toHaveBeenCalled()
  })
})
