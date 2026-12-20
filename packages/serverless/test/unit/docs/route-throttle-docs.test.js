import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

// Checks the published per-route throttling contract (spec
// docs/specs/aws-api-gateway-route-throttling.md, BEH-04 to BEH-06). Review
// the wording itself as well as running this test.
const docsDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../../docs/sf/providers/aws',
)
const read = (file) => fs.readFileSync(path.join(docsDir, file), 'utf8')
const collapse = (text) => text.replace(/\s+/g, ' ')

const throttleSection = (file) => {
  const doc = read(file)
  const start = doc.indexOf('## Per-route throttling')
  expect(start).toBeGreaterThan(-1)
  const end = doc.indexOf('\n## ', start + 1)
  return collapse(doc.slice(start, end < 0 ? undefined : end))
}

// The commented `throttle` blocks of the configuration reference, one per
// event type, as plain text.
const referenceComment = (marker) => {
  const lines = read('guide/serverless.yml.md').split('\n')
  const blocks = []
  lines.forEach((line, index) => {
    if (!line.includes('# Per-route stage throttle')) return
    const block = []
    for (let i = index; lines[i]?.trim().startsWith('#'); i++)
      block.push(lines[i].trim().replace(/^#\s?/, ''))
    blocks.push(collapse(block.join(' ')))
  })
  const block = blocks.find((text) => text.includes(marker))
  expect(block).toBeDefined()
  return block
}

const eventDocs = [
  {
    name: 'REST',
    file: 'events/apigateway.md',
    eventType: 'http',
    stage: /on the REST API stage/,
    external: '`provider.apiGateway.restApiId`',
    catchAll: /an `ANY` method/,
  },
  {
    name: 'HTTP',
    file: 'events/http-api.md',
    eventType: 'httpApi',
    stage: /on the HTTP API's `\$default` stage/,
    external: '`provider.httpApi.id`',
    catchAll: /`ANY` and `\$default` routes/,
  },
]

describe.each(eventDocs)('$name event docs', (doc) => {
  it('BEH-04: state the throttle contract with an object example', () => {
    const section = throttleSection(doc.file)
    expect(section).toContain(`- ${doc.eventType}:`)
    expect(section).toMatch(/throttle: rateLimit: [\d.]+ burstLimit: \d+/)
    expect(section).toContain('`rateLimit` (requests per second')
    expect(section).toContain('`burstLimit` (an integer token-bucket capacity)')
    expect(section).toMatch(doc.stage)
    expect(section).toContain('does not require an API key')
    expect(section).toContain('best-effort basis')
    expect(section).toContain('HTTP 429 responses')
    expect(section).toContain('not supported on an externally managed')
    expect(section).toContain(doc.external)
    expect(section).toMatch(doc.catchAll)
  })

  it('BEH-06: state that a full deployment is required', () => {
    expect(throttleSection(doc.file)).toContain(
      'Deploy the service to apply changes; `deploy function` does not update the API stage.',
    )
  })
})

it('BEH-05: REST docs and reference separate stage and usage plan throttles', () => {
  const section = throttleSection('events/apigateway.md')
  expect(section).toContain('separate from the API-key usage plan throttle')
  expect(section).toContain('rather than applied per client')
  expect(section).toContain('not as a guaranteed ceiling')

  expect(referenceComment('ANY methods')).toContain(
    'Best effort, not per-client; separate from API key usage-plan throttling.',
  )
})

it.each(['ANY methods', 'ANY/$default routes'])(
  'BEH-06: the configuration reference requires a full deployment (%s)',
  (marker) => {
    expect(referenceComment(marker)).toContain('requires a full deployment')
  },
)
