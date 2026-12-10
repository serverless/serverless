import { beforeEach, describe, expect, it, jest } from '@jest/globals'

const getOutboundIps = jest.fn()
jest.unstable_mockModule(
  '../../../../../../lib/plugins/aws/info/outbound-ips.js',
  () => ({
    getOutboundIps,
    formatOutboundIps: (list) => list.map(({ name }) => `${name}: ip`),
  }),
)
const { default: AwsInfo } =
  await import('../../../../../../lib/plugins/aws/info/index.js')

const givenInfo = (command) => {
  const serverless = {
    processedInput: { commands: command.split(' ') },
    serviceOutputs: new Map(),
    getProvider: () => ({}),
  }
  const info = new AwsInfo(
    serverless,
    {},
    {
      log: { debug: jest.fn() },
      style: {},
      progress: {},
    },
  )
  Object.assign(info, {
    getStackInfo: jest.fn(async function () {
      this.gatheredData = { info: {} }
    }),
    getResourceCount: jest.fn(),
    getApiKeyValues: jest.fn(),
    displayEndpoints: jest.fn(),
  })
  return { info, serverless }
}

describe('AwsInfo outbound ips', () => {
  beforeEach(() => getOutboundIps.mockReset())

  it('lists the addresses after the endpoints on info', async () => {
    getOutboundIps.mockResolvedValue([
      { name: 'api', type: 'webApp', addresses: ['ip'] },
    ])
    const { info, serverless } = givenInfo('info')
    await info.hooks['aws:info:gatherData']()
    await info.hooks['aws:info:displayEndpoints']()
    expect(info.gatheredData.info.outboundIps).toEqual([
      { name: 'api', type: 'webApp', addresses: ['ip'] },
    ])
    expect(serverless.serviceOutputs.get('outbound ips')).toEqual(['api: ip'])
  })

  it('adds nothing to info --json without Elastic IPs', async () => {
    getOutboundIps.mockResolvedValue([])
    const { info, serverless } = givenInfo('info')
    await info.hooks['aws:info:gatherData']()
    await info.hooks['aws:info:displayEndpoints']()
    expect(info.gatheredData.info).not.toHaveProperty('outboundIps')
    expect(serverless.serviceOutputs.has('outbound ips')).toBe(false)
  })

  it('lists the addresses at the end of a deploy, after pruning', async () => {
    getOutboundIps.mockResolvedValue([
      { name: 'api', type: 'webApp', addresses: ['ip'] },
    ])
    const { info, serverless } = givenInfo('deploy')
    await info.hooks['aws:info:gatherData']()
    await info.hooks['aws:info:displayEndpoints']()
    expect(getOutboundIps).not.toHaveBeenCalled()
    await info.hooks['before:deploy:finalize']()
    expect(serverless.serviceOutputs.get('outbound ips')).toEqual(['api: ip'])
  })

  it('leaves out earlier addresses once a deploy pruned every earlier version', async () => {
    getOutboundIps.mockResolvedValue([
      {
        name: 'api',
        type: 'webApp',
        addresses: ['ip'],
        earlierAddresses: ['old'],
      },
      {
        name: 'agent',
        type: 'sandbox',
        addresses: ['ip'],
        earlierAddresses: ['kept'],
      },
    ])
    const { info, serverless } = givenInfo('deploy')
    serverless.networkConnectorsWithLatestVersionOnly = new Set(['webApp:api'])
    await info.hooks['aws:info:gatherData']()
    await info.hooks['before:deploy:finalize']()
    expect(info.gatheredData.info.outboundIps).toEqual([
      { name: 'api', type: 'webApp', addresses: ['ip'] },
      {
        name: 'agent',
        type: 'sandbox',
        addresses: ['ip'],
        earlierAddresses: ['kept'],
      },
    ])
  })
})
