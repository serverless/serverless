import {
  createAnalysisEvent,
  getLauncherDetails,
} from '../../../../src/lib/router.js'

const base = {
  licenseKey: null,
  orgId: 'o',
  versionFramework: '4.99.0',
  command: ['deploy'],
  cliOptions: {},
  resolvers: [],
}

const saved = {}
beforeEach(() => {
  for (const name of ['SLS_LAUNCHER_VERSION', 'SLS_LAUNCHER_VERIFICATION']) {
    saved[name] = process.env[name]
    delete process.env[name]
  }
})
afterEach(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
})

test('launcher version and verification state are sent as reported', () => {
  process.env.SLS_LAUNCHER_VERSION = '1.0.0'
  process.env.SLS_LAUNCHER_VERIFICATION = 'verified'
  const event = createAnalysisEvent(base)
  expect(event.launcher).toEqual({ version: '1.0.0', verification: 'verified' })
  expect(event).not.toHaveProperty('launcherVersion')
})

test('a launcher that reports nothing adds no launcher object', () => {
  const event = createAnalysisEvent(base)
  expect(event).not.toHaveProperty('launcher')
})

test('a development launcher build, which has no version, sends only the verification state', () => {
  process.env.SLS_LAUNCHER_VERIFICATION = 'unknown'
  expect(createAnalysisEvent(base).launcher).toEqual({
    verification: 'unknown',
  })
})

test('each verification state is accepted', () => {
  for (const state of ['verified', 'skipped', 'unknown']) {
    expect(
      getLauncherDetails({ SLS_LAUNCHER_VERIFICATION: state }).verification,
    ).toBe(state)
  }
})

test('values in another shape are never sent', () => {
  const details = getLauncherDetails({
    SLS_LAUNCHER_VERSION: '1.0.0; rm -rf /',
    SLS_LAUNCHER_VERIFICATION: 'trust me',
  })
  expect(details).toBeUndefined()
  expect(
    getLauncherDetails({ SLS_LAUNCHER_VERSION: '1.0.0-dev' }),
  ).toBeUndefined()
})
