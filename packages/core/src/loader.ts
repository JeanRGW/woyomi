import type { PluginRegistration } from './types.js'

const REGISTER_KEY = '__media_plugin_register'

/**
 * Executes a plugin bundle (a self-contained IIFE produced by plugin-builder).
 * The bundle calls `globalThis.__media_plugin_register({ manifest, sources })`
 * which we install here for the duration of evaluation.
 *
 * Execution uses `new Function`, which has no access to this module's scope, so
 * a runaway plugin globals-stomping is limited to its bundle file's own global
 * assignments. Runtime plugin execution happens in a Web Worker sandbox
 * (sandbox.ts); this sync evaluator is used by plugin-builder at build time and
 * by unit/smoke fixtures.
 */
export function loadBundle(code: string): PluginRegistration {
  const captured: PluginRegistration[] = []
  const globals = globalThis as Record<string, unknown>
  const prev = globals[REGISTER_KEY]

  const register = (registration: PluginRegistration) => {
    captured.push(registration)
  }

  try {
    globals[REGISTER_KEY] = register
    // eslint-disable-next-line no-new-func
    new Function(code)()
    if (captured.length !== 1) fail('plugin did not register exactly once')
    return captured[0]!
  } finally {
    if (prev === undefined) delete globals[REGISTER_KEY]
    else globals[REGISTER_KEY] = prev
  }
}

function fail(msg: string): never {
  throw new Error(msg)
}
