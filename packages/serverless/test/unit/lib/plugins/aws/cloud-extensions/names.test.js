import {
  profileName,
  profileDescription,
} from '../../../../../../lib/plugins/aws/cloud-extensions/names.js'

// Cloud Extensions' profile name pattern and length (AWS::CloudExtensions::Profile)
const PROFILE_NAME_REGEX = /^[a-z][a-z0-9]+([_-][a-z0-9]+)*$/

describe('test/unit/lib/plugins/aws/cloud-extensions/names.test.js', () => {
  describe('profileName', () => {
    it('names the provider set <service>-<stage>', () => {
      expect(profileName('myapp', 'dev')).toBe('myapp-dev')
    })

    it('names another set <service>-<stage>-<function>', () => {
      expect(profileName('myapp', 'dev', 'billing')).toBe('myapp-dev-billing')
    })

    it('lowercases and replaces other characters with a dash', () => {
      expect(profileName('My_App', 'dev')).toBe('my-app-dev')
    })

    it('collapses each run of other characters into one dash and trims dashes', () => {
      expect(profileName('my__app..x', 'Dev', '--Hello World--')).toBe(
        'my-app-x-dev-hello-world',
      )
    })

    it('drops the dash after a one-character first part, which the name pattern does not allow', () => {
      // Service names match ^[a-zA-Z][0-9a-zA-Z-]+$, so x-api is one
      expect(profileName('x-api', 'dev')).toBe('xapi-dev')
      expect(profileName('X_api', 'dev', 'fn')).toBe('xapi-dev-fn')
    })

    it('truncates a name past 32 characters to 25 characters, a dash and an md5 prefix', () => {
      // Full normalized name: abcdefghijklmnopqrstuvw-x-dev-orders (36)
      expect(profileName('abcdefghijklmnopqrstuvw-x', 'dev', 'orders')).toBe(
        'abcdefghijklmnopqrstuvw-x-f2a3b4',
      )
    })

    it('strips a dash that ends the 25-character cut before adding the hash', () => {
      // Full normalized name: abcdefghijklmnopqrst-dev-processorders12 (40);
      // its first 25 characters end with a dash
      const name = profileName('abcdefghijklmnopqrst', 'dev', 'processorders12')
      expect(name).toBe('abcdefghijklmnopqrst-dev-1aacd2')
      expect(name).not.toContain('--')
    })

    it('keeps a name of exactly 32 characters as it is', () => {
      const name = profileName('abcdefghijklmnopqrstuvwxy', 'dev', 'ab')
      expect(name).toBe('abcdefghijklmnopqrstuvwxy-dev-ab')
      expect(name).toHaveLength(32)
    })

    it('produces names that match the Cloud Extensions profile name pattern', () => {
      const samples = [
        ['myapp', 'dev'],
        ['My_App', 'dev'],
        ['service', 'prod', 'Billing_Handler'],
        ['a-b', 'dev'],
        ['X-api', 'dev', 'fn'],
        ['my-service-with-a-long-name', 'production', 'processAllTheOrders'],
        ['abcdefghijklmnopqrst', 'dev', 'processorders12'],
        ['svc', 'dev-eu', 'fn.with.dots'],
        ['svc', 'v2', '123handler'],
      ]
      for (const [service, stage, functionName] of samples) {
        const name = profileName(service, stage, functionName)
        expect(name).toMatch(PROFILE_NAME_REGEX)
        expect(name.length).toBeGreaterThanOrEqual(2)
        expect(name.length).toBeLessThanOrEqual(32)
      }
    })
  })

  describe('profileDescription', () => {
    it('lists the functions that use the profile', () => {
      expect(profileDescription('myapp', 'dev', ['api', 'worker'])).toBe(
        'Managed by Serverless Framework for myapp-dev: api, worker',
      )
    })

    it('cuts the list past 256 characters at a whole function name and counts the rest', () => {
      const functions = Array.from(
        { length: 40 },
        (_, index) => `function${String(index).padStart(2, '0')}`,
      )
      const description = profileDescription('myapp', 'dev', functions)

      expect(description.length).toBeLessThanOrEqual(256)
      expect(description).toMatch(
        /^Managed by Serverless Framework for myapp-dev: function00, function01, .*, and \d+ more$/,
      )
      const [, list, more] = description.match(
        /^Managed by Serverless Framework for myapp-dev: (.*), and (\d+) more$/,
      )
      const listed = list.split(', ')
      expect(listed).toEqual(functions.slice(0, listed.length))
      expect(listed.length + Number(more)).toBe(functions.length)
      // As many names as fit: one more would pass 256 characters
      const withOneMore = `Managed by Serverless Framework for myapp-dev: ${functions
        .slice(0, listed.length + 1)
        .join(', ')}, and ${Number(more) - 1} more`
      expect(withOneMore.length).toBeGreaterThan(256)
    })

    it('keeps a description of exactly 256 characters whole', () => {
      const prefix = 'Managed by Serverless Framework for myapp-dev: '
      const functionName = 'f'.repeat(256 - prefix.length)
      expect(profileDescription('myapp', 'dev', [functionName])).toBe(
        `${prefix}${functionName}`,
      )
    })
  })
})
