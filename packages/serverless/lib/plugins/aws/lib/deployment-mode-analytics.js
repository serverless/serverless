/**
 * Pure builder for the `deploymentMode` block of the
 * sfcore.analysis.generated.v1 analytics event. Consumed by the sf-core
 * framework runner's getAnalysisEventDetails().
 *
 * Contract (mirrors the changeDetection analytics builder):
 *  - Fixed keys, closed values: `mode` is 'express', `rollback` is 'on' or
 *    'off', the rollback setting an Express deployment sends.
 *  - Omit-empty: `{}` when the service deploys in standard mode.
 *  - HARD REQUIREMENT: total function, never throws; malformed input
 *    degrades to {} so analytics can never break a user command.
 */
export const buildDeploymentModeAnalytics = (config) => {
  try {
    const { deploymentMode, disableRollback } = config?.provider ?? {}
    if (
      typeof deploymentMode !== 'string' ||
      deploymentMode.toLowerCase() !== 'express'
    ) {
      return {}
    }
    return {
      deploymentMode: {
        mode: 'express',
        rollback: disableRollback === false ? 'on' : 'off',
      },
    }
  } catch {
    return {}
  }
}
