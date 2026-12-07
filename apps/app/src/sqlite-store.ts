import Database from '@tauri-apps/plugin-sql'
import type { z } from 'zod'
import type { CachedMediaPage, MediaPageCache, PluginStore, PluginStoredBundle, PreferencesApi, PreferenceValue } from '@woyomi/core'
import type { LibraryEntry, LibraryStatus, Media, Episode, HistoryEntry, ProgressEntry, SyncEdits, SyncPayload } from '@woyomi/core'
import {
  HistoryEntrySchema,
  LibraryEntrySchema,
  mergeSyncPayload,
  parseSyncPayload,
  ProgressEntrySchema,
  SyncEditsSchema
} from '@woyomi/core'
import type { LibraryStore } from '@woyomi/core'
import type { DownloadRecord, DownloadStore } from './downloads'

function nextTimestamp(previous?: number): number {
  const now = Date.now()
  return previous !== undefined && now <= previous ? previous + 1 : now
}

/** Parse a persisted row against its protocol schema; skip (and log) corrupt rows instead of crashing list paths. */
function safeParseRow<S extends z.ZodTypeAny>(schema: S, json: string, label: string): z.infer<S> | undefined {
  try {
    const parsed = schema.safeParse(JSON.parse(json))
    if (parsed.success) return parsed.data
    console.warn(`sqlite-store: skipping invalid ${label} row`)
  } catch {
    console.warn(`sqlite-store: skipping corrupt ${label} row`)
  }
  return undefined
}

/** Parse a persisted row with no schema (app-owned shapes); skip corrupt rows instead of crashing. */
function parseJsonRow<T>(json: string, label: string): T | undefined {
  try {
    return JSON.parse(json) as T
  } catch {
    console.warn(`sqlite-store: skipping corrupt ${label} row`)
    return undefined
  }
}

/**
 * SQLite-backed LibraryStore for the Tauri native build, via tauri-plugin-sql
 * (raw SQL, no ORM). Tables mirror the IndexedDB shapes. Values are stored as
 * JSON strings; rows are keyed the same way as the web build.
 */
export class SqliteStore implements LibraryStore {
  private dbPromise: Promise<Database> | undefined
  private writeLock: Promise<unknown> = Promise.resolve()

