import type {
  CachedMediaPage,
  Episode,
  HistoryEntry,
  LibraryEntry,
  LibraryStatus,
  LibraryStore,
  Media,
  MediaPageCache,
  PluginStoredBundle,
  PluginStore,
  PreferencesApi,
  PreferenceValue,
  ProgressEntry,
  SyncEdits,
  SyncPayload
} from './types.js'
import { mergeSyncPayload, parseSyncPayload } from './sync-merge.js'

const EMPTY_TOMBSTONES: SyncEdits = { entries: [], progress: [], history: [] }
const TOMBSTONES_KEY = '__app/sync.tombstones'

function nextTimestamp(previous?: number): number {
  const now = Date.now()
  return previous !== undefined && now <= previous ? previous + 1 : now
}

/** In-memory store used for tests and non-persistent scenarios. */
export class MemoryStore implements LibraryStore {
  private entries = new Map<string, LibraryEntry>()
  private progress = new Map<string, ProgressEntry>()
  private history = new Map<string, HistoryEntry>()
  private tombEntries = new Map<string, number>()
  private tombProgress = new Map<string, number>()
  private tombHistory = new Map<string, number>()

  async add(media: Media, status: LibraryStatus): Promise<void> {
    const prev = this.entries.get(media.id)
    const prevTs = Math.max(prev?.updatedAt ?? prev?.addedAt ?? -Infinity, this.tombEntries.get(media.id) ?? -Infinity)
    const ts = nextTimestamp(Number.isFinite(prevTs) ? prevTs : undefined)
    this.entries.set(media.id, { media, status, addedAt: prev?.addedAt ?? ts, updatedAt: ts })
    this.tombEntries.delete(media.id)
  }

  async updateStatus(mediaId: string, status: LibraryStatus): Promise<void> {
    const entry = this.entries.get(mediaId)
    if (entry) {
      const ts = nextTimestamp(entry.updatedAt ?? entry.addedAt)
      this.entries.set(mediaId, { ...entry, status, updatedAt: ts })
    }
  }

  async remove(mediaId: string): Promise<void> {
    // Removing from the library leaves progress/history intact (Aniyomi/Mihon behavior).
    const prev = this.entries.get(mediaId)
    const prevTs = Math.max(prev?.updatedAt ?? prev?.addedAt ?? -Infinity, this.tombEntries.get(mediaId) ?? -Infinity)
    const ts = nextTimestamp(Number.isFinite(prevTs) ? prevTs : undefined)
    this.entries.delete(mediaId)
    this.tombEntries.set(mediaId, ts)
  }

  async get(mediaId: string): Promise<LibraryEntry | undefined> {
    return this.entries.get(mediaId)
  }

  async list(): Promise<LibraryEntry[]> {
    return [...this.entries.values()].sort((a, b) => b.addedAt - a.addedAt)
  }

  async setSeen(mediaId: string, episodeId: string): Promise<void> {
    await this.setSeenMany(mediaId, [episodeId])
  }

  async setSeenMany(mediaId: string, episodeIds: string[]): Promise<void> {
    if (episodeIds.length === 0) return
    const existing = this.progress.get(mediaId)
    const seen = new Set(existing?.seenEpisodeIds ?? [])
    for (const id of episodeIds) seen.add(id)
    const prevTs = Math.max(existing?.updatedAt ?? -Infinity, this.tombProgress.get(mediaId) ?? -Infinity)
    const ts = nextTimestamp(Number.isFinite(prevTs) ? prevTs : undefined)
    this.progress.set(mediaId, { mediaId, seenEpisodeIds: [...seen], updatedAt: ts })
    this.tombProgress.delete(mediaId)
  }

  async unsetSeen(mediaId: string, episodeId: string): Promise<void> {
    await this.unsetSeenMany(mediaId, [episodeId])
  }

  async unsetSeenMany(mediaId: string, episodeIds: string[]): Promise<void> {
    if (episodeIds.length === 0) return
    const existing = this.progress.get(mediaId)
    if (!existing) return
    const seen = new Set(existing.seenEpisodeIds)
    for (const id of episodeIds) seen.delete(id)
    const prevTs = Math.max(existing.updatedAt, this.tombProgress.get(mediaId) ?? -Infinity)
    const ts = nextTimestamp(prevTs)
    if (seen.size === 0) {
      this.progress.delete(mediaId)
      this.tombProgress.set(mediaId, ts)
    } else {
      this.progress.set(mediaId, { mediaId, seenEpisodeIds: [...seen], updatedAt: ts })
    }
  }

