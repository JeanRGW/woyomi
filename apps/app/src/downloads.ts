import type { ChapterContent, Engine, Episode, Media, StreamKind, StreamSource } from '@woyomi/core'
import { clonePlain, createRandomId } from './compat'
import { buildDashDownloadPlan, probeDashStream } from './dash-plan'
import { buildHlsDownloadPlan, probeHlsStream } from './hls-plan'
import {
  DownloadUnsupportedError,
  qualitySortRank,
  type PlaylistFetchResult,
  type SegmentDownloadPlan,
  type UnsupportedDownloadReason,
  type VideoDownloadOption
} from './segment-plan'

export type { UnsupportedDownloadReason, VideoDownloadOption } from './segment-plan'

export type DownloadState = 'queued' | 'downloading' | 'complete' | 'failed'
export type DownloadKind = 'pages' | 'text' | 'mp4' | 'hls' | 'dash'

export function isVideoDownloadKind(kind: DownloadKind): kind is StreamKind {
  return kind === 'mp4' || kind === 'hls' || kind === 'dash'
}

export interface DownloadRecord {
  id: string
  fileId: string
  media: Media
  episode: Episode
  kind: DownloadKind
  quality?: string
  audio?: string
  playlistIndex?: number
  localKind?: StreamKind
  state: DownloadState
  assetCount: number
  completedAssets: number
  downloadedBytes: number
  totalBytes?: number
  /** Live or manifest-derived total byte estimate while downloading (cleared on completion). */
  estimatedTotalBytes?: number
  /** When true, a completed download is hidden from the Downloads queue view while remaining saved offline. */
  dismissedFromQueue?: boolean
  contentTypes: string[]
  html?: string
  error?: string
  createdAt: number
  updatedAt: number
}

export interface DownloadStore {
  list(): Promise<DownloadRecord[]>
  get(id: string): Promise<DownloadRecord | undefined>
  save(record: DownloadRecord): Promise<void>
  remove(id: string): Promise<void>
}

export interface VideoProbeResult {
  options: VideoDownloadOption[]
  unsupportedReason?: UnsupportedDownloadReason
}

type Invoke = (cmd: string, args?: { args: Record<string, unknown> }) => Promise<unknown>

type NativeAssetStatus = {
  state: 'downloading' | 'complete' | 'failed' | 'cancelled'
  downloadedBytes: number
  totalBytes?: number
  contentType?: string
  error?: string
  completedSegments?: number
  totalSegments?: number
}

type ActiveAsset = {
  fileId: string
  index: number
  completedBytes: number
  started: Promise<unknown>
}

const pollDelayMs = 300
/** Throttle SQLite progress writes so long video downloads do not fsync every 300ms. */
const progressPersistIntervalMs = 1500
/** No byte/segment progress for this long means the native job is wedged; fail it so the queue can proceed. */
const stallTimeoutMs = 60_000
/** How long removed fileIds are remembered to guard against late async writes. */
const removedRetentionMs = 10 * 60 * 1000
/** Bounded transient retries per asset (e.g. a 502 or brief mobile drop on page 48/50). */
const maxAssetAttempts = 3

const kindPriority: Record<StreamKind, number> = {
  mp4: 3,
  hls: 2,
  dash: 1
}

const reasonPriority: Record<UnsupportedDownloadReason, number> = {
  drm: 3,
  live: 2,
  unsupported: 1
}

function isTransientDownloadError(message: string): boolean {
  if (/download removed|cancelled|invalid url|private targets|\bHTTP (?:401|403|404|410)\b/i.test(message)) {
    return false
  }
  return /HTTP 5\d\d|HTTP 429|HTTP 408|download failed:|read download:|truncated|stalled|timed out/i.test(message)
}

export class DownloadManager {
  private listeners = new Set<() => void>()
  private pendingPages = new Map<string, { images: string[]; headers?: Record<string, string> }>()
  private inFlightEnqueue = new Map<string, Promise<DownloadRecord>>()
  private removedFileIds = new Map<string, number>()
  private processing = false
  private active: ActiveAsset | undefined

