import type { FetchResult, PluginRegistration, SourceContext } from './types.js'
import {
  deserializeError,
  serializeError,
  SANDBOX_CALL_TIMEOUT_MS,
  type MainToWorker,
  type SandboxOp,
  type WorkerToMain
} from './sandbox.js'

const REGISTER_KEY = '__media_plugin_register'

/** Ambient same-origin Web Worker APIs that untrusted plugin bundles must not access directly. */
const BLOCKED_WORKER_GLOBALS = [
  'indexedDB',
  'fetch',
  'XMLHttpRequest',
  'WebSocket',
  'EventSource',
  'caches',
  'BroadcastChannel',
  'importScripts',
  'Worker',
  'SharedWorker'
] as const

function lockdownWorkerGlobals(): void {
  const g = globalThis as Record<string, unknown>
  for (const name of BLOCKED_WORKER_GLOBALS) {
    try {
      Object.defineProperty(g, name, {
        value: undefined,
        writable: false,
        configurable: false
      })
    } catch {
      try {
        g[name] = undefined
      } catch {
        // Non-writable host property; best effort.
      }
    }
  }
  const nav = g.navigator as Record<string, unknown> | undefined
  if (nav && typeof nav === 'object') {
    try {
      Object.defineProperty(nav, 'storage', {
        value: undefined,
        writable: false,
        configurable: false
      })
    } catch {
      // Ignore if navigator.storage is non-configurable.
    }
  }
}

/**
 * Runs inside a plugin Web Worker. Receives `{type:'load'}` with the bundle
 * code, evals it to capture the registration, then serves `{type:'call'}`
 * invocations. The plugin's `SourceContext` (fetch/cache/preferences) is
 * served by posting requests back to the main thread and awaiting replies —
 * functions cannot cross postMessage, so the worker never holds the real
 * implementations.
 *
 * The `deps` seam keeps this testable in-process (Node has no Worker).
 */
export interface PluginWorkerHostDeps {
  post?(msg: WorkerToMain): void
  onMessage?(handler: (msg: MainToWorker) => void): void
  /** a DOM parser to expose to plugins (the app injects linkedom's DOMParser) */
  domParser?: unknown
  /**
   * Lock down dangerous ambient worker globals (`indexedDB`, `fetch`, etc.)
   * before evaluating plugin code. Defaults to `true` when running inside a
   * real worker (no injected `post`/`onMessage` test seam).
   */
  lockdownGlobals?: boolean
}