  /**
   * Serializes mutations: several methods are read-modify-write (meta +
   * tombstone blob), and interleaved concurrent writes would lose updates.
   */
  private withWriteLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.writeLock.then(fn, fn)
    this.writeLock = next.catch(() => undefined)
    return next
  }

  constructor(private path = 'sqlite:woyomi.db') {}

  private db(): Promise<Database> {
    if (!this.dbPromise) {
      this.dbPromise = Database.load(this.path)
        .then(async (db) => {
          // WAL + busy_timeout prevent SQLITE_BUSY under concurrent downloads/prefs/sync
          // and reduce flash fsync wear on mobile. Best-effort for test doubles.
          await db.execute('PRAGMA journal_mode = WAL').catch(() => undefined)
          await db.execute('PRAGMA synchronous = NORMAL').catch(() => undefined)
          await db.execute('PRAGMA busy_timeout = 5000').catch(() => undefined)
          await db.execute(`CREATE TABLE IF NOT EXISTS library (
          id TEXT PRIMARY KEY,
          meta TEXT NOT NULL
        )`)
          await db.execute(`CREATE TABLE IF NOT EXISTS progress (
          media_id TEXT PRIMARY KEY,
          seen TEXT NOT NULL
        )`)
          await db.execute(`CREATE TABLE IF NOT EXISTS history (
          episode_id TEXT PRIMARY KEY,
          row TEXT NOT NULL
        )`)
          await db.execute(`CREATE TABLE IF NOT EXISTS preferences (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        )`)
          await db.execute(`CREATE TABLE IF NOT EXISTS plugins (
          id TEXT PRIMARY KEY,
          bundle TEXT NOT NULL
        )`)
          await db.execute(`CREATE TABLE IF NOT EXISTS downloads (
          id TEXT PRIMARY KEY,
          row TEXT NOT NULL
        )`)
          await db.execute(`CREATE TABLE IF NOT EXISTS media_pages (
          id TEXT PRIMARY KEY,
          row TEXT NOT NULL
        )`)
          return db
        })
        .catch((err) => {
          // Never permanently cache a failed open: allow subsequent retries.
          this.dbPromise = undefined
          throw err
        })
    }
    return this.dbPromise
  }

  async add(media: Media, status: LibraryStatus): Promise<void> {
    return this.withWriteLock(async () => {
      const db = await this.db()
      const existing = await this.get(media.id)
      const tombstones = await this.readTombstones()
      const tombTs = tombstones.entries.find((t) => t.id === media.id)?.deletedAt
      const prevTs = Math.max(existing?.updatedAt ?? existing?.addedAt ?? -Infinity, tombTs ?? -Infinity)
      const ts = nextTimestamp(Number.isFinite(prevTs) ? prevTs : undefined)
      const meta: LibraryEntry = { media, status, addedAt: existing?.addedAt ?? ts, updatedAt: ts }
      await db.execute('INSERT OR REPLACE INTO library (id, meta) VALUES ($1, $2)', [media.id, JSON.stringify(meta)])
      await this.clearTombstone('entries', media.id)
    })
  }

  async updateStatus(mediaId: string, status: LibraryStatus): Promise<void> {
    return this.withWriteLock(async () => {
      const meta = await this.get(mediaId)
      if (!meta) return
      const db = await this.db()
      const ts = nextTimestamp(meta.updatedAt ?? meta.addedAt)
      const updated: LibraryEntry = { ...meta, status, updatedAt: ts }
      await db.execute('INSERT OR REPLACE INTO library (id, meta) VALUES ($1, $2)', [mediaId, JSON.stringify(updated)])
    })
  }

  async remove(mediaId: string): Promise<void> {
    return this.withWriteLock(async () => {
      // Removing from the library leaves progress/history intact (Aniyomi/Mihon behavior).
      const db = await this.db()
      const existing = await this.get(mediaId)
      const prevTs = existing?.updatedAt ?? existing?.addedAt
      await db.execute('DELETE FROM library WHERE id = $1', [mediaId])
      await this.putTombstone('entries', mediaId, prevTs)
    })
  }

  async get(mediaId: string): Promise<LibraryEntry | undefined> {
    const db = await this.db()
    const rows = await db.select<Array<{ meta: string }>>('SELECT meta FROM library WHERE id = $1', [mediaId])
    return rows[0] ? safeParseRow(LibraryEntrySchema, rows[0].meta, 'library') : undefined
  }

  async list(): Promise<LibraryEntry[]> {
    const db = await this.db()
    const rows = await db.select<Array<{ meta: string }>>('SELECT meta FROM library')
    return rows
      .map((r) => safeParseRow(LibraryEntrySchema, r.meta, 'library'))
      .filter((entry): entry is LibraryEntry => entry !== undefined)
      .sort((a, b) => b.addedAt - a.addedAt)
  }

  async setSeen(mediaId: string, episodeId: string): Promise<void> {
    await this.setSeenMany(mediaId, [episodeId])
  }

  async setSeenMany(mediaId: string, episodeIds: string[]): Promise<void> {
    if (episodeIds.length === 0) return
    return this.withWriteLock(async () => {
      const existing = await this.getProgress(mediaId)
      const tombstones = await this.readTombstones()
      const tombTs = tombstones.progress.find((t) => t.id === mediaId)?.deletedAt
      const seen = new Set(existing?.seenEpisodeIds ?? [])
      for (const id of episodeIds) seen.add(id)
      const prevTs = Math.max(existing?.updatedAt ?? -Infinity, tombTs ?? -Infinity)
      const ts = nextTimestamp(Number.isFinite(prevTs) ? prevTs : undefined)
      const progress: ProgressEntry = { mediaId, seenEpisodeIds: [...seen], updatedAt: ts }
      const db = await this.db()
      await db.execute('INSERT OR REPLACE INTO progress (media_id, seen) VALUES ($1, $2)', [mediaId, JSON.stringify(progress)])
      await this.clearTombstone('progress', mediaId)
    })
  }

  async unsetSeen(mediaId: string, episodeId: string): Promise<void> {
    await this.unsetSeenMany(mediaId, [episodeId])
  }

  async unsetSeenMany(mediaId: string, episodeIds: string[]): Promise<void> {
    if (episodeIds.length === 0) return
    return this.withWriteLock(async () => {
      const existing = await this.getProgress(mediaId)
      if (!existing) return
      const seen = new Set(existing.seenEpisodeIds)
      for (const id of episodeIds) seen.delete(id)
      const db = await this.db()
      if (seen.size === 0) {
        await db.execute('DELETE FROM progress WHERE media_id = $1', [mediaId])
        await this.putTombstone('progress', mediaId, existing.updatedAt)
      } else {
        const progress: ProgressEntry = { mediaId, seenEpisodeIds: [...seen], updatedAt: nextTimestamp(existing.updatedAt) }
        await db.execute('INSERT OR REPLACE INTO progress (media_id, seen) VALUES ($1, $2)', [mediaId, JSON.stringify(progress)])
      }
    })
  }

  async getProgress(mediaId: string): Promise<ProgressEntry | undefined> {
    const db = await this.db()
    const rows = await db.select<Array<{ seen: string }>>('SELECT seen FROM progress WHERE media_id = $1', [mediaId])
    return rows[0] ? safeParseRow(ProgressEntrySchema, rows[0].seen, 'progress') : undefined
  }

  async addHistory(media: Media, episode: Episode): Promise<void> {
    return this.withWriteLock(async () => {
      const db = await this.db()
      const rows = await db.select<Array<{ row: string }>>('SELECT row FROM history WHERE episode_id = $1', [episode.id])
      const existing = rows[0] ? safeParseRow(HistoryEntrySchema, rows[0].row, 'history') : undefined
      const tombstones = await this.readTombstones()
      const tombTs = tombstones.history.find((t) => t.id === episode.id)?.deletedAt
      const prevTs = Math.max(existing?.openedAt ?? -Infinity, tombTs ?? -Infinity)
      const ts = nextTimestamp(Number.isFinite(prevTs) ? prevTs : undefined)
      const entry: HistoryEntry = { media, episode, openedAt: ts }
      await db.execute('INSERT OR REPLACE INTO history (episode_id, row) VALUES ($1, $2)', [episode.id, JSON.stringify(entry)])
      await this.clearTombstone('history', episode.id)
    })
  }

  async listHistory(): Promise<HistoryEntry[]> {
    const db = await this.db()
    const rows = await db.select<Array<{ row: string }>>('SELECT row FROM history')
    return rows
      .map((r) => safeParseRow(HistoryEntrySchema, r.row, 'history'))
      .filter((entry): entry is HistoryEntry => entry !== undefined)
      .sort((a, b) => b.openedAt - a.openedAt)
  }

  async removeHistory(episodeId: string): Promise<void> {
    return this.withWriteLock(async () => {
      const db = await this.db()
      const rows = await db.select<Array<{ row: string }>>('SELECT row FROM history WHERE episode_id = $1', [episodeId])
      const existing = rows[0] ? safeParseRow(HistoryEntrySchema, rows[0].row, 'history') : undefined
      await db.execute('DELETE FROM history WHERE episode_id = $1', [episodeId])
      await this.putTombstone('history', episodeId, existing?.openedAt)
    })
  }

  async exportJson(): Promise<string> {
    return this.withWriteLock(async () => JSON.stringify(await this.readPayload()))
  }

  async importJson(json: string): Promise<void> {
    return this.withWriteLock(async () => {
      const incoming = parseSyncPayload(json)
      const current = await this.readPayload()
      const merged = mergeSyncPayload(current, incoming)
      const db = await this.db()
      const mergedEntries = new Set(merged.entries.map((e) => e.media.id))
      const mergedProgress = new Set(merged.progress.map((p) => p.mediaId))
      const mergedHistory = new Set(merged.history.map((h) => h.episode.id))
      // Persist tombstones alongside data so an interruption never resurrects
      // deleted rows on the next sync.
      await this.setTombstones(merged.tombstones)
      for (const e of merged.entries) await db.execute('INSERT OR REPLACE INTO library (id, meta) VALUES ($1, $2)', [e.media.id, JSON.stringify(e)])
      for (const e of current.entries) if (!mergedEntries.has(e.media.id)) await db.execute('DELETE FROM library WHERE id = $1', [e.media.id])
      for (const p of merged.progress) await db.execute('INSERT OR REPLACE INTO progress (media_id, seen) VALUES ($1, $2)', [p.mediaId, JSON.stringify(p)])
      for (const p of current.progress) if (!mergedProgress.has(p.mediaId)) await db.execute('DELETE FROM progress WHERE media_id = $1', [p.mediaId])
      for (const h of merged.history) await db.execute('INSERT OR REPLACE INTO history (episode_id, row) VALUES ($1, $2)', [h.episode.id, JSON.stringify(h)])
      for (const h of current.history) if (!mergedHistory.has(h.episode.id)) await db.execute('DELETE FROM history WHERE episode_id = $1', [h.episode.id])
    })
  }

  private async readPayload(): Promise<SyncPayload> {
    return {
      version: 1,
      entries: await this.list(),
      progress: await this.listProgress(),
      history: await this.listHistory(),
      tombstones: await this.readTombstones()
    }
  }

  private async listProgress(): Promise<ProgressEntry[]> {
    const db = await this.db()
    const rows = await db.select<Array<{ seen: string }>>('SELECT seen FROM progress')
    return rows
      .map((r) => safeParseRow(ProgressEntrySchema, r.seen, 'progress'))
      .filter((entry): entry is ProgressEntry => entry !== undefined)
  }

  // Tombstones live in the `preferences` table under a reserved key (no schema
  // change). Map is id -> deletedAt.
  private async readTombstones(): Promise<SyncEdits> {
    const db = await this.db()
    const rows = await db.select<Array<{ value: string }>>('SELECT value FROM preferences WHERE key = $1', ['__app/sync.tombstones'])
    return rows[0] ? (safeParseRow(SyncEditsSchema, rows[0].value, 'tombstones') ?? { entries: [], progress: [], history: [] }) : { entries: [], progress: [], history: [] }
  }

  private async setTombstones(t: SyncEdits): Promise<void> {
    const db = await this.db()
    await db.execute('INSERT OR REPLACE INTO preferences (key, value) VALUES ($1, $2)', ['__app/sync.tombstones', JSON.stringify(t)])
  }

  private async putTombstone(kind: 'entries' | 'progress' | 'history', id: string, prevLiveTs?: number): Promise<void> {
    const t = await this.readTombstones()
    const prevTombTs = t[kind].find((x) => x.id === id)?.deletedAt
    const maxPrev = Math.max(prevLiveTs ?? -Infinity, prevTombTs ?? -Infinity)
    const deletedAt = nextTimestamp(Number.isFinite(maxPrev) ? maxPrev : undefined)
    const list = t[kind].filter((x) => x.id !== id)
    list.push({ id, deletedAt })
    await this.setTombstones({ ...t, [kind]: list })
  }

  private async clearTombstone(kind: 'entries' | 'progress' | 'history', id: string): Promise<void> {
    const t = await this.readTombstones()
    const list = t[kind].filter((x) => x.id !== id)
    if (list.length !== t[kind].length) await this.setTombstones({ ...t, [kind]: list })
  }

  /** Reuses this store's database connection; shares the SQLite file. */
  pluginStore(): SqlitePluginStore {
    return new SqlitePluginStore(this.db.bind(this))
  }

  /** Reuses this store's database connection; shares the SQLite file. */
  preferencesApi(): SqlitePreferencesApi {
    return new SqlitePreferencesApi(this.db.bind(this))
  }

  /** Reuses this store's database connection; shares the SQLite file. */
  downloadStore(): SqliteDownloadStore {
    return new SqliteDownloadStore(this.db.bind(this))
  }

  /** Reuses this store's database connection; shares the SQLite file. */
  mediaPageCache(): SqliteMediaPageCache {
    return new SqliteMediaPageCache(this.db.bind(this))
  }
}

