/**
 * `invoke local --docker` runs the function in a container of the Docker
 * daemon's architecture, so the Cloud Extensions runtime layer it mounts is
 * the one for the daemon, whatever the function's architecture. The daemon
 * can run another architecture than this machine (a remote DOCKER_HOST, a VM).
 */

import { beforeEach, describe, expect, it, jest } from '@jest/globals'

const spawnExt = jest.fn()
jest.unstable_mockModule('child-process-ext/spawn.js', () => ({
  default: spawnExt,
}))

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

const daemonReports = (arch) =>
  spawnExt.mockResolvedValue({ stdoutBuffer: Buffer.from(`${arch}\n`) })

const getDockerLayers = (context) =>
  AwsInvokeLocal.prototype.getDockerLayers.call({
    ...context,
    getDockerArchitecture: AwsInvokeLocal.prototype.getDockerArchitecture,
  })

describe('invoke local --docker and the Cloud Extensions runtime layer', () => {
  const host = hostArchitecture()

  beforeEach(() => {
    spawnExt.mockReset()
  })

  it.each([
    ['arm64', 'arm64', 'x86_64'],
    ['amd64', 'x86_64', 'arm64'],
  ])(
    'mounts the runtime layer for a Docker daemon that reports %s',
    async (daemonArch, expected, functionArchitecture) => {
      daemonReports(daemonArch)
      const context = contextFor({
        functionLayers: [ownLayer, layerArn(functionArchitecture, 3)],
      })

      await expect(getDockerLayers(context)).resolves.toEqual([
        ownLayer,
        layerArn(expected, 12),
      ])
      expect(spawnExt).toHaveBeenCalledWith('docker', [
        'version',
        '--format',
        '{{.Server.Arch}}',
      ])
    },
  )

  it.each([
    ['answers with no architecture', () => daemonReports('')],
    [
      'cannot be asked',
      () => spawnExt.mockRejectedValue(new Error('docker: not found')),
    ],
  ])(
    "mounts the runtime layer for this machine's architecture when the daemon %s",
    async (_, arrange) => {
      arrange()
      const other = host === 'arm64' ? 'x86_64' : 'arm64'
      const context = contextFor({
        functionLayers: [ownLayer, layerArn(other, 3)],
      })

      await expect(getDockerLayers(context)).resolves.toEqual([
        ownLayer,
        layerArn(host, 12),
      ])
    },
  )

  it("reads the provider's layers when the function lists none", async () => {
    daemonReports('arm64')
    const context = contextFor({ providerLayers: [ownLayer] })

    await expect(getDockerLayers(context)).resolves.toEqual([ownLayer])
    expect(context.provider.request).not.toHaveBeenCalled()
  })

  it('reads no layer list when there is none', async () => {
    daemonReports('arm64')
    await expect(getDockerLayers(contextFor({}))).resolves.toEqual([])
  })
})