  async getProgress(mediaId: string): Promise<ProgressEntry | undefined> {
    return this.progress.get(mediaId)
  }

  async addHistory(media: Media, episode: Episode): Promise<void> {
    const existing = this.history.get(episode.id)
    const prevTs = Math.max(existing?.openedAt ?? -Infinity, this.tombHistory.get(episode.id) ?? -Infinity)
    const ts = nextTimestamp(Number.isFinite(prevTs) ? prevTs : undefined)
    this.history.set(episode.id, { media, episode, openedAt: ts })
    this.tombHistory.delete(episode.id)
  }

  async listHistory(): Promise<HistoryEntry[]> {
    return [...this.history.values()].sort((a, b) => b.openedAt - a.openedAt)
  }

  async removeHistory(episodeId: string): Promise<void> {
    const existing = this.history.get(episodeId)
    const prevTs = Math.max(existing?.openedAt ?? -Infinity, this.tombHistory.get(episodeId) ?? -Infinity)
    const ts = nextTimestamp(Number.isFinite(prevTs) ? prevTs : undefined)
    this.history.delete(episodeId)
    this.tombHistory.set(episodeId, ts)
  }

  async exportJson(): Promise<string> {
    return JSON.stringify(this.snapshot())
  }

  async importJson(json: string): Promise<void> {
    const merged = mergeSyncPayload(this.snapshot(), parseSyncPayload(json))
    this.entries = new Map(merged.entries.map((e) => [e.media.id, e]))
    this.progress = new Map(merged.progress.map((p) => [p.mediaId, p]))
    this.history = new Map(merged.history.map((h) => [h.episode.id, h]))
    this.tombEntries = new Map(merged.tombstones.entries.map((t) => [t.id, t.deletedAt]))
    this.tombProgress = new Map(merged.tombstones.progress.map((t) => [t.id, t.deletedAt]))
    this.tombHistory = new Map(merged.tombstones.history.map((t) => [t.id, t.deletedAt]))
  }

  private snapshot(): SyncPayload {
    return {
      version: 1,
      entries: [...this.entries.values()],
      progress: [...this.progress.values()],
      history: [...this.history.values()],
      tombstones: {
        entries: [...this.tombEntries].map(([id, deletedAt]) => ({ id, deletedAt })),
        progress: [...this.tombProgress].map(([id, deletedAt]) => ({ id, deletedAt })),
        history: [...this.tombHistory].map(([id, deletedAt]) => ({ id, deletedAt }))
      }
    }
  }
}

/** In-memory plugin store used for tests and non-persistent scenarios. */
export class MemoryPluginStore implements PluginStore {
  private bundles = new Map<string, PluginStoredBundle>()

  async list(): Promise<PluginStoredBundle[]> {
    return [...this.bundles.values()]
  }

  async get(id: string): Promise<PluginStoredBundle | undefined> {
    return this.bundles.get(id)
  }

  async save(bundle: PluginStoredBundle): Promise<void> {
    this.bundles.set(bundle.id, bundle)
  }

  async remove(id: string): Promise<void> {
    this.bundles.delete(id)
  }
}

/** In-memory per-source preferences; the default backend when none is configured. */
export class MemoryPreferencesApi implements PreferencesApi {
  private prefs = new Map<string, PreferenceValue>()

  async get<T extends PreferenceValue>(sourceId: string, key: string): Promise<T | undefined> {
    return this.prefs.get(`${sourceId}\u0000${key}`) as T | undefined
  }

  async getWithDefault<T extends PreferenceValue>(sourceId: string, key: string, fallback: T): Promise<T> {
    return (await this.get<T>(sourceId, key)) ?? fallback
  }

  async set(sourceId: string, key: string, value: PreferenceValue): Promise<void> {
    this.prefs.set(`${sourceId}\u0000${key}`, value)
  }
}