export function runPluginWorkerHost(deps: PluginWorkerHostDeps = {}): void {
  const hostGlobal = globalThis as unknown as {
    postMessage?: (m: unknown) => void
    onmessage?: ((ev: { data: MainToWorker }) => void) | null
  }
  const nativePostMessage = typeof hostGlobal.postMessage === 'function' ? hostGlobal.postMessage.bind(globalThis) : undefined
  const post =
    deps.post ??
    ((msg: WorkerToMain) => {
      if (!nativePostMessage) throw new Error('worker postMessage unavailable')
      nativePostMessage(msg)
    })
  const onMessage =
    deps.onMessage ??
    ((handler: (msg: MainToWorker) => void) => {
      hostGlobal.onmessage = (ev) => handler(ev.data)
    })

  const shouldLockdown = deps.lockdownGlobals ?? (!deps.post && !deps.onMessage)
  if (shouldLockdown) lockdownWorkerGlobals()

  if (deps.domParser) (globalThis as Record<string, unknown>).DOMParser = deps.domParser

  let registration: PluginRegistration | undefined
  let loaded = false
  let nextCid = 1
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: unknown): void; timer: ReturnType<typeof setTimeout> }>()

  function rpc(sourceId: string, op: SandboxOp, args: unknown[]): Promise<unknown> {
    const cid = nextCid++
    return new Promise((resolve, reject) => {
      // Reap unanswered requests: if the main thread never replies (crash,
      // terminated app), the entry would leak and the plugin call hang.
      const timer = setTimeout(() => {
        pending.delete(cid)
        reject(new Error(`ctx ${op} timed out`))
      }, SANDBOX_CALL_TIMEOUT_MS)
      pending.set(cid, {
        resolve: (value) => {
          clearTimeout(timer)
          resolve(value)
        },
        reject: (error) => {
          clearTimeout(timer)
          reject(error)
        },
        timer
      })
      try {
        post({ type: 'req', cid, sourceId, op, args })
      } catch (e) {
        clearTimeout(timer)
        pending.delete(cid)
        reject(e)
      }
    })
  }

  function makeCtx(sourceId: string): SourceContext {
    return {
      fetch: (url, init) => rpc(sourceId, 'fetch', [url, init]) as Promise<FetchResult>,
      cache: {
        withCache: async <T>(key: string, ttlMs: number, compute: () => Promise<T>): Promise<T> => {
          const hit = await rpc(sourceId, 'cacheGet', [key])
          if (hit !== undefined) return hit as T
          const value = await compute()
          await rpc(sourceId, 'cacheSet', [key, ttlMs, value])
          return value
        }
      },
      preferences: {
        get: <T>(key: string) => rpc(sourceId, 'prefsGet', [key]) as Promise<T | undefined>,
        getWithDefault: <T>(key: string, fallback: T) => rpc(sourceId, 'prefsGetWithDefault', [key, fallback]) as Promise<T>,
        set: (key, value) => rpc(sourceId, 'prefsSet', [key, value]) as Promise<void>
      }
    }
  }

  const SOURCE_METHODS = ['search', 'getMedia', 'getEpisodes', 'getChapterContent', 'getStreams', 'getHomeSections', 'getHomeSection'] as const

  onMessage((msg) => {
    if (msg.type === 'load') {
      if (loaded) {
        post({ type: 'loadError', message: 'plugin worker already loaded' })
        return
      }
      loaded = true
      try {
        const captured: PluginRegistration[] = []
        const prev = (globalThis as Record<string, unknown>)[REGISTER_KEY]
        ;(globalThis as Record<string, unknown>)[REGISTER_KEY] = (reg: PluginRegistration) => captured.push(reg)
        try {
          // eslint-disable-next-line no-new-func
          new Function(msg.code)()
        } finally {
          if (prev === undefined) delete (globalThis as Record<string, unknown>)[REGISTER_KEY]
          else (globalThis as Record<string, unknown>)[REGISTER_KEY] = prev
        }
        if (captured.length !== 1) throw new Error('plugin did not register exactly once')
        registration = captured[0]!
        const infos = registration.sources.map((s) => ({
          id: s.id,
          name: s.name,
          mediaTypes: s.mediaTypes,
          ...(s.lang ? { lang: s.lang } : {}),
          methods: SOURCE_METHODS.filter((m) => typeof s[m] === 'function')
        }))
        post({ type: 'ready', manifest: registration.manifest, sources: infos })
      } catch (e) {
        post({ type: 'loadError', message: String(e) })
      }
      return
    }

    if (msg.type === 'res') {
      const call = pending.get(msg.cid)
      if (!call) return
      pending.delete(msg.cid)
      clearTimeout(call.timer)
      if (msg.ok) call.resolve(msg.value)
      else call.reject(deserializeError(msg.error))
      return
    }

    if (msg.type === 'call') {
      const { cid, sourceId, method, args } = msg
      void (async () => {
        try {
          // Plugin code shares this worker and can forge MainToWorker messages:
          // only Source API methods may ever be invoked here.
          if (!(SOURCE_METHODS as readonly string[]).includes(method)) {
            throw new Error(`source method not allowed: ${method}`)
          }
          const source = registration?.sources.find((s) => s.id === sourceId)
          if (!source) throw new Error(`unknown source: ${sourceId}`)
          const fn = (source as unknown as Record<string, unknown>)[method]
          if (typeof fn !== 'function') throw new Error(`source ${sourceId} has no method ${method}`)
          const value = await (fn as (...a: unknown[]) => Promise<unknown>).call(source, makeCtx(sourceId), ...args)
          post({ type: 'result', cid, ok: true, value })
        } catch (e) {
          post({ type: 'result', cid, ok: false, error: serializeError(e) })
        }
      })()
    }
  })
}