/** Local, non-syncing cache of media details and episode lists. */
export class SqliteMediaPageCache implements MediaPageCache {
  constructor(private db: () => Promise<Database>) {}

  async list(): Promise<CachedMediaPage[]> {
    const db = await this.db()
    const rows = await db.select<Array<{ row: string }>>('SELECT row FROM media_pages')
    return rows.map((row) => parseJsonRow<CachedMediaPage>(row.row, 'media page')).filter((page): page is CachedMediaPage => page !== undefined)
  }

  async get(mediaId: string): Promise<CachedMediaPage | undefined> {
    const db = await this.db()
    const rows = await db.select<Array<{ row: string }>>('SELECT row FROM media_pages WHERE id = $1', [mediaId])
    return rows[0] ? parseJsonRow<CachedMediaPage>(rows[0].row, 'media page') : undefined
  }

  async save(mediaId: string, page: CachedMediaPage): Promise<void> {
    const db = await this.db()
    await db.execute('INSERT OR REPLACE INTO media_pages (id, row) VALUES ($1, $2)', [mediaId, JSON.stringify(page)])
  }

  async remove(mediaId: string): Promise<void> {
    const db = await this.db()
    await db.execute('DELETE FROM media_pages WHERE id = $1', [mediaId])
  }
}

/** `DownloadStore` over the `downloads` table of the same SQLite database. */
export class SqliteDownloadStore implements DownloadStore {
  constructor(private db: () => Promise<Database>) {}

