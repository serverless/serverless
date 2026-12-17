import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  jest,
  test,
} from '@jest/globals'

const isAnyFunctionIntegrated = jest.fn()

jest.unstable_mockModule(
  '../../../../../src/lib/observability/dashboard/index.js',
  () => ({ isAnyFunctionIntegrated }),
)

const { validateAndGetToken } =
  await import('../../../../../src/lib/observability/axiom/index.js')

const params = {
  dashboardAccessToken: 'key',
  awsAccountId: '123456789012',
  orgId: 'org-id',
  stage: 'dev',
  service: 'my-service',
  lambdaFunctions: [{ name: 'hello' }],
  frameworkVersion: '4.0.0',
}

describe('Axiom validateAndGetToken', () => {
  const originalToken = process.env.AXIOM_TOKEN

  beforeAll(() => {
    process.env.AXIOM_TOKEN = 'axiom-token'
  })

  afterAll(() => {
    if (originalToken === undefined) delete process.env.AXIOM_TOKEN
    else process.env.AXIOM_TOKEN = originalToken
  })

  beforeEach(() => {
    isAnyFunctionIntegrated.mockReset()
  })

  test('with a License Key, returns the token without the Dashboard check', async () => {
    isAnyFunctionIntegrated.mockRejectedValue(new Error('request failed'))

    await expect(
      validateAndGetToken({ ...params, licenseKeyUsed: true }),
    ).resolves.toEqual({ axiomToken: 'axiom-token' })

    expect(isAnyFunctionIntegrated).not.toHaveBeenCalled()
  })

  test('with a login or an Access Key, runs the Dashboard check and returns the token', async () => {
    isAnyFunctionIntegrated.mockResolvedValue(false)

    await expect(validateAndGetToken(params)).resolves.toEqual({
      axiomToken: 'axiom-token',
    })

    expect(isAnyFunctionIntegrated).toHaveBeenCalledTimes(1)
    expect(isAnyFunctionIntegrated).toHaveBeenCalledWith({
      dashboardAccessToken: 'key',
      lambdaFunctionNames: ['hello'],
      stage: 'dev',
      service: 'my-service',
      awsAccountId: '123456789012',
      orgId: 'org-id',
      frameworkVersion: '4.0.0',
    })
  })

  test('with a login or an Access Key, stops when a function is integrated with the Dashboard', async () => {
    isAnyFunctionIntegrated.mockResolvedValue(true)

    await expect(
      validateAndGetToken({ ...params, licenseKeyUsed: false }),
    ).rejects.toMatchObject({
      code: 'AXIOM_ALREADY_INTEGRATED_WITH_DASHBOARD',
    })
  })

  test('with a login or an Access Key, stops when the Dashboard check fails', async () => {
    isAnyFunctionIntegrated.mockRejectedValue(new Error('request failed'))

    await expect(validateAndGetToken(params)).rejects.toMatchObject({
      code: 'AXIOM_DASHBOARD_CHECK_FAILED',
    })
  })
})
