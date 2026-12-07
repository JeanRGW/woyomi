import type { CacheApi } from './types.js'

const DEFAULT_MAX_ENTRIES = 500

export class TTLCache implements CacheApi {
  private store = new Map<string, { expiresAt: number; value: unknown }>()
  private inflight = new Map<string, Promise<unknown>>()

  constructor(
    private ttlMs = 5 * 60_000,
    private maxEntries = DEFAULT_MAX_ENTRIES
  ) {}

  get<T>(key: string): T | undefined {
    const hit = this.store.get(key)
    if (!hit) return undefined
    if (hit.expiresAt <= Date.now()) {
      this.store.delete(key)
      return undefined
    }
    // Refresh insertion order for LRU eviction.
    this.store.delete(key)
    this.store.set(key, hit)
    return hit.value as T
  }

  set<T>(key: string, value: T, ttlMs = this.ttlMs): void {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      this.store.delete(key)
      return
    }
    const now = Date.now()
    this.store.delete(key)
    this.store.set(key, { expiresAt: now + ttlMs, value })
    this.evict(now)
  }

  async withCache<T>(key: string, ttlMs: number, compute: () => Promise<T>): Promise<T> {
    const hit = this.get<T>(key)
    if (hit !== undefined) return hit
    const pending = this.inflight.get(key)
    if (pending) return pending as Promise<T>
    const promise = (async () => {
      const value = await compute()
      this.set(key, value, ttlMs)
      return value
    })().finally(() => {
      if (this.inflight.get(key) === promise) this.inflight.delete(key)
    })
    this.inflight.set(key, promise)
    return promise
  }

  clear(): void {
    this.store.clear()
    this.inflight.clear()
  }

  private evict(now: number): void {
    if (this.store.size <= this.maxEntries) return
    for (const [key, entry] of this.store) {
      if (entry.expiresAt <= now) this.store.delete(key)
    }
    while (this.store.size > this.maxEntries) {
      const oldest = this.store.keys().next().value
      if (oldest === undefined) break
      this.store.delete(oldest)
    }
  }
}
