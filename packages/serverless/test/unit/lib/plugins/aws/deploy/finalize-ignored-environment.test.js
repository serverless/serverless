import { describe, it, expect, jest, afterEach } from '@jest/globals'
import { log } from '@serverless/util'

const AwsDeploy = (
  await import('../../../../../../lib/plugins/aws/deploy/index.js')
).default

const finalizeSkipped = async (notDeployed) => {
  const serverless = {
    getProvider: () => ({}),
    service: { package: {}, provider: { shouldNotDeploy: true } },
    processedInput: { commands: ['deploy'] },
    pluginManager: { commandRunStartTime: Date.now() },
  }
  const plugin = new AwsDeploy(serverless, {})
  plugin.ignoredEnvironmentVariablesNotDeployed = notDeployed
  await plugin.hooks.finalize()
}

describe('AwsDeploy finalize with ignored environment variables', () => {
  afterEach(() => jest.restoreAllMocks())

  it('names the variables whose new values a skipped deploy left out', async () => {
    const aside = jest.spyOn(log, 'aside').mockImplementation(() => {})
    await finalizeSkipped(['DD_VERSION', 'SENTRY_RELEASE'])
    expect(aside).toHaveBeenCalledTimes(1)
    expect(aside.mock.calls[0][0]).toMatch(
      /^Deployment skipped: only DD_VERSION, SENTRY_RELEASE changed \(listed in provider\.changeDetection\.ignoreEnvironment\)\. Use --force to deploy now\. /,
    )
    expect(aside.mock.calls[0][0]).not.toContain('No changes to deploy')
  })

  it('prints only the skip line when no listed value is pending', async () => {
    const aside = jest.spyOn(log, 'aside').mockImplementation(() => {})
    await finalizeSkipped([])
    expect(aside).toHaveBeenCalledTimes(1)
    expect(aside.mock.calls[0][0]).toContain(
      'No changes to deploy. Deployment skipped.',
    )
  })

  it('prints only the skip line when the check did not run the comparison', async () => {
    const aside = jest.spyOn(log, 'aside').mockImplementation(() => {})
    await finalizeSkipped(undefined)
    expect(aside).toHaveBeenCalledTimes(1)
  })
})
