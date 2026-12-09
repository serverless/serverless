'use strict'

import {
  DEFAULT_RUNTIMES,
  MIN_NODE_MAJOR_VERSION,
  MIN_PYTHON_MINOR_VERSION,
} from './constants.js'

/**
 * The language a web app is written in, read from its `entry`: Python when a
 * `.py` file name ends the entry or comes before a `:` (`src/main.py:app`,
 * also when malformed: `src/main.py`, `asgi:src/main.py:app`), so validation
 * reports a Python entry's syntax rather than treating it as a Node.js file.
 * Else Node.js, as for every web app before Python. Total on malformed
 * config.
 *
 * @param {object} [webApp] - a `webApps.<name>` entry
 * @returns {'node'|'python'}
 */
export const getWebAppLanguage = (webApp) =>
  typeof webApp?.entry === 'string' && /\.py(:|$)/.test(webApp.entry)
    ? 'python'
    : 'node'

/** The language a runtime identifier other than `language`'s belongs to. */
export const otherLanguage = (language) =>
  language === 'python' ? 'node' : 'python'

/**
 * A Lambda runtime identifier Web Functions run for the language: Node.js 24
 * or newer (`nodejs<major>.x`), or Python 3.15 or newer (`python3.<minor>`),
 * so a newer version works without a Framework release; Lambda rejects one it
 * does not support yet at deploy.
 *
 * @param {unknown} runtime
 * @param {'node'|'python'} [language]
 * @returns {boolean}
 */
export const isSupportedRuntime = (runtime, language = 'node') => {
  if (language === 'python') {
    const match = /^python3\.([1-9][0-9]*)$/.exec(runtime)
    return Boolean(match) && Number(match[1]) >= MIN_PYTHON_MINOR_VERSION
  }
  const match = /^nodejs([1-9][0-9]*)\.x$/.exec(runtime)
  return Boolean(match) && Number(match[1]) >= MIN_NODE_MAJOR_VERSION
}

/**
 * The runtime a web app runs on: its own `runtime`, else `provider.runtime`
 * when that is a supported one of the web app's language, else the
 * language's default (`nodejs24.x`, `python3.15`). A `provider.runtime` the
 * functions use (an older version, another language) is left to them,
 * without a warning: a Python `provider.runtime` never switches a Node.js web
 * app.
 *
 * @param {object} [webApp] - a `webApps.<name>` entry
 * @param {unknown} providerRuntime - `provider.runtime`
 * @returns {unknown} a string, unless the web app's own `runtime` is not one
 */
export const getWebAppRuntime = (webApp, providerRuntime) => {
  const language = getWebAppLanguage(webApp)
  return (
    webApp?.runtime ??
    (isSupportedRuntime(providerRuntime, language)
      ? providerRuntime
      : DEFAULT_RUNTIMES[language])
  )
}
