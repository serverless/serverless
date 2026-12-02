/**
 * A JSON Schema `pattern` that matches one of `values` in any case. It uses the standard `pattern`
 * keyword, which the config validator always applies, and spells each letter as a character class
 * because `pattern` takes no flags.
 *
 * @param {string[]} values
 * @returns {string}
 */
export const anyCasePattern = (values) =>
  `^(?:${values
    .map((value) =>
      value.replace(/[a-z]/gi, (c) => `[${c.toUpperCase()}${c.toLowerCase()}]`),
    )
    .join('|')})$`
