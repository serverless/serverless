import { describe, it, expect } from '@jest/globals'

const { buildDeploymentAnalytics } =
  await import('../../../../../../lib/plugins/aws/lib/deployment-analytics.js')

describe('buildDeploymentAnalytics', () => {
  it.each([
    [{ deploymentMode: 'express' }, 'off'],
    [{ deploymentMode: 'EXPRESS', disableRollback: true }, 'off'],
    [{ deploymentMode: 'express', disableRollback: false }, 'on'],
  ])('reports Express mode for %j', (provider, rollback) => {
    expect(buildDeploymentAnalytics({ provider })).toEqual({
      deployment: { mode: 'express', rollback },
    })
  })

  it.each([
    [{ provider: {} }],
    [{ provider: { deploymentMode: 'standard' } }],
    [{ provider: { deploymentMode: 7 } }],
    [{}],
    [undefined],
    [null],
  ])('reports nothing for %j', (config) => {
    expect(buildDeploymentAnalytics(config)).toEqual({})
  })

  it('never throws', () => {
    const config = {
      get provider() {
        throw new Error('boom')
      },
    }
    expect(buildDeploymentAnalytics(config)).toEqual({})
  })
})
