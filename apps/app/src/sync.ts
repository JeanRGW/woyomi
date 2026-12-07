import { FetchResultSchema, type LibraryStore, type LibraryStoreWriteMethod } from '@woyomi/core'
import { createTimeoutSignal, hasOwn } from './compat'

export interface SyncConfig {
  server: string
  user: string
  token: string
}

const SYNC_TIMEOUT_MS = 15_000

export function syncConfigured(config: SyncConfig): boolean {
  return config.server.trim() !== '' && config.user.trim() !== ''
}

function syncUrl(config: SyncConfig): string {
  const base = config.server.trim().replace(/\/+$/, '')
  let parsed: URL
  try {
    parsed = new URL(base)
  } catch {
    throw new Error(`invalid sync server URL: ${base}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('sync server URL must use http or https')
  }
  return `${base}/api/sync/${encodeURIComponent(config.user.trim())}`
}

async function syncRequest(
  config: SyncConfig,
  verb: 'push' | 'pull',
  opts: { method?: 'PUT'; body?: string; signal?: AbortSignal } = {}
): Promise<string> {
  const url = syncUrl(config)
  const headers: Record<string, string> = {}
  if (opts.body !== undefined) headers['content-type'] = 'application/json'
  if (config.token.trim()) headers.authorization = `Bearer ${config.token.trim()}`

  const invoke = typeof window !== 'undefined' ? window.__TAURI_INTERNALS__?.invoke : undefined
  if (invoke) {
    if (opts.signal?.aborted) throw new Error('sync aborted')
    const raw = await invoke('fetch_url', {
      args: {
        url,
        method: opts.method ?? 'GET',
        headers,
        body: opts.body,
        allowPrivate: true
      }
    })
    const parsed = FetchResultSchema.safeParse(raw)
    if (!parsed.success) throw new Error(typeof raw === 'string' ? raw : 'sync fetch_url returned an invalid response')
    if (parsed.data.status < 200 || parsed.data.status >= 300) {
      throw new Error(`sync ${verb} -> HTTP ${parsed.data.status}`)
    }
    return parsed.data.body
  }

  const timeout = createTimeoutSignal(SYNC_TIMEOUT_MS, opts.signal)
  try {
    const init: RequestInit = {
      ...(opts.method ? { method: opts.method } : {}),
      headers,
      ...(opts.body !== undefined ? { body: opts.body } : {}),
      signal: timeout.signal
    }
    const res = await fetch(url, init)
    if (!res.ok) throw new Error(`sync ${verb} -> HTTP ${res.status}`)
    return await res.text()
  } finally {
    timeout.cleanup()
  }
}

export async function pushSync(store: LibraryStore, config: SyncConfig, signal?: AbortSignal): Promise<void> {
  const body = await store.exportJson()
  const merged = await syncRequest(config, 'push', { method: 'PUT', body, signal })
  // The server merges its stored state with our payload and returns the result;
  // adopting it keeps our local copy in step with any concurrent edits.
  await store.importJson(merged)
}

export async function pullSync(store: LibraryStore, config: SyncConfig, signal?: AbortSignal): Promise<void> {
  const payload = await syncRequest(config, 'pull', { signal })
  await store.importJson(payload)
}

/** Manual mutations that should be synced; NOT importJson (sync adopts via that). */
const WRITE_METHODS: Record<LibraryStoreWriteMethod, true> = {
  add: true,
  updateStatus: true,
  remove: true,
  setSeen: true,
  setSeenMany: true,
  unsetSeen: true,
  unsetSeenMany: true,
  addHistory: true,
  removeHistory: true
}

/**
 * Wrap a store so every successful local library mutation marks it dirty, which
 * the auto-sync loop turns into a push. Failed writes do not schedule a push,
 * and reads and importJson pass through: reads have nothing to sync, and
 * importJson is what push/pull use to adopt the server result — wrapping it
 * would push↔adopt eternally. The `Record` above fails to compile when a new
 * `LibraryStoreWriteMethod` is added without updating this list.
 */
export function makeSyncingStore(store: LibraryStore, markDirty: () => void): LibraryStore {
  return new Proxy(store, {
    get(target, prop, receiver) {
      const method = Reflect.get(target, prop, receiver)
      if (typeof prop === 'string' && hasOwn(WRITE_METHODS, prop)) {
        return ((...args: never[]) => {
          const result = (method as (...a: never[]) => unknown).apply(target, args)
          if (result instanceof Promise) {
            return result.then((value) => {
              markDirty()
              return value
            })
          }
          markDirty()
          return result
        }) as never
      }
      return method
    }
  })
}

const DEBOUNCE_MS = 1500

export interface AutoSyncDeps {
  getConfig: () => Promise<SyncConfig>
  /** Lazily resolved so the caller can wrap its store after starting auto-sync. */
  getStore: () => LibraryStore
  isEnabled: () => Promise<boolean>
}

/**
 * Wire auto-sync into the app: a serialized startup pull (adopting changes from
 * other devices) plus a debounced, serialized push whenever the store is marked
 * dirty by a local write. Failed pushes keep the dirty flag and retry when the
 * device comes back online or returns to the foreground.
 */
export function startAutoSync(deps: AutoSyncDeps): { stop: () => void; markDirty: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  let dirty = false
  let chain: Promise<void> = Promise.resolve()
  const stopController = new AbortController()

  const serialize = (task: () => Promise<void>): void => {
    chain = chain.then(task, task).catch(() => undefined)
  }

  const flushPush = (): void => {
    serialize(async () => {
      if (stopped || !dirty) return
      if (!(await deps.isEnabled())) return
      const config = await deps.getConfig()
      if (!syncConfigured(config)) return
      // Clear dirty before pushing; if another write arrives during the push
      // or the push fails, dirty is set back to true.
      dirty = false
      try {
        await pushSync(deps.getStore(), config, stopController.signal)
      } catch {
        dirty = true
      }
    })
  }

  const schedulePush = (): void => {
    if (stopped) return
    dirty = true
    clearTimeout(timer)
    timer = setTimeout(flushPush, DEBOUNCE_MS)
  }

  const onOnline = (): void => {
    if (dirty && !stopped) flushPush()
  }

  const onVisibility = (): void => {
    if (dirty && !stopped && typeof document !== 'undefined' && document.visibilityState === 'visible') {
      flushPush()
    }
  }

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('online', onOnline)
  }
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', onVisibility)
  }

  serialize(async () => {
    if (stopped || !(await deps.isEnabled())) return
    const config = await deps.getConfig()
    if (!syncConfigured(config)) return
    await pullSync(deps.getStore(), config, stopController.signal).catch(() => undefined)
  })

  return {
    markDirty: schedulePush,
    stop() {
      stopped = true
      clearTimeout(timer)
      stopController.abort()
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('online', onOnline)
      }
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibility)
      }
    }
  }
}
