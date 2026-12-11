/**
 * With `configValidationMode: error`, a configuration that does not match the schema stops the
 * command with an error that says what to fix. It is the user's error, not the Framework's, so it
 * prints as its message alone, without a stack trace.
 */

const { default: ConfigSchemaHandler } =
  await import('../../../../../lib/classes/config-schema-handler/index.js')

const handlerFor = (configValidationMode) =>
  new ConfigSchemaHandler({ service: { configValidationMode } })

describe('ConfigSchemaHandler#handleErrorMessages', () => {
  test('throws a validation error without a stack trace in error mode', () => {
    let error
    try {
      handlerFor('error').handleErrorMessages([
        "at 'sandboxes.api': unrecognized property 'timeout'",
      ])
    } catch (caught) {
      error = caught
    }

    expect(error).toMatchObject({
      code: 'INVALID_NON_SCHEMA_COMPLIANT_CONFIGURATION',
    })
    expect(error.message).toContain(
      "at 'sandboxes.api': unrecognized property 'timeout'",
    )
    expect(error.stack).toBeUndefined()
  })

  test('lists every message when there are several', () => {
    expect(() =>
      handlerFor('error').handleErrorMessages([
        "at 'sandboxes.api': unrecognized property 'timeout'",
        "at root: unrecognized property 'bogus'",
      ]),
    ).toThrow(
      /unrecognized property 'timeout'\n\s+at root: unrecognized property 'bogus'/,
    )
  })
})