  async list(): Promise<DownloadRecord[]> {
    const db = await this.db()
    const rows = await db.select<Array<{ row: string }>>('SELECT row FROM downloads')
    return rows
      .map((item) => parseJsonRow<DownloadRecord>(item.row, 'download'))
      .filter((record): record is DownloadRecord => record !== undefined)
      .sort((a, b) => a.createdAt - b.createdAt)
  }

  async get(id: string): Promise<DownloadRecord | undefined> {
    const db = await this.db()
    const rows = await db.select<Array<{ row: string }>>('SELECT row FROM downloads WHERE id = $1', [id])
    return rows[0] ? parseJsonRow<DownloadRecord>(rows[0].row, 'download') : undefined
  }

  async save(record: DownloadRecord): Promise<void> {
    const db = await this.db()
    await db.execute('INSERT OR REPLACE INTO downloads (id, row) VALUES ($1, $2)', [record.id, JSON.stringify(record)])
  }

  async remove(id: string): Promise<void> {
    const db = await this.db()
    await db.execute('DELETE FROM downloads WHERE id = $1', [id])
  }
}

/** `PluginStore` over the `plugins` table of the same SQLite database. */
export class SqlitePluginStore implements PluginStore {
  constructor(private db: () => Promise<Database>) {}

  async list(): Promise<PluginStoredBundle[]> {
    const db = await this.db()
    const rows = await db.select<Array<{ bundle: string }>>('SELECT bundle FROM plugins')
    return rows.map((r) => parseJsonRow<PluginStoredBundle>(r.bundle, 'plugin')).filter((bundle): bundle is PluginStoredBundle => bundle !== undefined)
  }

