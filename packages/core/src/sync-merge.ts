import { SyncPayloadSchema } from './protocol.js'
import type { HistoryEntry, LibraryEntry, ProgressEntry, SyncEdits, SyncPayload, SyncTombstone } from './types.js'

/**
 * Parse and validate a sync payload (server response or backup file).
 * Throws a descriptive error on malformed data instead of adopting it blindly.
 */
export function parseSyncPayload(json: string): SyncPayload {
  let raw: unknown
  try {
    raw = JSON.parse(json)
  } catch {
    throw new Error('invalid sync payload: malformed JSON')
  }
  const result = SyncPayloadSchema.safeParse(raw)
  if (!result.success) {
    const issue = result.error.issues[0]
    const where = issue?.path.join('.') ?? 'payload'
    throw new Error(`invalid sync payload: ${where} ${issue?.message ?? 'is invalid'}`)
  }
  return result.data
}

/** Last mutation time of a live record; legacy entries without `updatedAt` count as `addedAt`. */
function entryTs(e: LibraryEntry): number {
  return e.updatedAt ?? e.addedAt
}

function progressTs(p: ProgressEntry): number {
  return p.updatedAt
}

function historyTs(h: HistoryEntry): number {
  return h.openedAt
}

/** Deterministic tie-breaker so equal-timestamp merges are strictly commutative across devices. */
function compareEqual(a: unknown, b: unknown): number {
  const sa = JSON.stringify(a)
  const sb = JSON.stringify(b)
  return sa < sb ? -1 : sa > sb ? 1 : 0
}

function pickNewer<T>(a: T, tsA: number, b: T, tsB: number): T {
  if (tsB > tsA) return b
  if (tsA > tsB) return a
  return compareEqual(a, b) >= 0 ? a : b
}

/** Union tombstone lists by id, keeping the latest `deletedAt` per id. */
function mergeTombstoneLists(prev: SyncTombstone[], inc: SyncTombstone[], pruneBefore?: number): SyncTombstone[] {
  const byId = new Map<string, number>()
  for (const t of [...prev, ...inc]) {
    const kept = byId.get(t.id)
    if (kept === undefined || t.deletedAt > kept) byId.set(t.id, t.deletedAt)
  }
  const out: SyncTombstone[] = []
  for (const [id, deletedAt] of byId) {
    if (pruneBefore !== undefined && deletedAt < pruneBefore) continue
    out.push({ id, deletedAt })
  }
  return out
}

/** Fill missing collections so callers may pass partial payloads (older stored states, test fixtures). */
function normalize(p: SyncPayload): Required<Pick<SyncPayload, 'entries' | 'progress' | 'history' | 'tombstones'>> {
  return {
    entries: p.entries ?? [],
    progress: p.progress ?? [],
    history: p.history ?? [],
    tombstones: {
      entries: p.tombstones?.entries ?? [],
      progress: p.tombstones?.progress ?? [],
      history: p.tombstones?.history ?? []
    }
  }
}

export interface MergeSyncOptions {
  /** Drop tombstones strictly older than this epoch ms timestamp to bound payload size. */
  pruneBefore?: number
}

/**
 * Merge two full payloads with last-write-wins per record: a tombstone (deletion)
 * beats a live row only when it is strictly newer, and a newer live row
 * resurrects over an older tombstone. Progress uses the newest snapshot so
 * marking an episode unread is not undone by an older seen-id list.
 *
 * Equal-timestamp conflicts are broken deterministically so `merge(A, B)` and
 * `merge(B, A)` converge to the exact same state on every device.
 *
 * This is the single merge implementation shared by the sync server and every
 * `LibraryStore.importJson`, so all devices apply identical semantics.
 */
export function mergeSyncPayload(prev: SyncPayload, inc: SyncPayload, opts?: MergeSyncOptions): SyncPayload {
  const previous = normalize(prev)
  const incoming = normalize(inc)
  const pruneBefore = opts?.pruneBefore

  const entryMap = new Map<string, LibraryEntry>()
  for (const row of [...previous.entries, ...incoming.entries]) {
    const existing = entryMap.get(row.media.id)
    entryMap.set(row.media.id, existing ? pickNewer(existing, entryTs(existing), row, entryTs(row)) : row)
  }
  const entryTombs = mergeTombstoneLists(previous.tombstones.entries, incoming.tombstones.entries, pruneBefore)
  const keptEntryTombs: SyncTombstone[] = []
  for (const t of entryTombs) {
    const row = entryMap.get(t.id)
    const liveTs = row ? entryTs(row) : -Infinity
    if (t.deletedAt > liveTs) {
      entryMap.delete(t.id)
      keptEntryTombs.push(t)
    }
  }

  const progressMap = new Map<string, ProgressEntry>()
  for (const row of [...previous.progress, ...incoming.progress]) {
    const existing = progressMap.get(row.mediaId)
    progressMap.set(row.mediaId, existing ? pickNewer(existing, progressTs(existing), row, progressTs(row)) : row)
  }
  const progressTombs = mergeTombstoneLists(previous.tombstones.progress, incoming.tombstones.progress, pruneBefore)
  const keptProgressTombs: SyncTombstone[] = []
  for (const t of progressTombs) {
    const row = progressMap.get(t.id)
    const liveTs = row ? progressTs(row) : -Infinity
    if (t.deletedAt > liveTs) {
      progressMap.delete(t.id)
      keptProgressTombs.push(t)
    }
  }

  const historyMap = new Map<string, HistoryEntry>()
  for (const row of [...previous.history, ...incoming.history]) {
    const existing = historyMap.get(row.episode.id)
    historyMap.set(row.episode.id, existing ? pickNewer(existing, historyTs(existing), row, historyTs(row)) : row)
  }
  const historyTombs = mergeTombstoneLists(previous.tombstones.history, incoming.tombstones.history, pruneBefore)
  const keptHistoryTombs: SyncTombstone[] = []
  for (const t of historyTombs) {
    const row = historyMap.get(t.id)
    const liveTs = row ? historyTs(row) : -Infinity
    if (t.deletedAt > liveTs) {
      historyMap.delete(t.id)
      keptHistoryTombs.push(t)
    }
  }

  const tombstones: SyncEdits = {
    entries: keptEntryTombs,
    progress: keptProgressTombs,
    history: keptHistoryTombs
  }

  return {
    version: 1,
    entries: [...entryMap.values()],
    progress: [...progressMap.values()],
    history: [...historyMap.values()],
    tombstones
  }
}