  constructor(
    private engine: Engine,
    private store: DownloadStore,
    private invoke: Invoke
  ) {}

  async initialize(): Promise<void> {
    const records = await this.store.list()
    for (const record of records) {
      if (record.state === 'downloading') {
        const isVideo = isVideoDownloadKind(record.kind)
        const resetProgress =
          isVideo || record.completedAssets === 0
            ? { downloadedBytes: 0, ...(isVideo ? { completedAssets: 0 } : {}) }
            : {}
        await this.save({
          ...record,
          ...resetProgress,
          state: 'queued',
          totalBytes: undefined,
          estimatedTotalBytes: undefined
        })
      }
    }
    // Best-effort startup sweep of .part leftovers in known directories.
    // Unknown directories are preserved in case the store read is incomplete.
    await this.invoke('cleanup_downloads', { args: { keepFileIds: records.map((record) => record.fileId) } }).catch(() => undefined)
    this.kick()
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  list(): Promise<DownloadRecord[]> {
    return this.store.list()
  }

  get(id: string): Promise<DownloadRecord | undefined> {
    return this.store.get(id)
  }

  async listCompleteForMedia(mediaId: string): Promise<DownloadRecord[]> {
    return (await this.store.list()).filter((record) => record.media.id === mediaId && record.state === 'complete')
  }

  async probeVideoOptions(media: Media, episode: Episode): Promise<VideoProbeResult> {
    const streams = await this.engine.getStreams(media.sourceId, media, episode)
    const collected: VideoDownloadOption[] = []
    let bestReason: UnsupportedDownloadReason | undefined

    const recordReason = (reason: UnsupportedDownloadReason) => {
      if (!bestReason || reasonPriority[reason] > reasonPriority[bestReason]) {
        bestReason = reason
      }
    }

    const fetchPlaylist = (url: string, headers?: Record<string, string>) => this.fetchPlaylist(url, headers)

    const probeTasks: Promise<void>[] = []
    for (const stream of streams) {
      if (stream.kind === 'mp4') {
        const quality = stream.quality?.trim() || 'MP4'
        collected.push({
          id: `mp4:${stream.audio ?? ''}:${quality}`,
          label: stream.audio ? `${quality} (${stream.audio})` : quality,
          kind: 'mp4',
          quality,
          audio: stream.audio,
          sortRank: qualitySortRank(undefined, undefined, quality)
        })
        continue
      }
      if (stream.kind === 'hls') {
        probeTasks.push(
          probeHlsStream(stream, fetchPlaylist)
            .then((opts) => {
              collected.push(...opts)
            })
            .catch((error: unknown) => {
              if (error instanceof DownloadUnsupportedError) recordReason(error.reason)
              else recordReason('unsupported')
            })
        )
        continue
      }
      if (stream.kind === 'dash') {
        probeTasks.push(
          probeDashStream(stream, fetchPlaylist)
            .then((opts) => {
              collected.push(...opts)
            })
            .catch((error: unknown) => {
              if (error instanceof DownloadUnsupportedError) recordReason(error.reason)
              else recordReason('unsupported')
            })
        )
      }
    }

    await Promise.all(probeTasks)

    // Deduplicate identical (quality, audio) options preferring MP4 > HLS > DASH.
    const byKey = new Map<string, VideoDownloadOption>()
    for (const option of collected) {
      const key = `${option.audio ?? ''}\0${option.quality}`
      const existing = byKey.get(key)
      if (!existing || kindPriority[option.kind] > kindPriority[existing.kind]) {
        byKey.set(key, option)
      }
    }

    const options = [...byKey.values()].sort(
      (a, b) => b.sortRank - a.sortRank || kindPriority[b.kind] - kindPriority[a.kind]
    )

    return {
      options,
      unsupportedReason: options.length === 0 ? (bestReason ?? (streams.length > 0 ? 'unsupported' : undefined)) : undefined
    }
  }

  async getVideoQualities(media: Media, episode: Episode): Promise<string[]> {
    const { options } = await this.probeVideoOptions(media, episode)
    return [...new Set(options.map((option) => option.quality))]
  }

  enqueueReader(media: Media, episode: Episode): Promise<DownloadRecord> {
    const inflight = this.inFlightEnqueue.get(episode.id)
    if (inflight) return inflight
    const promise = this.enqueueReaderInner(media, episode).finally(() => {
      if (this.inFlightEnqueue.get(episode.id) === promise) {
        this.inFlightEnqueue.delete(episode.id)
      }
    })
    this.inFlightEnqueue.set(episode.id, promise)
    return promise
  }

  private async enqueueReaderInner(media: Media, episode: Episode): Promise<DownloadRecord> {
    const existing = await this.store.get(episode.id)
    if (existing && existing.state !== 'failed') return existing
    if (existing) await this.invoke('remove_download_files', { args: { fileId: existing.fileId } })

    const content = await this.engine.getChapterContent(media.sourceId, episode.mediaId, episode.id)
    const now = Date.now()
    const record: DownloadRecord = {
      id: episode.id,
      fileId: createRandomId(),
      media: clonePlain(media),
      episode: clonePlain(episode),
      kind: content.type,
      state: content.type === 'text' ? 'complete' : 'queued',
      assetCount: content.type === 'pages' ? content.images.length : 0,
      completedAssets: 0,
      downloadedBytes: 0,
      contentTypes: [],
      html: content.type === 'text' ? content.html : undefined,
      createdAt: now,
      updatedAt: now
    }
    if (content.type === 'pages') this.pendingPages.set(record.fileId, { images: [...content.images], headers: content.headers })
    const saved = await this.save(record)
    if (saved.state === 'queued') this.kick()
    return saved
  }

  enqueueVideo(
    media: Media,
    episode: Episode,
    quality: string,
    options?: { kind?: StreamKind; audio?: string }
  ): Promise<DownloadRecord> {
    const inflight = this.inFlightEnqueue.get(episode.id)
    if (inflight) return inflight
    const promise = this.enqueueVideoInner(media, episode, quality, options).finally(() => {
      if (this.inFlightEnqueue.get(episode.id) === promise) {
        this.inFlightEnqueue.delete(episode.id)
      }
    })
    this.inFlightEnqueue.set(episode.id, promise)
    return promise
  }

  private async enqueueVideoInner(
    media: Media,
    episode: Episode,
    quality: string,
    options?: { kind?: StreamKind; audio?: string }
  ): Promise<DownloadRecord> {
    const existing = await this.store.get(episode.id)
    if (existing && existing.state !== 'failed') return existing
    if (existing) await this.invoke('remove_download_files', { args: { fileId: existing.fileId } })

    const now = Date.now()
    const record: DownloadRecord = {
      id: episode.id,
      fileId: createRandomId(),
      media: clonePlain(media),
      episode: clonePlain(episode),
      kind: options?.kind ?? 'mp4',
      quality,
      audio: options?.audio,
      state: 'queued',
      assetCount: 1,
      completedAssets: 0,
      downloadedBytes: 0,
      contentTypes: [],
      createdAt: now,
      updatedAt: now
    }
    const saved = await this.save(record)
    this.kick()
    return saved
  }

  async retry(id: string): Promise<DownloadRecord | undefined> {
    const record = await this.store.get(id)
    if (!record || record.state !== 'failed') return record

    this.pendingPages.delete(record.fileId)
    if (isVideoDownloadKind(record.kind)) {
      await this.invoke('remove_download_files', { args: { fileId: record.fileId } }).catch(() => undefined)
    }
    const resetVideo = isVideoDownloadKind(record.kind) ? { downloadedBytes: 0, completedAssets: 0 } : {}
    const saved = await this.save({
      ...record,
      ...resetVideo,
      state: 'queued',
      totalBytes: undefined,
      estimatedTotalBytes: undefined,
      dismissedFromQueue: undefined,
      error: undefined
    })
    this.kick()
    return saved
  }

  /** Hide a completed download from the Downloads queue without deleting its offline files. */
  async dismiss(id: string): Promise<void> {
    const record = await this.store.get(id)
    if (!record || record.state !== 'complete' || record.dismissedFromQueue) return
    await this.save({ ...record, dismissedFromQueue: true })
  }

  /** Hide all completed downloads from the Downloads queue without deleting their offline files. */
  async dismissCompleted(): Promise<void> {
    const records = await this.store.list()
    for (const record of records) {
      if (record.state === 'complete' && !record.dismissedFromQueue) {
        await this.save({ ...record, dismissedFromQueue: true })
      }
    }
  }

  async remove(id: string): Promise<void> {
    const record = await this.store.get(id)
    if (!record) return

    this.markRemoved(record.fileId)
    this.pendingPages.delete(record.fileId)
    const active = this.active
    if (active?.fileId === record.fileId) {
      try {
        await this.invoke('cancel_download_asset', { args: { fileId: active.fileId, index: active.index } })
      } catch {
        // The asset may have completed between the last poll and cancellation.
      }
      await active.started.catch(() => undefined)
      await this.waitUntilStopped(active)
    }
    try {
      await this.invoke('remove_download_files', { args: { fileId: record.fileId } })
    } catch (error) {
      // Keep the record discoverable for another remove/retry if native
      // cancellation timed out or the filesystem rejected deletion.
      this.removedFileIds.delete(record.fileId)
      const latest = (await this.store.get(id)) ?? record
      await this.save({ ...latest, state: 'failed', error: errorMessage(error) })
      throw error
    }
    await this.store.remove(id)
    this.notify()
  }

  async localChapterContent(episodeId: string): Promise<ChapterContent | undefined> {
    const record = await this.store.get(episodeId)
    if (!record || record.state !== 'complete') return undefined
    if (record.kind === 'text') return { type: 'text', html: record.html ?? '' }
    if (record.kind !== 'pages') return undefined

    const base = (await this.invoke('stream_proxy_base')) as string
    return {
      type: 'pages',
      images: Array.from({ length: record.assetCount }, (_, index) => localAssetUrl(base, record, index))
    }
  }

  async localVideo(episodeId: string): Promise<{ record: DownloadRecord; url: string; kind: StreamKind } | undefined> {
    const record = await this.store.get(episodeId)
    if (!record || record.state !== 'complete' || !isVideoDownloadKind(record.kind)) return undefined

    const base = (await this.invoke('stream_proxy_base')) as string
    if (record.kind === 'mp4') {
      return { record, url: localAssetUrl(base, record, 0), kind: 'mp4' }
    }
    const kind = record.localKind ?? record.kind
    const index = record.playlistIndex ?? 1
    const fallbackMime = kind === 'dash' ? 'application/dash+xml' : 'application/vnd.apple.mpegurl'
    return { record, url: localAssetUrl(base, record, index, fallbackMime), kind }
  }

  private kick(): void {
    void this.processQueue().catch((error) => {
      console.warn('downloads: queue error:', error)
    })
  }

  private async processQueue(): Promise<void> {
    if (this.processing) return
    this.processing = true
    try {
      while (true) {
        const record = (await this.store.list())
          .filter((item) => item.state === 'queued')
          .sort((a, b) => a.createdAt - b.createdAt)[0]
        if (!record) return
        await this.processRecord(record)
      }
    } finally {
      this.processing = false
      const hasMore = await this.store
        .list()
        .then((list) => list.some((record) => record.state === 'queued'))
        .catch(() => false)
      if (hasMore) this.kick()
    }
  }

  private async processRecord(initial: DownloadRecord): Promise<void> {
    let record = initial
    const isVideo = isVideoDownloadKind(record.kind)
    try {
      if (isVideo) record = { ...record, downloadedBytes: 0, completedAssets: 0 }
      record = await this.save({ ...record, state: 'downloading', totalBytes: undefined, error: undefined })
      if (this.isRemoved(record)) return
      if (record.kind === 'pages') await this.processPages(record)
      else if (isVideo) await this.processVideo(record)
      else throw new Error('text downloads cannot be queued')
    } catch (error) {
      const active = this.active?.fileId === record.fileId ? this.active : undefined
      if (active) {
        try {
          await this.invoke('cancel_download_asset', { args: { fileId: active.fileId, index: active.index } })
        } catch {
          // A failed start may not have registered an asset.
        }
        await active.started.catch(() => undefined)
        await this.waitUntilStopped(active)
      }
      if (this.isRemoved(record)) {
        if (active) {
          await this.invoke('remove_download_files', { args: { fileId: record.fileId } }).catch(() => undefined)
        }
        return
      }
      const latest = await this.store.get(record.id)
      if (!latest || latest.fileId !== record.fileId) return
      await this.save({
        ...latest,
        state: 'failed',
        downloadedBytes: isVideo ? 0 : (active?.completedBytes ?? latest.downloadedBytes),
        completedAssets: isVideo ? 0 : latest.completedAssets,
        totalBytes: undefined,
        estimatedTotalBytes: undefined,
        error: errorMessage(error)
      })
    } finally {
      if (this.active?.fileId === record.fileId) this.active = undefined
    }
  }

  private async processPages(initial: DownloadRecord): Promise<void> {
    let record = initial
    const pending = this.pendingPages.get(record.fileId)
    this.pendingPages.delete(record.fileId)
    let images: string[]
    let headers: Record<string, string> | undefined
    if (pending) {
      images = pending.images
      headers = pending.headers
    } else {
      const content = await this.engine.getChapterContent(record.media.sourceId, record.episode.mediaId, record.episode.id)
      if (content.type !== 'pages') throw new Error('chapter content is no longer pages')
      images = content.images
      headers = content.headers
    }

    if (record.completedAssets === 0 && record.assetCount !== images.length) {
      record = await this.save({ ...record, assetCount: images.length })
    } else if (record.completedAssets > 0 && record.assetCount !== images.length) {
      throw new Error('chapter page count changed')
    }
    if (images.length === 0) {
      await this.save({ ...record, state: 'complete', downloadedBytes: 0, totalBytes: 0 })
      return
    }

    for (let index = record.completedAssets; index < images.length; index += 1) {
      const url = images[index]
      if (url === undefined) throw new Error('chapter page is missing')
      record = await this.downloadAssetWithRetry(record, index, url, headers ?? {}, index === images.length - 1)
    }
  }

  private async processVideo(record: DownloadRecord): Promise<void> {
    const streams = await this.engine.getStreams(record.media.sourceId, record.media, record.episode)
    const candidates = record.audio ? streams.filter((item) => item.audio === record.audio) : streams
    if (record.audio && candidates.length === 0) {
      throw new Error(`Audio track not found: ${record.audio}`)
    }

    if (record.kind === 'mp4') {
      const quality = record.quality ?? 'MP4'
      const stream = candidates.find((item) => item.kind === 'mp4' && (item.quality?.trim() || 'MP4') === quality)
      if (!stream) throw new Error(`MP4 quality not found: ${quality}`)
      await this.downloadAssetWithRetry(record, 0, stream.url, stream.headers ?? {}, true)
      return
    }

    if (record.kind === 'hls') {
      const quality = record.quality ?? 'HLS'
      const { plan, stream } = await this.resolveSegmentedPlan(candidates, 'hls', quality, (candidate) =>
        buildHlsDownloadPlan(candidate, quality, (url, headers) => this.fetchPlaylist(url, headers))
      )
      await this.downloadSegments(record, plan, stream.headers ?? {})
      return
    }

    if (record.kind === 'dash') {
      const quality = record.quality ?? 'DASH'
      const { plan, stream } = await this.resolveSegmentedPlan(candidates, 'dash', quality, (candidate) =>
        buildDashDownloadPlan(candidate, quality, (url, headers) => this.fetchPlaylist(url, headers))
      )
      await this.downloadSegments(record, plan, stream.headers ?? {})
      return
    }

    throw new Error(`Unsupported video download kind: ${record.kind}`)
  }

  private async resolveSegmentedPlan(
    candidates: StreamSource[],
    kind: 'hls' | 'dash',
    quality: string,
    build: (stream: StreamSource) => Promise<SegmentDownloadPlan>
  ): Promise<{ plan: SegmentDownloadPlan; stream: StreamSource }> {
    const matchingKind = candidates.filter((item) => item.kind === kind)
    if (matchingKind.length === 0) {
      throw new Error(`${kind.toUpperCase()} stream not found for quality: ${quality}`)
    }
    // Prefer a stream whose declared quality directly matches before probing others.
    const ordered = [
      ...matchingKind.filter((item) => item.quality?.trim() === quality),
      ...matchingKind.filter((item) => item.quality?.trim() !== quality)
    ]
    let lastError: unknown
    for (const stream of ordered) {
      try {
        const plan = await build(stream)
        return { plan, stream }
      } catch (error) {
        lastError = error
      }
    }
    throw lastError instanceof Error ? lastError : new Error(`${kind.toUpperCase()} quality not found: ${quality}`)
  }

  private async fetchPlaylist(url: string, headers?: Record<string, string>): Promise<PlaylistFetchResult> {
    const raw = (await this.invoke('fetch_url', {
      args: {
        url,
        method: 'GET',
        headers: headers ?? {},
        dom: false,
        allowPrivate: false
      }
    })) as { status?: unknown; headers?: unknown; body?: unknown; url?: unknown } | undefined
    if (!raw || typeof raw.status !== 'number' || typeof raw.body !== 'string') {
      throw new Error('fetch_url returned an invalid playlist response')
    }
    if (raw.status < 200 || raw.status >= 300) {
      throw new Error(`Playlist request returned HTTP ${raw.status}`)
    }
    const responseHeaders =
      raw.headers && typeof raw.headers === 'object' ? (raw.headers as Record<string, string>) : {}
    const finalUrl = typeof raw.url === 'string' && raw.url.length > 0 ? raw.url : url
    return { body: raw.body, finalUrl, headers: responseHeaders }
  }

  private async downloadSegments(
    initial: DownloadRecord,
    plan: SegmentDownloadPlan,
    headers: Record<string, string>
  ): Promise<DownloadRecord> {
    if (this.isRemoved(initial)) throw new Error('download removed')
    let record = await this.save({
      ...initial,
      assetCount: plan.totalSegments,
      completedAssets: 0,
      downloadedBytes: 0,
      totalBytes: undefined,
      estimatedTotalBytes: plan.estimatedBytes
    })
    if (this.isRemoved(record)) throw new Error('download removed')

    const started = this.invoke('start_download_segments', {
      args: {
        fileId: record.fileId,
        index: 0,
        headers,
        tracks: plan.tracks,
        manifest: plan.manifest
      }
    })
    this.active = { fileId: record.fileId, index: 0, completedBytes: 0, started }
    await started

    let lastReportedBytes = -1
    let lastReportedSegments = -1
    let lastSavedBytes = -1
    let lastSavedSegments = -1
    let lastSavedTotal: number | undefined
    let lastSavedEstimate: number | undefined = plan.estimatedBytes
    let lastSavedAt = 0
    let lastProgressAt = Date.now()

    while (true) {
      await delay(pollDelayMs)
      if (this.isRemoved(record)) throw new Error('download removed')
      const status = (await this.invoke('download_asset_status', {
        args: { fileId: record.fileId, index: 0 }
      })) as NativeAssetStatus
      if (status.state === 'failed' || status.state === 'cancelled') {
        throw new Error(status.error ?? `download ${status.state}`)
      }

      const completedSegments = status.completedSegments ?? 0
      const totalSegments = status.totalSegments ?? plan.totalSegments
      if (status.state === 'downloading') {
        const now = Date.now()
        if (status.downloadedBytes !== lastReportedBytes || completedSegments !== lastReportedSegments) {
          lastReportedBytes = status.downloadedBytes
          lastReportedSegments = completedSegments
          lastProgressAt = now
        } else if (now - lastProgressAt > stallTimeoutMs) {
          throw new Error('download stalled: no progress')
        }
        const exactTotal = status.totalBytes !== undefined && status.totalBytes > 0 ? status.totalBytes : undefined
        const estimatedTotal = exactTotal
          ? undefined
          : estimateSegmentedTotalBytes(status.downloadedBytes, completedSegments, totalSegments, plan.estimatedBytes)
        const changed =
          status.downloadedBytes !== lastSavedBytes
          || completedSegments !== lastSavedSegments
          || exactTotal !== lastSavedTotal
          || estimatedTotal !== lastSavedEstimate
        if (changed && (lastSavedAt === 0 || now - lastSavedAt >= progressPersistIntervalMs)) {
          record = await this.save({
            ...record,
            assetCount: totalSegments,
            completedAssets: completedSegments,
            downloadedBytes: status.downloadedBytes,
            totalBytes: exactTotal,
            estimatedTotalBytes: estimatedTotal
          })
          lastSavedBytes = status.downloadedBytes
          lastSavedSegments = completedSegments
          lastSavedTotal = exactTotal
          lastSavedEstimate = estimatedTotal
          lastSavedAt = now
        }
        continue
      }

      const manifestMime =
        status.contentType
        ?? (plan.localKind === 'dash' ? 'application/dash+xml' : 'application/vnd.apple.mpegurl')
      const contentTypes = Array.from({ length: Math.max(record.contentTypes.length, plan.playlistIndex + 1) }, (_, idx) => {
        if (idx === plan.playlistIndex) return manifestMime
        return record.contentTypes[idx] ?? ''
      })
      record = await this.save({
        ...record,
        state: 'complete',
        assetCount: totalSegments,
        completedAssets: totalSegments,
        downloadedBytes: status.downloadedBytes,
        totalBytes: status.downloadedBytes,
        estimatedTotalBytes: undefined,
        playlistIndex: plan.playlistIndex,
        localKind: plan.localKind,
        contentTypes
      })
      if (this.active?.fileId === record.fileId) this.active = undefined
      return record
    }
  }

  private async downloadAssetWithRetry(
    record: DownloadRecord,
    index: number,
    url: string,
    headers: Record<string, string>,
    last: boolean
  ): Promise<DownloadRecord> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.downloadAsset(record, index, url, headers, last)
      } catch (error) {
        const msg = errorMessage(error)
        if (this.isRemoved(record) || attempt >= maxAssetAttempts || !isTransientDownloadError(msg)) {
          throw error
        }
        const active = this.active?.fileId === record.fileId ? this.active : undefined
        if (active) {
          await this.invoke('cancel_download_asset', { args: { fileId: active.fileId, index: active.index } }).catch(() => undefined)
          await this.waitUntilStopped(active)
          if (this.active?.fileId === record.fileId) this.active = undefined
        }
        await delay(500 * attempt)
      }
    }
  }

  private async downloadAsset(
    record: DownloadRecord,
    index: number,
    url: string,
    headers: Record<string, string>,
    last: boolean
  ): Promise<DownloadRecord> {
    if (this.isRemoved(record)) throw new Error('download removed')
    const completedBytes = record.downloadedBytes
    const started = this.invoke('start_download_asset', { args: { fileId: record.fileId, index, url, headers } })
    this.active = { fileId: record.fileId, index, completedBytes, started }
    await started

    let lastReportedBytes = -1
    let lastSavedBytes = -1
    let lastSavedTotal: number | undefined
    let lastSavedAt = 0
    let lastProgressAt = Date.now()
    while (true) {
      await delay(pollDelayMs)
      if (this.isRemoved(record)) throw new Error('download removed')
      const status = (await this.invoke('download_asset_status', {
        args: { fileId: record.fileId, index }
      })) as NativeAssetStatus
      if (status.state === 'failed' || status.state === 'cancelled') {
        throw new Error(status.error ?? `download ${status.state}`)
      }

      const downloadedBytes = completedBytes + status.downloadedBytes
      const totalBytes = status.totalBytes === undefined ? undefined : completedBytes + status.totalBytes
      if (status.state === 'downloading') {
        const now = Date.now()
        if (status.downloadedBytes !== lastReportedBytes) {
          lastReportedBytes = status.downloadedBytes
          lastProgressAt = now
        } else if (now - lastProgressAt > stallTimeoutMs) {
          throw new Error('download stalled: no progress')
        }
        const changed = downloadedBytes !== lastSavedBytes || totalBytes !== lastSavedTotal
        if (record.kind === 'mp4' && changed && (lastSavedAt === 0 || now - lastSavedAt >= progressPersistIntervalMs)) {
          record = await this.save({ ...record, downloadedBytes, totalBytes })
          lastSavedBytes = downloadedBytes
          lastSavedTotal = totalBytes
          lastSavedAt = now
        }
        continue
      }

      const contentTypes = [...record.contentTypes]
      contentTypes[index] = status.contentType ?? 'application/octet-stream'
      const completedCount = index + 1
      const pageEstimate =
        !last && record.kind === 'pages' && record.assetCount > 0 && downloadedBytes > 0
          ? Math.max(downloadedBytes, Math.round((downloadedBytes / completedCount) * record.assetCount))
          : undefined
      record = await this.save({
        ...record,
        state: last ? 'complete' : 'downloading',
        completedAssets: completedCount,
        downloadedBytes,
        totalBytes: last ? downloadedBytes : undefined,
        estimatedTotalBytes: pageEstimate,
        contentTypes
      })
      if (this.active?.fileId === record.fileId) this.active = undefined
      return record
    }
  }

  private async waitUntilStopped(asset: ActiveAsset): Promise<void> {
    // Matches the 5s cancellation budget in Rust `remove_download_files`.
    for (let attempt = 0; attempt < 50; attempt += 1) {
      try {
        const status = (await this.invoke('download_asset_status', {
          args: { fileId: asset.fileId, index: asset.index }
        })) as NativeAssetStatus
        if (status.state !== 'downloading') return
      } catch {
        return
      }
      await delay(100)
    }
  }

  private async save(record: DownloadRecord): Promise<DownloadRecord> {
    if (this.isRemoved(record)) return record
    const saved = { ...record, updatedAt: Date.now() }
    await this.store.save(saved)
    if (this.isRemoved(record)) {
      await this.store.remove(record.id)
      return saved
    }
    this.notify()
    return saved
  }

  private isRemoved(record: DownloadRecord): boolean {
    this.pruneRemovedFileIds()
    return this.removedFileIds.has(record.fileId)
  }

  private markRemoved(fileId: string): void {
    this.pruneRemovedFileIds()
    this.removedFileIds.set(fileId, Date.now())
  }

  private pruneRemovedFileIds(): void {
    const cutoff = Date.now() - removedRetentionMs
    for (const [fileId, removedAt] of this.removedFileIds) {
      if (removedAt < cutoff) this.removedFileIds.delete(fileId)
    }
  }

  private notify(): void {
    for (const listener of this.listeners) {
      try {
        listener()
      } catch {
        // Listener failures must not fail a download.
      }
    }
  }
}

function estimateSegmentedTotalBytes(
  downloadedBytes: number,
  completedSegments: number,
  totalSegments: number,
  initialEstimate?: number
): number | undefined {
  if (totalSegments <= 0) return initialEstimate
  const measured =
    completedSegments > 0 && downloadedBytes > 0
      ? Math.round((downloadedBytes / completedSegments) * totalSegments)
      : undefined
  if (measured !== undefined && initialEstimate !== undefined && initialEstimate > 0) {
    // Blend manifest bandwidth estimate smoothly toward measured segment average.
    const weight = Math.min(1, completedSegments / Math.min(totalSegments, 8))
    return Math.max(downloadedBytes, Math.round(initialEstimate * (1 - weight) + measured * weight))
  }
  if (measured !== undefined) return Math.max(downloadedBytes, measured)
  if (initialEstimate !== undefined && initialEstimate > 0) return Math.max(downloadedBytes, initialEstimate)
  return undefined
}

function localAssetUrl(base: string, record: DownloadRecord, index: number, fallbackType = 'application/octet-stream'): string {
  const contentType = record.contentTypes[index] ?? fallbackType
  return `${base}/offline/${record.fileId}/${index}?type=${encodeURIComponent(contentType)}`
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}