  async get(id: string): Promise<PluginStoredBundle | undefined> {
    const db = await this.db()
    const rows = await db.select<Array<{ bundle: string }>>('SELECT bundle FROM plugins WHERE id = $1', [id])
    return rows[0] ? parseJsonRow<PluginStoredBundle>(rows[0].bundle, 'plugin') : undefined
  }

  async save(bundle: PluginStoredBundle): Promise<void> {
    const db = await this.db()
    await db.execute('INSERT OR REPLACE INTO plugins (id, bundle) VALUES ($1, $2)', [bundle.id, JSON.stringify(bundle)])
  }

  async remove(id: string): Promise<void> {
    const db = await this.db()
    await db.execute('DELETE FROM plugins WHERE id = $1', [id])
  }
}

/** `PreferencesApi` over the `preferences` table of the same SQLite database. */
export class SqlitePreferencesApi implements PreferencesApi {
  constructor(private db: () => Promise<Database>) {}

  async get<T extends PreferenceValue>(sourceId: string, key: string): Promise<T | undefined> {
    const db = await this.db()
    const rows = await db.select<Array<{ value: string }>>('SELECT value FROM preferences WHERE key = $1', [`${sourceId}/${key}`])
    return rows[0] ? parseJsonRow<T>(rows[0].value, 'preference') : undefined
  }

  async getWithDefault<T extends PreferenceValue>(sourceId: string, key: string, fallback: T): Promise<T> {
    return (await this.get<T>(sourceId, key)) ?? fallback
  }

  async set(sourceId: string, key: string, value: PreferenceValue): Promise<void> {
    const db = await this.db()
    await db.execute('INSERT OR REPLACE INTO preferences (key, value) VALUES ($1, $2)', [`${sourceId}/${key}`, JSON.stringify(value)])
  }
}
