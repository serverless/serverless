import { buildChangeDetectionAnalytics } from '../../../../../../lib/plugins/aws/lib/change-detection-analytics.js'

const withChangeDetection = (changeDetection) => ({
  service: 'svc',
  provider: { name: 'aws', changeDetection },
})

test('returns {} when the service does not set changeDetection', () => {
  expect(
    buildChangeDetectionAnalytics({
      service: 'svc',
      provider: { name: 'aws' },
    }),
  ).toEqual({})
})

test('reports how many environment variables are ignored, never which', () => {
  const out = buildChangeDetectionAnalytics(
    withChangeDetection({
      ignoreEnvironment: ['SENTRY_RELEASE', 'DD_VERSION', 'DD_TAGS'],
    }),
  )
  expect(out).toEqual({ changeDetection: { ignoreEnvironment: 3 } })
  expect(JSON.stringify(out)).not.toMatch(/SENTRY|DD_/)
})

test('omits an empty list', () => {
  expect(
    buildChangeDetectionAnalytics(
      withChangeDetection({ ignoreEnvironment: [] }),
    ),
  ).toEqual({})
})

test('counts each name once and skips non-string entries', () => {
  // `configValidationMode: warn` lets these shapes through
  expect(
    buildChangeDetectionAnalytics(
      withChangeDetection({ ignoreEnvironment: ['A', 'A', 1, null, 'B'] }),
    ),
  ).toEqual({ changeDetection: { ignoreEnvironment: 2 } })
})

test('returns {} for malformed shapes', () => {
  for (const config of [
    undefined,
    null,
    'svc',
    { provider: null },
    withChangeDetection('SENTRY_RELEASE'),
    withChangeDetection({ ignoreEnvironment: 'SENTRY_RELEASE' }),
  ]) {
    expect(buildChangeDetectionAnalytics(config)).toEqual({})
  }
})

test('never throws, even when reading the config throws', () => {
  const config = {
    provider: {
      get changeDetection() {
        throw new Error('boom')
      },
    },
  }
  expect(buildChangeDetectionAnalytics(config)).toEqual({})
})
