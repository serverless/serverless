import { describe, it, expect } from '@jest/globals'

const { buildDeploymentModeAnalytics } =
  await import('../../../../../../lib/plugins/aws/lib/deployment-mode-analytics.js')

describe('buildDeploymentModeAnalytics', () => {
  it.each([
    [{ deploymentMode: 'express' }, 'off'],
    [{ deploymentMode: 'EXPRESS', disableRollback: true }, 'off'],
    [{ deploymentMode: 'express', disableRollback: false }, 'on'],
  ])('reports Express mode for %j', (provider, rollback) => {
    expect(buildDeploymentModeAnalytics({ provider })).toEqual({
      deploymentMode: { mode: 'express', rollback },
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
    expect(buildDeploymentModeAnalytics(config)).toEqual({})
  })

  it('never throws', () => {
    const config = {
      get provider() {
        throw new Error('boom')
      },
    }
    expect(buildDeploymentModeAnalytics(config)).toEqual({})
  })
})