function indexDBOpen(name: string, version: number): IDBOpenDBRequest {
  if (!globalThis.indexedDB) {
    throw new Error('IndexedDB is unavailable in this browser context')
  }
  return globalThis.indexedDB.open(name, version)
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'))
  })
}

/** Resolves only when the transaction actually commits to disk; rejects on both error and abort (e.g. quota exceeded). */
function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'))
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'))
  })
}

function readTombstonesInTx(prefStore: IDBObjectStore): Promise<SyncEdits> {
  return request<{ value: SyncEdits } | undefined>(prefStore.get(TOMBSTONES_KEY)).then(
    (row) => row?.value ?? { entries: [], progress: [], history: [] }
  )
}

function findTombstoneTs(tombstones: SyncEdits, kind: 'entries' | 'progress' | 'history', id: string): number | undefined {
  return tombstones[kind].find((t) => t.id === id)?.deletedAt
}

/**
 * IndexedDB-backed store used by the web (no-server) build.
 * Object stores: `library` (key = media id), `progress` (key = media id),
 * `history` (key = `${mediaId}/${episodeId}`), `preferences`, `plugins`.
 */
export class IndexedDbStore implements LibraryStore {
  static readonly DB_NAME = 'woyomi'
  static readonly VERSION = 4

  private dbPromise: Promise<IDBDatabase> | undefined

  constructor(private dbName = IndexedDbStore.DB_NAME) {}

