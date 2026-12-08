// @vitest-environment jsdom
import type { ChapterContent, Engine, Episode, Media, StreamSource } from '@woyomi/core'
import { describe, expect, it, vi } from 'vitest'
import { DownloadManager, type DownloadRecord, type DownloadState, type DownloadStore } from './downloads'

const media: Media = {
  id: 'source/media',
  mediaId: 'media',
  sourceId: 'source',
  title: 'Media',
  type: 'manga'
}
const episode: Episode = { id: 'source/media/episode', mediaId: 'media', number: 1 }

function memoryStore(initial: DownloadRecord[] = []) {
  const records = new Map(initial.map((record) => [record.id, record]))
  const saves: DownloadRecord[] = []
  const store: DownloadStore = {
    async list() {
      return [...records.values()]
    },
    async get(id) {
      return records.get(id)
    },
    async save(record) {
      records.set(record.id, record)
      saves.push(record)
    },
    async remove(id) {
      records.delete(id)
    }
  }
  return { store, saves }
}

function engineMock(chapterContent?: ChapterContent, streams: StreamSource[] = []) {
  const getChapterContent = vi.fn(async () => {
    if (!chapterContent) throw new Error('unexpected getChapterContent')
    return chapterContent
  })
  const getStreams = vi.fn(async () => streams)
  return {
    engine: { getChapterContent, getStreams } as unknown as Engine,
    getChapterContent
  }
}

function nativeInvoke() {
  const calls: string[] = []
  const headerCalls: Array<Record<string, string>> = []
  const invoke = vi.fn(
    async (command: string, input?: { args: Record<string, unknown> }): Promise<unknown> => {
      if (command === 'stream_proxy_base') return 'http://native'
      const index = input?.args.index
      if (typeof index !== 'number') throw new Error(`missing index for ${command}`)
      if (command === 'start_download_asset') {
        calls.push(`start:${index}:${String(input?.args.url)}`)
        headerCalls.push((input?.args.headers as Record<string, string> | undefined) ?? {})
        return undefined
      }
      if (command === 'download_asset_status') {
        calls.push(`status:${index}`)
        return {
          state: 'complete',
          downloadedBytes: index + 1,
          totalBytes: index + 1,
          contentType: index === 0 ? 'image/jpeg' : 'image/png'
        }
      }
      throw new Error(`unexpected invoke: ${command}`)
    }
  )
  return { invoke, calls, headerCalls }
}

function unexpectedInvoke() {
  return vi.fn(async (command: string): Promise<unknown> => {
    throw new Error(`unexpected invoke: ${command}`)
  })
}

async function waitForState(store: DownloadStore, id: string, state: DownloadState): Promise<DownloadRecord> {
  await vi.waitFor(async () => expect((await store.get(id))?.state).toBe(state), { timeout: 2_000 })
  const record = await store.get(id)
  if (!record) throw new Error(`missing download: ${id}`)
  return record
}

