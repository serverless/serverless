/**
 * `invoke local --docker` runs the function in a container of this machine's
 * architecture, so the Cloud Extensions runtime layer it mounts is the one
 * for this machine, whatever the function's architecture.
 */

import { describe, expect, it, jest } from '@jest/globals'

const { default: AwsInvokeLocal } =
  await import('../../../../../../lib/plugins/aws/invoke-local/index.js')
const { hostArchitecture } =
  await import('../../../../../../lib/plugins/aws/cloud-extensions/layer.js')

const layerArn = (architecture, version) =>
  `arn:aws:lambda:us-east-1:123456789012:layer:CloudExtensions-${architecture}:${version}`
const ownLayer = 'arn:aws:lambda:us-east-1:123456789012:layer:own:1'

const contextFor = ({ functionLayers, providerLayers }) => ({
  options: {
    functionObj: { handler: 'index.handler', layers: functionLayers },
  },
  serverless: { service: { provider: { layers: providerLayers } } },
  provider: {
    getRegion: () => 'us-east-1',
    request: jest.fn(async (service, method, { Name }) => {
      if (service !== 'SSM' || method !== 'getParameter') {
        throw new Error(`Unexpected request ${service}.${method}`)
      }
      const architecture = Name.split('lambda-layer-')[1]
      return { Parameter: { Name, Value: layerArn(architecture, 12) } }
    }),
  },
})

describe('invoke local --docker and the Cloud Extensions runtime layer', () => {
  const host = hostArchitecture()
  const other = host === 'arm64' ? 'x86_64' : 'arm64'

  it("mounts the runtime layer for this machine's architecture", async () => {
    const context = contextFor({
      functionLayers: [ownLayer, layerArn(other, 3)],
    })

    await expect(
      AwsInvokeLocal.prototype.getDockerLayers.call(context),
    ).resolves.toEqual([ownLayer, layerArn(host, 12)])
  })

  it("reads the provider's layers when the function lists none", async () => {
    const context = contextFor({ providerLayers: [ownLayer] })

    await expect(
      AwsInvokeLocal.prototype.getDockerLayers.call(context),
    ).resolves.toEqual([ownLayer])
    expect(context.provider.request).not.toHaveBeenCalled()
  })

  it('reads no layer list when there is none', async () => {
    await expect(
      AwsInvokeLocal.prototype.getDockerLayers.call(contextFor({})),
    ).resolves.toEqual([])
  })
})