  private db(): Promise<IDBDatabase> {
    if (!this.dbPromise) {
      this.dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
        let req: IDBOpenDBRequest
        try {
          req = indexDBOpen(this.dbName, IndexedDbStore.VERSION)
        } catch (err) {
          this.dbPromise = undefined
          reject(err instanceof Error ? err : new Error(String(err)))
          return
        }
        req.onerror = () => {
          this.dbPromise = undefined
          reject(req.error ?? new Error('failed to open IndexedDB'))
        }
        req.onblocked = () => {
          this.dbPromise = undefined
          reject(new Error('IndexedDB upgrade blocked by another tab'))
        }
        req.onsuccess = () => {
          const database = req.result
          // Another tab may bump the version or the OS (iOS/mobile Chrome) may
          // forcibly close an idle handle; drop the cached promise so the next
          // call reconnects cleanly.
          database.onversionchange = () => {
            database.close()
            this.dbPromise = undefined
          }
          database.onclose = () => {
            this.dbPromise = undefined
          }
          resolve(database)
        }
        req.onupgradeneeded = () => {
          const db = req.result
          if (!db.objectStoreNames.contains('library')) db.createObjectStore('library', { keyPath: 'id' })
          if (!db.objectStoreNames.contains('progress')) db.createObjectStore('progress', { keyPath: 'mediaId' })
          if (!db.objectStoreNames.contains('history')) db.createObjectStore('history', { keyPath: 'key' })
          if (!db.objectStoreNames.contains('preferences')) db.createObjectStore('preferences', { keyPath: 'key' })
          if (!db.objectStoreNames.contains('plugins')) db.createObjectStore('plugins', { keyPath: 'id' })
          if (!db.objectStoreNames.contains('mediaPages')) db.createObjectStore('mediaPages', { keyPath: 'id' })
        }
      })
    }
    return this.dbPromise
  }

  /**
   * Serializes mutations: several methods are read-modify-write across
   * object stores (meta + tombstones), and interleaved concurrent writes would
   * lose updates.
   */
  private writeLock: Promise<unknown> = Promise.resolve()

  private withWriteLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.writeLock.then(fn, fn)
    this.writeLock = next.catch(() => undefined)
    return next
  }

  /** Reuses this store's open IndexedDB handle; shares the library DB file. */
  pluginStore(): IndexedDbPluginStore {
    return new IndexedDbPluginStore(this.db.bind(this))
  }

  /** Reuses this store's open IndexedDB handle; shares the library DB file. */
  preferencesApi(): IndexedDbPreferencesApi {
    return new IndexedDbPreferencesApi(this.db.bind(this))
  }

  /** Reuses this store's open IndexedDB handle; shares the library DB file. */
  mediaPageCache(): IndexedDbMediaPageCache {
    return new IndexedDbMediaPageCache(this.db.bind(this))
  }

  async add(media: Media, status: LibraryStatus): Promise<void> {
    return this.withWriteLock(async () => {
      const db = await this.db()
      const tx = db.transaction(['library', 'preferences'], 'readwrite')
      const done = txDone(tx)
      const libStore = tx.objectStore('library')
      const prefStore = tx.objectStore('preferences')
      const [existingRow, tombstones] = await Promise.all([
        request<{ meta: LibraryEntry } | undefined>(libStore.get(media.id)),
        readTombstonesInTx(prefStore)
      ])
      const existing = existingRow?.meta
      const prevTs = Math.max(
        existing?.updatedAt ?? existing?.addedAt ?? -Infinity,
        findTombstoneTs(tombstones, 'entries', media.id) ?? -Infinity
      )
      const ts = nextTimestamp(Number.isFinite(prevTs) ? prevTs : undefined)
      const meta: LibraryEntry = { ...existing, media, status, addedAt: existing?.addedAt ?? ts, updatedAt: ts }
      libStore.put({ id: media.id, meta })
      const nextEntries = tombstones.entries.filter((x) => x.id !== media.id)
      if (nextEntries.length !== tombstones.entries.length) {
        prefStore.put({ key: TOMBSTONES_KEY, value: { ...tombstones, entries: nextEntries } })
      }
      await done
    })
  }

  async updateStatus(mediaId: string, status: LibraryStatus): Promise<void> {
    await this.updateMeta(mediaId, (meta) => ({
      ...meta,
      status,
      updatedAt: nextTimestamp(meta.updatedAt ?? meta.addedAt)
    }))
  }

  async remove(mediaId: string): Promise<void> {
    return this.withWriteLock(async () => {
      const db = await this.db()
      // Removing from the library leaves progress/history intact (Aniyomi/Mihon behavior).
      const tx = db.transaction(['library', 'preferences'], 'readwrite')
      const done = txDone(tx)
      const libStore = tx.objectStore('library')
      const prefStore = tx.objectStore('preferences')
      const [existingRow, tombstones] = await Promise.all([
        request<{ meta: LibraryEntry } | undefined>(libStore.get(mediaId)),
        readTombstonesInTx(prefStore)
      ])
      const existing = existingRow?.meta
      const prevTs = Math.max(
        existing?.updatedAt ?? existing?.addedAt ?? -Infinity,
        findTombstoneTs(tombstones, 'entries', mediaId) ?? -Infinity
      )
      const ts = nextTimestamp(Number.isFinite(prevTs) ? prevTs : undefined)
      libStore.delete(mediaId)
      const list = tombstones.entries.filter((x) => x.id !== mediaId)
      list.push({ id: mediaId, deletedAt: ts })
      prefStore.put({ key: TOMBSTONES_KEY, value: { ...tombstones, entries: list } })
      await done
    })
  }

  async get(mediaId: string): Promise<LibraryEntry | undefined> {
    const db = await this.db()
    return request<{ meta: LibraryEntry } | undefined>(db.transaction('library', 'readonly').objectStore('library').get(mediaId)).then((row) => row?.meta)
  }

  async list(): Promise<LibraryEntry[]> {
    const db = await this.db()
    const rows = await request<{ meta: LibraryEntry }[]>(db.transaction('library', 'readonly').objectStore('library').getAll())
    return rows.map((r) => r.meta).sort((a, b) => b.addedAt - a.addedAt)
  }

  async setSeen(mediaId: string, episodeId: string): Promise<void> {
    await this.setSeenMany(mediaId, [episodeId])
  }

  async setSeenMany(mediaId: string, episodeIds: string[]): Promise<void> {
    if (episodeIds.length === 0) return
    return this.withWriteLock(async () => {
      const db = await this.db()
      const tx = db.transaction(['progress', 'preferences'], 'readwrite')
      const done = txDone(tx)
      const progStore = tx.objectStore('progress')
      const prefStore = tx.objectStore('preferences')
      const [existing, tombstones] = await Promise.all([
        request<ProgressEntry | undefined>(progStore.get(mediaId)),
        readTombstonesInTx(prefStore)
      ])
      const seen = new Set(existing?.seenEpisodeIds ?? [])
      for (const id of episodeIds) seen.add(id)
      const prevTs = Math.max(existing?.updatedAt ?? -Infinity, findTombstoneTs(tombstones, 'progress', mediaId) ?? -Infinity)
      const ts = nextTimestamp(Number.isFinite(prevTs) ? prevTs : undefined)
      const row: ProgressEntry = { mediaId, seenEpisodeIds: [...seen], updatedAt: ts }
      progStore.put(row)
      const nextProgress = tombstones.progress.filter((x) => x.id !== mediaId)
      if (nextProgress.length !== tombstones.progress.length) {
        prefStore.put({ key: TOMBSTONES_KEY, value: { ...tombstones, progress: nextProgress } })
      }
      await done
    })
  }

  async unsetSeen(mediaId: string, episodeId: string): Promise<void> {
    await this.unsetSeenMany(mediaId, [episodeId])
  }

  async unsetSeenMany(mediaId: string, episodeIds: string[]): Promise<void> {
    if (episodeIds.length === 0) return
    return this.withWriteLock(async () => {
      const db = await this.db()
      const tx = db.transaction(['progress', 'preferences'], 'readwrite')
      const done = txDone(tx)
      const progStore = tx.objectStore('progress')
      const prefStore = tx.objectStore('preferences')
      const [existing, tombstones] = await Promise.all([
        request<ProgressEntry | undefined>(progStore.get(mediaId)),
        readTombstonesInTx(prefStore)
      ])
      if (!existing) {
        await done
        return
      }
      const seen = new Set(existing.seenEpisodeIds)
      for (const id of episodeIds) seen.delete(id)
      const prevTs = Math.max(existing.updatedAt, findTombstoneTs(tombstones, 'progress', mediaId) ?? -Infinity)
      const ts = nextTimestamp(prevTs)
      if (seen.size === 0) {
        progStore.delete(mediaId)
        const list = tombstones.progress.filter((x) => x.id !== mediaId)
        list.push({ id: mediaId, deletedAt: ts })
        prefStore.put({ key: TOMBSTONES_KEY, value: { ...tombstones, progress: list } })
      } else {
        progStore.put({ mediaId, seenEpisodeIds: [...seen], updatedAt: ts })
      }
      await done
    })
  }

  async getProgress(mediaId: string): Promise<ProgressEntry | undefined> {
    const db = await this.db()
    return request<ProgressEntry | undefined>(db.transaction('progress', 'readonly').objectStore('progress').get(mediaId))
  }

  async addHistory(media: Media, episode: Episode): Promise<void> {
    return this.withWriteLock(async () => {
      const db = await this.db()
      const tx = db.transaction(['history', 'preferences'], 'readwrite')
      const done = txDone(tx)
      const histStore = tx.objectStore('history')
      const prefStore = tx.objectStore('preferences')
      const [existing, tombstones] = await Promise.all([
        request<{ openedAt: number } | undefined>(histStore.get(episode.id)),
        readTombstonesInTx(prefStore)
      ])
      const prevTs = Math.max(existing?.openedAt ?? -Infinity, findTombstoneTs(tombstones, 'history', episode.id) ?? -Infinity)
      const ts = nextTimestamp(Number.isFinite(prevTs) ? prevTs : undefined)
      histStore.put({ key: episode.id, media, episode, openedAt: ts })
      const nextHistory = tombstones.history.filter((x) => x.id !== episode.id)
      if (nextHistory.length !== tombstones.history.length) {
        prefStore.put({ key: TOMBSTONES_KEY, value: { ...tombstones, history: nextHistory } })
      }
      await done
    })
  }

  async listHistory(): Promise<HistoryEntry[]> {
    const db = await this.db()
    const rows = await request<Array<{ media: Media; episode: Episode; openedAt: number }>>(
      db.transaction('history', 'readonly').objectStore('history').getAll()
    )
    return rows.map((r) => ({ media: r.media, episode: r.episode, openedAt: r.openedAt })).sort((a, b) => b.openedAt - a.openedAt)
  }

  async removeHistory(episodeId: string): Promise<void> {
    return this.withWriteLock(async () => {
      const db = await this.db()
      const tx = db.transaction(['history', 'preferences'], 'readwrite')
      const done = txDone(tx)
      const histStore = tx.objectStore('history')
      const prefStore = tx.objectStore('preferences')
      const [existing, tombstones] = await Promise.all([
        request<{ openedAt: number } | undefined>(histStore.get(episodeId)),
        readTombstonesInTx(prefStore)
      ])
      const prevTs = Math.max(existing?.openedAt ?? -Infinity, findTombstoneTs(tombstones, 'history', episodeId) ?? -Infinity)
      const ts = nextTimestamp(Number.isFinite(prevTs) ? prevTs : undefined)
      histStore.delete(episodeId)
      const list = tombstones.history.filter((x) => x.id !== episodeId)
      list.push({ id: episodeId, deletedAt: ts })
      prefStore.put({ key: TOMBSTONES_KEY, value: { ...tombstones, history: list } })
      await done
    })
  }

  async exportJson(): Promise<string> {
    return this.withWriteLock(async () => JSON.stringify(await this.snapshot()))
  }

  async importJson(json: string): Promise<void> {
    return this.withWriteLock(async () => {
      const incoming = parseSyncPayload(json)
      const db = await this.db()
      // Perform read-merge-write across all 4 stores in a single atomic transaction
      // so concurrent tabs or quota failures can never leave partial state.
      const tx = db.transaction(['library', 'progress', 'history', 'preferences'], 'readwrite')
      const done = txDone(tx)
      const ls = tx.objectStore('library')
      const ps = tx.objectStore('progress')
      const hs = tx.objectStore('history')
      const prefs = tx.objectStore('preferences')
      const [libRows, progressRows, histRows, tombRow] = await Promise.all([
        request<Array<{ meta: LibraryEntry }>>(ls.getAll()),
        request<ProgressEntry[]>(ps.getAll()),
        request<Array<{ media: Media; episode: Episode; openedAt: number }>>(hs.getAll()),
        request<{ value: SyncEdits } | undefined>(prefs.get(TOMBSTONES_KEY))
      ])
      const current: SyncPayload = {
        version: 1,
        entries: libRows.map((r) => r.meta).sort((a, b) => b.addedAt - a.addedAt),
        progress: progressRows,
        history: histRows.map((r) => ({ media: r.media, episode: r.episode, openedAt: r.openedAt })).sort((a, b) => b.openedAt - a.openedAt),
        tombstones: tombRow?.value ?? { ...EMPTY_TOMBSTONES }
      }
      const merged = mergeSyncPayload(current, incoming)
      const mergedEntries = new Set(merged.entries.map((e) => e.media.id))
      const mergedProgress = new Set(merged.progress.map((p) => p.mediaId))
      const mergedHistory = new Set(merged.history.map((h) => h.episode.id))
      for (const e of current.entries) if (!mergedEntries.has(e.media.id)) ls.delete(e.media.id)
      for (const p of current.progress) if (!mergedProgress.has(p.mediaId)) ps.delete(p.mediaId)
      for (const h of current.history) if (!mergedHistory.has(h.episode.id)) hs.delete(h.episode.id)
      for (const e of merged.entries) ls.put({ id: e.media.id, meta: e })
      for (const p of merged.progress) ps.put(p)
      for (const h of merged.history) hs.put({ key: h.episode.id, ...h })
      prefs.put({ key: TOMBSTONES_KEY, value: merged.tombstones })
      await done
    })
  }

  private async snapshot(): Promise<SyncPayload> {
    const db = await this.db()
    const tx = db.transaction(['library', 'progress', 'history', 'preferences'], 'readonly')
    const [libRows, progressRows, histRows, tombRow] = await Promise.all([
      request<Array<{ meta: LibraryEntry }>>(tx.objectStore('library').getAll()),
      request<ProgressEntry[]>(tx.objectStore('progress').getAll()),
      request<Array<{ media: Media; episode: Episode; openedAt: number }>>(tx.objectStore('history').getAll()),
      request<{ value: SyncEdits } | undefined>(tx.objectStore('preferences').get(TOMBSTONES_KEY))
    ])
    return {
      version: 1,
      entries: libRows.map((r) => r.meta).sort((a, b) => b.addedAt - a.addedAt),
      progress: progressRows,
      history: histRows.map((r) => ({ media: r.media, episode: r.episode, openedAt: r.openedAt })).sort((a, b) => b.openedAt - a.openedAt),
      tombstones: tombRow?.value ?? { entries: [], progress: [], history: [] }
    }
  }

  private async updateMeta(mediaId: string, updater: (meta: LibraryEntry) => LibraryEntry): Promise<void> {
    return this.withWriteLock(async () => {
      const db = await this.db()
      const tx = db.transaction('library', 'readwrite')
      const done = txDone(tx)
      const libStore = tx.objectStore('library')
      const row = await request<{ meta: LibraryEntry } | undefined>(libStore.get(mediaId))
      if (!row?.meta) {
        await done
        return
      }
      libStore.put({ id: mediaId, meta: updater(row.meta) })
      await done
    })
  }
}

