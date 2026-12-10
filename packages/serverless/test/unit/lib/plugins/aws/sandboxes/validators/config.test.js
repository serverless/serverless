'use strict'

import { validateSandboxes } from '../../../../../../../lib/plugins/aws/sandboxes/validators/config.js'
const err = () => {
  const f = (m) => {
    throw new Error(m)
  }
  return f
}
describe('validateSandboxes', () => {
  test('requires artifact', () => {
    expect(() => validateSandboxes({ a: {} }, { throwError: err() })).toThrow(
      /artifact.*required/i,
    )
  })
  test('rejects ECR / non-s3 artifact URI', () => {
    expect(() =>
      validateSandboxes(
        { a: { artifact: '123.dkr.ecr.us-east-1.amazonaws.com/x:latest' } },
        { throwError: err() },
      ),
    ).toThrow(/must be a local directory or an s3:\/\/ URI/i)
  })
  test('rejects invalid minimumMemory', () => {
    expect(() =>
      validateSandboxes(
        { a: { artifact: './x', minimumMemory: 3000 } },
        { throwError: err() },
      ),
    ).toThrow(/minimumMemory must be one of/)
  })
  test('rejects an unknown architecture', () => {
    expect(() =>
      validateSandboxes(
        { a: { artifact: './x', architecture: 'amd64' } },
        { throwError: err() },
      ),
    ).toThrow(/architecture must be one of arm64, x86_64/)
  })
  test.each(['arm64', 'x86_64', 'X86_64'])(
    'accepts architecture %s',
    (architecture) => {
      expect(() =>
        validateSandboxes(
          { a: { artifact: './x', architecture } },
          { throwError: err() },
        ),
      ).not.toThrow()
    },
  )
  test('accepts a valid minimal config', () => {
    expect(() =>
      validateSandboxes({ a: { artifact: './x' } }, { throwError: err() }),
    ).not.toThrow()
  })
  test('with a non-throwing error collector, a missing-artifact sandbox does not cascade', () => {
    const errors = []
    const collect = (m) => errors.push(m)
    expect(() =>
      validateSandboxes(
        { a: { minimumMemory: 3000 } },
        { throwError: collect },
      ),
    ).not.toThrow()
    expect(errors).toEqual([expect.stringMatching(/artifact.*required/i)])
  })
  test('vpc with subnetIds but no securityGroupIds → error', () => {
    expect(() =>
      validateSandboxes(
        {
          a: {
            artifact: './x',
            vpc: { subnetIds: ['subnet-aaa'] },
          },
        },
        { throwError: err() },
      ),
    ).toThrow(/securityGroup/i)
  })
  test('vpc.elasticIp that is not a boolean → error', () => {
    expect(() =>
      validateSandboxes(
        {
          a: {
            artifact: './x',
            vpc: {
              subnetIds: ['subnet-aaa'],
              securityGroupIds: ['sg-111'],
              elasticIp: { type: 'ServiceManaged' },
            },
          },
        },
        { throwError: err() },
      ),
    ).toThrow('sandboxes.a.vpc.elasticIp must be true or false')
  })
  test('vpc with empty securityGroupIds array → error', () => {
    expect(() =>
      validateSandboxes(
        {
          a: {
            artifact: './x',
            vpc: { subnetIds: ['subnet-aaa'], securityGroupIds: [] },
          },
        },
        { throwError: err() },
      ),
    ).toThrow(/securityGroup/i)
  })
  test('vpc ids given as a whole-list CloudFormation expression → ok', () => {
    expect(() =>
      validateSandboxes(
        {
          a: {
            artifact: './x',
            vpc: {
              subnetIds: {
                'Fn::Split': [',', { 'Fn::ImportValue': 'net-subnets' }],
              },
              securityGroupIds: {
                'Fn::FindInMap': ['Groups', { Ref: 'AWS::Region' }, 'sg'],
              },
            },
          },
        },
        { throwError: err() },
      ),
    ).not.toThrow()
  })
  test('vpc ids given as any single CloudFormation intrinsic → ok (CloudFormation decides)', () => {
    for (const ok of [
      { Ref: 'SubnetListParam' },
      { 'Fn::If': ['IsProd', ['subnet-a'], ['subnet-b']] },
      { 'Fn::GetAtt': ['Network', 'SubnetIds'] },
    ]) {
      expect(() =>
        validateSandboxes(
          {
            a: {
              artifact: './x',
              vpc: { subnetIds: ok, securityGroupIds: ['sg-111'] },
            },
          },
          { throwError: err() },
        ),
      ).not.toThrow()
    }
  })
  test('vpc ids given as an object that is not an intrinsic → error', () => {
    for (const bad of [{}, { subnet: 'a' }, { 'Fn::Split': [], extra: 1 }]) {
      expect(() =>
        validateSandboxes(
          {
            a: {
              artifact: './x',
              vpc: { subnetIds: bad, securityGroupIds: ['sg-111'] },
            },
          },
          { throwError: err() },
        ),
      ).toThrow(/subnetId/i)
    }
  })
  test('vpc subnetIds given as a plain string → error', () => {
    expect(() =>
      validateSandboxes(
        {
          a: {
            artifact: './x',
            vpc: { subnetIds: 'subnet-aaa', securityGroupIds: ['sg-111'] },
          },
        },
        { throwError: err() },
      ),
    ).toThrow(/subnetId/i)
  })
  test('vpc with both subnetIds and securityGroupIds → ok', () => {
    expect(() =>
      validateSandboxes(
        {
          a: {
            artifact: './x',
            vpc: { subnetIds: ['subnet-aaa'], securityGroupIds: ['sg-111'] },
          },
        },
        { throwError: err() },
      ),
    ).not.toThrow()
  })

  test('alarms without notify is an error', () => {
    const errors = []
    validateSandboxes(
      { a: { artifact: './x', observability: { alarms: { thresholds: {} } } } },
      { throwError: (m) => errors.push(m) },
    )
    expect(errors.join('\n')).toMatch(/alarms.*notify/i)
  })

  test('alarms with notify is ok', () => {
    const errors = []
    validateSandboxes(
      { a: { artifact: './x', observability: { alarms: { notify: 'arn' } } } },
      { throwError: (m) => errors.push(m) },
    )
    expect(errors).toHaveLength(0)
  })

  test('invalid retentionDays is an error', () => {
    const errors = []
    validateSandboxes(
      {
        a: { artifact: './x', observability: { logs: { retentionDays: 13 } } },
      },
      { throwError: (m) => errors.push(m) },
    )
    expect(errors.join('\n')).toMatch(/retentionDays/i)
  })

  test('alarms with metrics.enabled:false is an error (no backing metric)', () => {
    const errors = []
    validateSandboxes(
      {
        a: {
          artifact: './x',
          observability: {
            metrics: { enabled: false },
            alarms: { notify: 'arn' },
          },
        },
      },
      { throwError: (m) => errors.push(m) },
    )
    expect(errors.join('\n')).toMatch(/alarms requires metrics/i)
  })

  test('alarms with logs.enabled:false is an error (logging disabled)', () => {
    const errors = []
    validateSandboxes(
      {
        a: {
          artifact: './x',
          observability: {
            logs: { enabled: false },
            alarms: { notify: 'arn' },
          },
        },
      },
      { throwError: (m) => errors.push(m) },
    )
    expect(errors.join('\n')).toMatch(/alarms requires metrics/i)
  })
})
