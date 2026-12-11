/**
 * Pure builder for the `changeDetection` block of the
 * sfcore.analysis.generated.v1 analytics event. Consumed by the sf-core
 * framework runner's getAnalysisEventDetails().
 *
 * Contract (mirrors the sandboxes/mcp analytics builders):
 *  - Fixed keys only: reports how many environment variables
 *    `provider.changeDetection.ignoreEnvironment` lists, never their names.
 *  - Omit-empty: `{}` when the service sets no names.
 *  - HARD REQUIREMENT: total function, never throws; malformed input
 *    degrades to {} so analytics can never break a user command.
 */
import normalizeFiles from './normalize-files.js'

export const buildChangeDetectionAnalytics = (config) => {
  try {
    const { ignoredEnvironmentVariables } =
      normalizeFiles.changeDetectionOptions(config)
    const count = new Set(ignoredEnvironmentVariables).size
    return count > 0 ? { changeDetection: { ignoreEnvironment: count } } : {}
  } catch {
    return {}
  }
}