/** Local, non-syncing cache of media details and episode lists. */
export class IndexedDbMediaPageCache implements MediaPageCache {
  constructor(private db: () => Promise<IDBDatabase>) {}

  async list(): Promise<CachedMediaPage[]> {
    const db = await this.db()
    const rows = await request<Array<{ page: CachedMediaPage }>>(db.transaction('mediaPages', 'readonly').objectStore('mediaPages').getAll())
    return rows.map((row) => row.page)
  }

  async get(mediaId: string): Promise<CachedMediaPage | undefined> {
    const db = await this.db()
    const row = await request<{ page: CachedMediaPage } | undefined>(db.transaction('mediaPages', 'readonly').objectStore('mediaPages').get(mediaId))
    return row?.page
  }

  async save(mediaId: string, page: CachedMediaPage): Promise<void> {
    const db = await this.db()
    const tx = db.transaction('mediaPages', 'readwrite')
    const done = txDone(tx)
    tx.objectStore('mediaPages').put({ id: mediaId, page })
    await done
  }

  async remove(mediaId: string): Promise<void> {
    const db = await this.db()
    const tx = db.transaction('mediaPages', 'readwrite')
    const done = txDone(tx)
    tx.objectStore('mediaPages').delete(mediaId)
    await done
  }
}

/** `PluginStore` over the `plugins` object store of the same IndexedDB database. */
export class IndexedDbPluginStore implements PluginStore {
  constructor(private db: () => Promise<IDBDatabase>) {}

