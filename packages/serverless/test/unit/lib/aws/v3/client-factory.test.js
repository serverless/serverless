import { jest } from '@jest/globals'

jest.unstable_mockModule('@serverless/util', () => ({
  addProxyToAwsClient: jest.fn((client) => client),
}))

jest.unstable_mockModule('../../../../../lib/aws/s3-acceleration.js', () => ({
  shouldS3Accelerate: jest.fn(() => false),
}))

const { getNamespaceForService, canonicalizeServiceName, pascalCase } =
  await import('../../../../../lib/aws/v3/client-factory.js')

import * as LambdaMicrovmsNS from '@aws-sdk/client-lambda-microvms'
import * as LambdaNS from '@aws-sdk/client-lambda'

describe('client-factory', () => {
  describe('getNamespaceForService', () => {
    it('resolves LambdaMicrovms to the @aws-sdk/client-lambda-microvms namespace', () => {
      const ns = getNamespaceForService('LambdaMicrovms')
      expect(ns).toBe(LambdaMicrovmsNS)
    })

    it('LambdaMicrovms namespace exposes ListManagedMicrovmImageVersionsCommand', () => {
      const ns = getNamespaceForService('LambdaMicrovms')
      expect(typeof ns.ListManagedMicrovmImageVersionsCommand).toBe('function')
    })

    it('resolves Lambda to the @aws-sdk/client-lambda namespace (regression)', () => {
      const ns = getNamespaceForService('Lambda')
      expect(ns).toBe(LambdaNS)
    })

    it('resolves CloudExtensions to a namespace exposing CloudExtensionsClient', () => {
      const ns = getNamespaceForService('CloudExtensions')
      expect(ns).toBeDefined()
      expect(typeof ns.CloudExtensionsClient).toBe('function')
    })

    it.each(['getExtension', 'listExtensionVersions', 'getProfileEntry'])(
      'CloudExtensions namespace exposes the command for %s',
      (method) => {
        const ns = getNamespaceForService('CloudExtensions')
        expect(typeof ns[`${pascalCase(method)}Command`]).toBe('function')
      },
    )

    it('resolves SSM to a namespace exposing SSMClient and GetParameterCommand', () => {
      const ns = getNamespaceForService('SSM')
      expect(ns).toBeDefined()
      expect(typeof ns.SSMClient).toBe('function')
      expect(typeof ns[`${pascalCase('getParameter')}Command`]).toBe('function')
    })

    it.each([
      'describeSubnets',
      'describeInternetGateways',
      'describeNetworkInterfaces',
      'describeAddresses',
    ])('resolves EC2 to a namespace exposing EC2Client and %s', (method) => {
      const ns = getNamespaceForService('EC2')
      expect(ns).toBeDefined()
      expect(typeof ns.EC2Client).toBe('function')
      expect(typeof ns[`${pascalCase(method)}Command`]).toBe('function')
    })

    it('returns undefined for an unknown service', () => {
      expect(getNamespaceForService('NonExistentService')).toBeUndefined()
    })
  })

  describe('pascalCase', () => {
    it('converts listManagedMicrovmImageVersions to ListManagedMicrovmImageVersions', () => {
      expect(pascalCase('listManagedMicrovmImageVersions')).toBe(
        'ListManagedMicrovmImageVersions',
      )
    })
  })

  describe('canonicalizeServiceName', () => {
    it('passes LambdaMicrovms through unchanged', () => {
      expect(canonicalizeServiceName('LambdaMicrovms')).toBe('LambdaMicrovms')
    })
  })
})