describe('DownloadManager', () => {
  it('preserves the record when native file removal fails', async () => {
    const { store } = memoryStore()
    const { engine } = engineMock({ type: 'text', html: '<p>saved</p>' })
    const invoke = vi.fn(async (): Promise<unknown> => { throw new Error('cancellation timed out') })
    const manager = new DownloadManager(engine, store, invoke)
    const record = await manager.enqueueReader(media, episode)
    await expect(manager.remove(record.id)).rejects.toThrow('cancellation timed out')
    expect(await store.get(record.id)).toMatchObject({ fileId: record.fileId, state: 'failed' })
    invoke.mockResolvedValueOnce(undefined)
    await manager.remove(record.id)
    expect(await store.get(record.id)).toBeUndefined()
  })
  it('re-queues a failed download for retry and completes it', async () => {
    const failed: DownloadRecord = {
      id: episode.id,
      fileId: 'retry-file',
      media,
      episode,
      kind: 'pages',
      state: 'failed',
      assetCount: 1,
      completedAssets: 0,
      downloadedBytes: 0,
      contentTypes: [],
      error: 'previous failure',
      createdAt: 1,
      updatedAt: 1
    }
    const { store } = memoryStore([failed])
    const { engine } = engineMock({ type: 'pages', images: ['https://img.test/1.jpg'] })
    const { invoke } = nativeInvoke()
    const manager = new DownloadManager(engine, store, invoke)

    const record = await manager.retry(episode.id)
    expect(record?.state).toBe('queued')
    expect(record?.error).toBeUndefined()
    await waitForState(store, episode.id, 'complete')
  })

  it('cancels the active asset and removes its files on remove()', async () => {
    const { store } = memoryStore()
    const { engine } = engineMock({ type: 'pages', images: ['https://img.test/1.jpg'] })
    let cancelled = false
    const removedFileIds: string[] = []
    const invoke = vi.fn(async (command: string, input?: { args: Record<string, unknown> }): Promise<unknown> => {
      if (command === 'start_download_asset') return undefined
      if (command === 'download_asset_status') {
        return cancelled
          ? { state: 'cancelled', downloadedBytes: 0 }
          : { state: 'downloading', downloadedBytes: 0, totalBytes: 10 }
      }
      if (command === 'cancel_download_asset') {
        cancelled = true
        return undefined
      }
      if (command === 'remove_download_files') {
        removedFileIds.push(String(input?.args.fileId))
        return undefined
      }
      throw new Error(`unexpected invoke: ${command}`)
    })
    const manager = new DownloadManager(engine, store, invoke)
    const record = await manager.enqueueReader(media, episode)
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('start_download_asset', expect.anything()))

    await manager.remove(record.id)

    expect(await store.get(record.id)).toBeUndefined()
    expect(removedFileIds).toContain(record.fileId)
  })

  it('persists text as complete and serves saved HTML without native assets', async () => {
    const { store } = memoryStore()
    const { engine } = engineMock({ type: 'text', html: '<p>saved</p>' })
    const invoke = unexpectedInvoke()
    const manager = new DownloadManager(engine, store, invoke)

    await manager.enqueueReader(media, episode)

    expect(await store.get(episode.id)).toMatchObject({ kind: 'text', state: 'complete', html: '<p>saved</p>' })
    expect(await manager.localChapterContent(episode.id)).toEqual({ type: 'text', html: '<p>saved</p>' })
    expect(invoke).not.toHaveBeenCalled()
  })

  it('replaces a failed reader download', async () => {
    const failed: DownloadRecord = {
      id: episode.id,
      fileId: 'old-file',
      media,
      episode,
      kind: 'pages',
      state: 'failed',
      assetCount: 1,
      completedAssets: 0,
      downloadedBytes: 0,
      contentTypes: [],
      createdAt: 1,
      updatedAt: 1
    }
    const { store } = memoryStore([failed])
    const { engine } = engineMock({ type: 'text', html: '<p>retry</p>' })
    const invoke = vi.fn(async (command: string): Promise<unknown> => {
      if (command === 'remove_download_files') return undefined
      throw new Error(`unexpected invoke: ${command}`)
    })
    const manager = new DownloadManager(engine, store, invoke)

    const record = await manager.enqueueReader(media, episode)

    expect(record).toMatchObject({ kind: 'text', state: 'complete', html: '<p>retry</p>' })
    expect(invoke).toHaveBeenCalledWith('remove_download_files', { args: { fileId: 'old-file' } })
  })

  it('downloads pages sequentially and persists only opaque offline URLs', async () => {
    const remotePages = ['https://remote.test/1.jpg', 'https://remote.test/2.png']
    const { store } = memoryStore()
    const { engine } = engineMock({ type: 'pages', images: remotePages })
    const native = nativeInvoke()
    const manager = new DownloadManager(engine, store, native.invoke)

    await manager.enqueueReader(media, episode)
    const record = await waitForState(store, episode.id, 'complete')

    expect(native.calls).toEqual([
      'start:0:https://remote.test/1.jpg',
      'status:0',
      'start:1:https://remote.test/2.png',
      'status:1'
    ])
    expect(record).toMatchObject({ assetCount: 2, completedAssets: 2, contentTypes: ['image/jpeg', 'image/png'] })
    expect(JSON.stringify(record)).not.toContain('https://remote.test')
    expect(await manager.localChapterContent(episode.id)).toEqual({
      type: 'pages',
      images: [
        `http://native/offline/${record.fileId}/0?type=image%2Fjpeg`,
        `http://native/offline/${record.fileId}/1?type=image%2Fpng`
      ]
    })
  })

  it('sends chapter-declared headers when downloading pages', async () => {
    const remotePages = ['https://remote.test/1.jpg', 'https://remote.test/2.png']
    const refs = { Referer: 'https://comick.art/' }
    const { store } = memoryStore()
    const { engine } = engineMock({ type: 'pages', images: remotePages, headers: refs })
    const native = nativeInvoke()
    const manager = new DownloadManager(engine, store, native.invoke)

    await manager.enqueueReader(media, episode)
    await waitForState(store, episode.id, 'complete')

    expect(native.calls).toEqual([
      'start:0:https://remote.test/1.jpg',
      'status:0',
      'start:1:https://remote.test/2.png',
      'status:1'
    ])
    expect(native.headerCalls).toEqual([refs, refs])
  })

  it('probes, downloads, and serves HLS episodes via start_download_segments without storing remote URLs', async () => {
    const video = { ...media, type: 'anime' as const }
    const masterUrl = 'https://remote.test/ep1/master.m3u8'
    const masterBody = [
      '#EXTM3U',
      '#EXT-X-STREAM-INF:BANDWIDTH=1800000,RESOLUTION=1280x720',
      '720p.m3u8'
    ].join('\n')
    const mediaBody = ['#EXTM3U', '#EXTINF:4.0,', 'seg0.ts', '#EXTINF:4.0,', 'seg1.ts', '#EXT-X-ENDLIST'].join('\n')

    const { store } = memoryStore()
    const { engine } = engineMock(undefined, [
      { kind: 'hls', url: masterUrl, headers: { Referer: 'https://remote.test/' } }
    ])
    const segmentStarts: Array<Record<string, unknown>> = []
    let polls = 0
    const invoke = vi.fn(async (command: string, input?: { args: Record<string, unknown> }): Promise<unknown> => {
      if (command === 'stream_proxy_base') return 'http://native'
      if (command === 'fetch_url') {
        const url = String(input?.args.url)
        if (url === masterUrl) return { status: 200, headers: {}, body: masterBody, url: masterUrl }
        if (url === 'https://remote.test/ep1/720p.m3u8') return { status: 200, headers: {}, body: mediaBody, url }
        throw new Error(`unexpected fetch_url: ${url}`)
      }
      if (command === 'start_download_segments') {
        segmentStarts.push(input?.args ?? {})
        return undefined
      }
      if (command === 'download_asset_status') {
        polls += 1
        if (polls === 1) {
          return {
            state: 'downloading',
            downloadedBytes: 512,
            completedSegments: 1,
            totalSegments: 2
          }
        }
        return {
          state: 'complete',
          downloadedBytes: 1024,
          totalBytes: 1024,
          contentType: 'application/vnd.apple.mpegurl',
          completedSegments: 2,
          totalSegments: 2
        }
      }
      throw new Error(`unexpected invoke: ${command}`)
    })

    const manager = new DownloadManager(engine, store, invoke)
    const probe = await manager.probeVideoOptions(video, episode)
    expect(probe.unsupportedReason).toBeUndefined()
    expect(probe.options).toMatchObject([{ kind: 'hls', quality: '720p', label: '720p' }])

    await manager.enqueueVideo(video, episode, '720p', { kind: 'hls' })
    const completed = await waitForState(store, episode.id, 'complete')

    expect(segmentStarts).toHaveLength(1)
    expect(completed).toMatchObject({
      kind: 'hls',
      localKind: 'hls',
      playlistIndex: 1,
      assetCount: 2,
      completedAssets: 2,
      downloadedBytes: 1024,
      totalBytes: 1024
    })
    expect(JSON.stringify(completed)).not.toContain('https://remote.test')

    const local = await manager.localVideo(episode.id)
    expect(local).toMatchObject({
      kind: 'hls',
      url: `http://native/offline/${completed.fileId}/1?type=application%2Fvnd.apple.mpegurl`
    })
  })

  it('probes, downloads, and serves DASH SegmentBase episodes with localKind dash', async () => {
    const video = { ...media, type: 'anime' as const }
    const mpdUrl = 'https://remote.test/ep1/manifest.mpd'
    const mpdBody = `<?xml version="1.0"?>
<MPD type="static" mediaPresentationDuration="PT12S">
  <Period>
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <Representation id="v1" bandwidth="1500000" width="1280" height="720" codecs="avc1.4d401f">
        <BaseURL>video.mp4</BaseURL>
        <SegmentBase indexRange="100-200"><Initialization range="0-99"/></SegmentBase>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`
    const { store } = memoryStore()
    const { engine } = engineMock(undefined, [{ kind: 'dash', url: mpdUrl }])
    const invoke = vi.fn(async (command: string): Promise<unknown> => {
      if (command === 'stream_proxy_base') return 'http://native'
      if (command === 'fetch_url') return { status: 200, headers: {}, body: mpdBody, url: mpdUrl }
      if (command === 'start_download_segments') return undefined
      if (command === 'download_asset_status') {
        return {
          state: 'complete',
          downloadedBytes: 2048,
          totalBytes: 2048,
          contentType: 'application/dash+xml',
          completedSegments: 1,
          totalSegments: 1
        }
      }
      throw new Error(`unexpected invoke: ${command}`)
    })

    const manager = new DownloadManager(engine, store, invoke)
    const probe = await manager.probeVideoOptions(video, episode)
    expect(probe.options).toMatchObject([{ kind: 'dash', quality: '720p', estimatedBytes: 2_250_000 }])

    await manager.enqueueVideo(video, episode, '720p', { kind: 'dash' })
    const completed = await waitForState(store, episode.id, 'complete')
    expect(completed).toMatchObject({ kind: 'dash', localKind: 'dash', playlistIndex: 1 })
    expect(JSON.stringify(completed)).not.toContain('https://remote.test')

    expect(await manager.localVideo(episode.id)).toMatchObject({
      kind: 'dash',
      url: `http://native/offline/${completed.fileId}/1?type=application%2Fdash%2Bxml`
    })
  })

  it('tracks live estimatedTotalBytes while downloading HLS and supports dismissing completed items without deleting files', async () => {
    const video = { ...media, type: 'anime' as const }
    const masterUrl = 'https://remote.test/est/master.m3u8'
    const masterBody = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=1280x720\n720.m3u8'
    const mediaBody = '#EXTM3U\n#EXTINF:4.0,\ns0.ts\n#EXTINF:4.0,\ns1.ts\n#EXTINF:4.0,\ns2.ts\n#EXTINF:4.0,\ns3.ts\n#EXT-X-ENDLIST'

    const { store, saves } = memoryStore()
    const { engine } = engineMock(undefined, [{ kind: 'hls', url: masterUrl }])
    let polls = 0
    const invoke = vi.fn(async (command: string, input?: { args: Record<string, unknown> }): Promise<unknown> => {
      if (command === 'stream_proxy_base') return 'http://native'
      if (command === 'fetch_url') {
        const url = String(input?.args.url)
        return { status: 200, headers: {}, body: url === masterUrl ? masterBody : mediaBody, url }
      }
      if (command === 'start_download_segments') return undefined
      if (command === 'download_asset_status') {
        polls += 1
        if (polls === 1) {
          return { state: 'downloading', downloadedBytes: 250_000, completedSegments: 1, totalSegments: 4 }
        }
        return {
          state: 'complete',
          downloadedBytes: 1_000_000,
          totalBytes: 1_000_000,
          contentType: 'application/vnd.apple.mpegurl',
          completedSegments: 4,
          totalSegments: 4
        }
      }
      throw new Error(`unexpected invoke: ${command}`)
    })

    const manager = new DownloadManager(engine, store, invoke)
    await manager.enqueueVideo(video, episode, '720p', { kind: 'hls' })
    const completed = await waitForState(store, episode.id, 'complete')

    // Initial save had manifest bandwidth estimate (800_000 * 16 / 8 = 1_600_000) and mid-download refined it
    const downloadingWithEst = saves.find((s) => s.state === 'downloading' && s.estimatedTotalBytes !== undefined)
    expect(downloadingWithEst?.estimatedTotalBytes).toBeGreaterThan(0)
    expect(completed.estimatedTotalBytes).toBeUndefined()
    expect(completed.totalBytes).toBe(1_000_000)

    // Dismissing hides from queue without invoking remove_download_files or breaking localVideo playback
    await manager.dismiss(completed.id)
    expect((await store.get(completed.id))?.dismissedFromQueue).toBe(true)
    expect(invoke).not.toHaveBeenCalledWith('remove_download_files', expect.anything())
    expect(await manager.localVideo(completed.id)).toBeDefined()
  })

  it('fails explicitly instead of falling back to the wrong audio track when requested audio disappears', async () => {
    const video = { ...media, type: 'anime' as const }
    const { store } = memoryStore()
    const { engine } = engineMock(undefined, [
      { kind: 'mp4', quality: '720p', audio: 'Legendado', url: 'https://remote.test/sub.mp4' }
    ])
    const invoke = unexpectedInvoke()
    const manager = new DownloadManager(engine, store, invoke)

    await manager.enqueueVideo(video, episode, '720p', { kind: 'mp4', audio: 'Dublado' })
    expect((await waitForState(store, episode.id, 'failed')).error).toBe('Audio track not found: Dublado')
    expect(invoke).not.toHaveBeenCalled()
  })

  it('surfaces drm unsupportedReason when all streams are DRM-protected', async () => {
    const video = { ...media, type: 'anime' as const }
    const { store } = memoryStore()
    const { engine } = engineMock(undefined, [{ kind: 'hls', url: 'https://remote.test/drm.m3u8' }])
    const invoke = vi.fn(async (command: string): Promise<unknown> => {
      if (command === 'fetch_url') {
        return {
          status: 200,
          headers: {},
          body: '#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://k"\n#EXTINF:4.0,\ns.ts\n#EXT-X-ENDLIST',
          url: 'https://remote.test/drm.m3u8'
        }
      }
      throw new Error(`unexpected invoke: ${command}`)
    })
    const manager = new DownloadManager(engine, store, invoke)

    expect(await manager.probeVideoOptions(video, episode)).toEqual({
      options: [],
      unsupportedReason: 'drm'
    })
  })

  it('rejects an exact MP4 quality when only HLS is available and kind is mp4', async () => {
    const video = { ...media, type: 'anime' as const }
    const { store } = memoryStore()
    const { engine } = engineMock(undefined, [{ kind: 'hls', quality: '720p', url: 'https://remote.test/video.m3u8' }])
    const invoke = unexpectedInvoke()
    const manager = new DownloadManager(engine, store, invoke)

    await manager.enqueueVideo(video, episode, '720p', { kind: 'mp4' })

    expect((await waitForState(store, episode.id, 'failed')).error).toBe('MP4 quality not found: 720p')
    expect(invoke).not.toHaveBeenCalled()
  })

  it('requeues and re-resolves a persisted in-progress download on initialize', async () => {
    const persisted: DownloadRecord = {
      id: episode.id,
      fileId: 'persisted-file',
      media,
      episode,
      kind: 'pages',
      state: 'downloading',
      assetCount: 1,
      completedAssets: 0,
      downloadedBytes: 4,
      totalBytes: 10,
      contentTypes: [],
      createdAt: 1,
      updatedAt: 2
    }
    const { store, saves } = memoryStore([persisted])
    const { engine, getChapterContent } = engineMock({ type: 'pages', images: ['https://remote.test/fresh.jpg'] })
    const native = nativeInvoke()
    const manager = new DownloadManager(engine, store, native.invoke)

    await manager.initialize()

    expect(saves[0]).toMatchObject({ state: 'queued' })
    expect(saves[0]?.totalBytes).toBeUndefined()
    await waitForState(store, episode.id, 'complete')
    expect(getChapterContent).toHaveBeenCalledWith(media.sourceId, episode.mediaId, episode.id)
    expect(native.calls).toEqual(['start:0:https://remote.test/fresh.jpg', 'status:0'])
  })
})