  async list(): Promise<PluginStoredBundle[]> {
    const db = await this.db()
    const rows = await request<PluginStoredBundle[]>(db.transaction('plugins', 'readonly').objectStore('plugins').getAll())
    return rows
  }

  async get(id: string): Promise<PluginStoredBundle | undefined> {
    const db = await this.db()
    return request<PluginStoredBundle | undefined>(db.transaction('plugins', 'readonly').objectStore('plugins').get(id))
  }

  async save(bundle: PluginStoredBundle): Promise<void> {
    const db = await this.db()
    const tx = db.transaction('plugins', 'readwrite')
    const done = txDone(tx)
    tx.objectStore('plugins').put(bundle)
    await done
  }

  async remove(id: string): Promise<void> {
    const db = await this.db()
    const tx = db.transaction('plugins', 'readwrite')
    const done = txDone(tx)
    tx.objectStore('plugins').delete(id)
    await done
  }
}

/** `PreferencesApi` over the `preferences` object store of the same IndexedDB database. */
export class IndexedDbPreferencesApi implements PreferencesApi {
  constructor(private db: () => Promise<IDBDatabase>) {}

  async get<T extends PreferenceValue>(sourceId: string, key: string): Promise<T | undefined> {
    const db = await this.db()
    const row = await request<{ value: PreferenceValue } | undefined>(
      db.transaction('preferences', 'readonly').objectStore('preferences').get(`${sourceId}/${key}`)
    )
    return row?.value as T | undefined
  }

  async getWithDefault<T extends PreferenceValue>(sourceId: string, key: string, fallback: T): Promise<T> {
    return (await this.get<T>(sourceId, key)) ?? fallback
  }

  async set(sourceId: string, key: string, value: PreferenceValue): Promise<void> {
    const db = await this.db()
    const tx = db.transaction('preferences', 'readwrite')
    const done = txDone(tx)
    tx.objectStore('preferences').put({ key: `${sourceId}/${key}`, value })
    await done
  }
}
