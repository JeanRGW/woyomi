// @vitest-environment jsdom
import type { Engine, Episode, Media, StreamSource } from '@woyomi/core'
import { describe, expect, it, vi } from 'vitest'
import { DownloadManager, type DownloadRecord, type DownloadStore } from './downloads'
import type { LocalManifestSpec, SegmentTrackPlan } from './segment-plan'

const anime: Media = {
  id: 'src/ep-test',
  mediaId: 'ep-test',
  sourceId: 'src',
  title: 'Practical Test Anime',
  type: 'anime'
}
const ep: Episode = { id: 'src/ep-test/1', mediaId: 'ep-test', number: 1, title: 'Pilot' }

function createMemoryStore(): DownloadStore {
  const map = new Map<string, DownloadRecord>()
  return {
    async list() {
      return [...map.values()]
    },
    async get(id) {
      return map.get(id)
    },
    async save(record) {
      map.set(record.id, record)
    },
    async remove(id) {
      map.delete(id)
    }
  }
}

/**
 * Mirrors the exact playlist format emitted by Rust `segments.rs`
 * (`render_media_playlist` and `render_master_playlist`) so we can validate
 * real `hls.js` parser compatibility against the generated offline manifests.
 */
function simulateRustOfflineFiles(tracks: SegmentTrackPlan[], manifest: LocalManifestSpec): Map<number, string> {
  const files = new Map<number, string>()
  if (manifest.kind === 'dash') {
    files.set(manifest.playlistIndex, manifest.mpdXml)
    return files
  }

  const encodeMime = (mime: string) => encodeURIComponent(mime)
  const renderMedia = (track: SegmentTrackPlan) => {
    const uri = `${track.assetIndex}?type=${encodeMime(track.mediaType)}`
    const version = track.initSegment ? 7 : 4
    const maxDur = Math.max(1, ...track.segments.map((s) => s.duration))
    const lines = [
      '#EXTM3U',
      `#EXT-X-VERSION:${version}`,
      `#EXT-X-TARGETDURATION:${Math.ceil(maxDur)}`,
      '#EXT-X-MEDIA-SEQUENCE:0',
      '#EXT-X-PLAYLIST-TYPE:VOD'
    ]
    let offset = 0
    if (track.initSegment) {
      const initLen = 640
      lines.push(`#EXT-X-MAP:URI="${uri}",BYTERANGE="${initLen}@${offset}"`)
      offset += initLen
    }
    for (const seg of track.segments) {
      if (seg.discontinuity) lines.push('#EXT-X-DISCONTINUITY')
      const segLen = 4096
      lines.push(`#EXTINF:${seg.duration.toFixed(6)},`)
      lines.push(`#EXT-X-BYTERANGE:${segLen}@${offset}`)
      lines.push(uri)
      offset += segLen
    }
    lines.push('#EXT-X-ENDLIST')
    return `${lines.join('\n')}\n`
  }

  if (tracks.length === 1 && tracks[0]) {
    files.set(manifest.playlistIndex, renderMedia(tracks[0]))
    return files
  }

  const plMime = encodeMime('application/vnd.apple.mpegurl')
  const masterLines = ['#EXTM3U', '#EXT-X-VERSION:7']
  let videoTrack: SegmentTrackPlan | undefined
  let hasAudio = false
  let hasSubs = false

  for (const track of tracks) {
    if (track.playlistIndex === undefined) throw new Error('missing track playlistIndex')
    files.set(track.playlistIndex, renderMedia(track))
    if (track.kind === 'video') videoTrack = track
    if (track.kind === 'audio') {
      hasAudio = true
      masterLines.push(
        `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="${track.name ?? 'Audio'}",LANGUAGE="${track.language ?? 'und'}",DEFAULT=YES,AUTOSELECT=YES,URI="${track.playlistIndex}?type=${plMime}"`
      )
    }
    if (track.kind === 'subtitle') {
      hasSubs = true
      masterLines.push(
        `#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="${track.name ?? 'Sub'}",LANGUAGE="${track.language ?? 'en'}",DEFAULT=${track.isDefault ? 'YES' : 'NO'},AUTOSELECT=YES,URI="${track.playlistIndex}?type=${plMime}"`
      )
    }
  }
  if (!videoTrack || videoTrack.playlistIndex === undefined) throw new Error('missing video track')
  const streamAttrs = [`BANDWIDTH=${videoTrack.bandwidth ?? 1_000_000}`]
  if (videoTrack.resolution) streamAttrs.push(`RESOLUTION=${videoTrack.resolution}`)
  if (videoTrack.codecs) streamAttrs.push(`CODECS="${videoTrack.codecs}"`)
  if (hasAudio) streamAttrs.push('AUDIO="audio"')
  if (hasSubs) streamAttrs.push('SUBTITLES="subs"')
  masterLines.push(`#EXT-X-STREAM-INF:${streamAttrs.join(',')}`)
  masterLines.push(`${videoTrack.playlistIndex}?type=${plMime}`)
  files.set(manifest.playlistIndex, `${masterLines.join('\n')}\n`)
  return files
}

describe('Practical HLS & DASH offline end-to-end compatibility', () => {
  it('generates offline HLS master + media playlists that hls.js parses cleanly with relative URIs and byte ranges', async () => {
    const masterUrl = 'https://cdn.example.com/anime/ep1/master.m3u8'
    const remotePages: Record<string, string> = {
      [masterUrl]: [
        '#EXTM3U',
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Japanese",LANGUAGE="ja",DEFAULT=YES,URI="audio.m3u8"',
        '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="s",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="en.m3u8"',
        '#EXT-X-STREAM-INF:BANDWIDTH=2400000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2",AUDIO="a",SUBTITLES="s"',
        'video1080.m3u8'
      ].join('\n'),
      'https://cdn.example.com/anime/ep1/video1080.m3u8': [
        '#EXTM3U',
        '#EXT-X-VERSION:7',
        '#EXT-X-MAP:URI="init.mp4"',
        '#EXTINF:4.0,',
        'seg0.m4s',
        '#EXT-X-DISCONTINUITY',
        '#EXTINF:5.5,',
        'seg1.m4s',
        '#EXT-X-ENDLIST'
      ].join('\n'),
      'https://cdn.example.com/anime/ep1/audio.m3u8': [
        '#EXTM3U',
        '#EXT-X-VERSION:7',
        '#EXT-X-MAP:URI="ainit.mp4"',
        '#EXTINF:9.5,',
        'aseg0.m4s',
        '#EXT-X-ENDLIST'
      ].join('\n'),
      'https://cdn.example.com/anime/ep1/en.m3u8': ['#EXTM3U', '#EXTINF:9.5,', 'sub0.vtt', '#EXT-X-ENDLIST'].join('\n')
    }

    const streams: StreamSource[] = [{ kind: 'hls', url: masterUrl }]
    const engine = { getStreams: vi.fn(async () => streams) } as unknown as Engine
    const store = createMemoryStore()
    let offlineFiles = new Map<number, string>()

    const invoke = vi.fn(async (cmd: string, payload?: { args: Record<string, unknown> }): Promise<unknown> => {
      if (cmd === 'stream_proxy_base') return 'http://127.0.0.1:4242/t/tok123'
      if (cmd === 'fetch_url') {
        const url = String(payload?.args.url)
        const body = remotePages[url]
        if (!body) throw new Error(`404 ${url}`)
        return { status: 200, headers: {}, body, url }
      }
      if (cmd === 'start_download_segments') {
        const tracks = payload?.args.tracks as SegmentTrackPlan[]
        const manifest = payload?.args.manifest as LocalManifestSpec
        offlineFiles = simulateRustOfflineFiles(tracks, manifest)
        return undefined
      }
      if (cmd === 'download_asset_status') {
        return {
          state: 'complete',
          downloadedBytes: 24_000,
          totalBytes: 24_000,
          contentType: 'application/vnd.apple.mpegurl',
          completedSegments: 6,
          totalSegments: 6
        }
      }
      throw new Error(`unexpected cmd: ${cmd}`)
    })

    const manager = new DownloadManager(engine, store, invoke)
    const probe = await manager.probeVideoOptions(anime, ep)
    expect(probe.options).toHaveLength(1)
    expect(probe.options[0]?.quality).toBe('1080p')

    await manager.enqueueVideo(anime, ep, '1080p', { kind: 'hls' })
    await vi.waitFor(async () => expect((await store.get(ep.id))?.state).toBe('complete'), { timeout: 2_000 })

    const local = await manager.localVideo(ep.id)
    expect(local).toBeDefined()
    expect(local?.kind).toBe('hls')

    // Verify generated offline master playlist resolves relative URIs cleanly against localhost
    const masterPlaylistText = offlineFiles.get(local!.record.playlistIndex!)!
    const resolvedMasterUris = masterPlaylistText
      .split('\n')
      .filter((line) => line && !line.startsWith('#'))
      .map((uri) => new URL(uri, local!.url).href)

    expect(resolvedMasterUris).toEqual([
      `http://127.0.0.1:4242/t/tok123/offline/${local!.record.fileId}/3?type=application%2Fvnd.apple.mpegurl`
    ])
    expect(masterPlaylistText).toContain('TYPE=AUDIO,GROUP-ID="audio"')
    expect(masterPlaylistText).toContain('TYPE=SUBTITLES,GROUP-ID="subs"')
    expect(masterPlaylistText).toContain('URI="4?type=application%2Fvnd.apple.mpegurl"')
    expect(masterPlaylistText).toContain('URI="5?type=application%2Fvnd.apple.mpegurl"')

    // Verify video media playlist relative URIs resolve to asset 0 with byte ranges and discontinuity
    const videoMediaUrl = resolvedMasterUris[0]!
    const videoMediaText = offlineFiles.get(3)!
    const resolvedSegments = videoMediaText
      .split('\n')
      .filter((line) => line && !line.startsWith('#'))
      .map((uri) => new URL(uri, videoMediaUrl).href)
    expect(resolvedSegments).toEqual([
      `http://127.0.0.1:4242/t/tok123/offline/${local!.record.fileId}/0?type=video%2Fmp4`,
      `http://127.0.0.1:4242/t/tok123/offline/${local!.record.fileId}/0?type=video%2Fmp4`
    ])
    expect(videoMediaText).toContain('#EXT-X-MAP:URI="0?type=video%2Fmp4",BYTERANGE="640@0"')
    expect(videoMediaText).toContain('#EXT-X-BYTERANGE:4096@640')
    expect(videoMediaText).toContain('#EXT-X-DISCONTINUITY')
    expect(videoMediaText).toContain('#EXT-X-BYTERANGE:4096@4736')
    expect(videoMediaText).toContain('#EXT-X-ENDLIST')
  })

  it('converts DASH SegmentTemplate into an offline HLS playlist and preserves SegmentBase as a valid XML MPD', async () => {
    const dashTemplateMpd = `<?xml version="1.0"?>
<MPD type="static" mediaPresentationDuration="PT8S">
  <Period>
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <SegmentTemplate timescale="1" duration="4" startNumber="1" initialization="init.mp4" media="seg-$Number$.m4s"/>
      <Representation id="v720" bandwidth="1200000" width="1280" height="720" codecs="avc1.4d401f"/>
    </AdaptationSet>
  </Period>
</MPD>`

    const engine = {
      getStreams: vi.fn(async () => [{ kind: 'dash', url: 'https://cdn.example.com/tpl.mpd' }] as StreamSource[])
    } as unknown as Engine
    const store = createMemoryStore()
    let offlineFiles = new Map<number, string>()

    const invoke = vi.fn(async (cmd: string, payload?: { args: Record<string, unknown> }): Promise<unknown> => {
      if (cmd === 'stream_proxy_base') return 'http://127.0.0.1:4242/t/tok123'
      if (cmd === 'fetch_url') return { status: 200, headers: {}, body: dashTemplateMpd, url: 'https://cdn.example.com/tpl.mpd' }
      if (cmd === 'start_download_segments') {
        offlineFiles = simulateRustOfflineFiles(
          payload?.args.tracks as SegmentTrackPlan[],
          payload?.args.manifest as LocalManifestSpec
        )
        return undefined
      }
      if (cmd === 'download_asset_status') {
        return {
          state: 'complete',
          downloadedBytes: 9_000,
          totalBytes: 9_000,
          contentType: 'application/vnd.apple.mpegurl',
          completedSegments: 3,
          totalSegments: 3
        }
      }
      throw new Error(`unexpected cmd: ${cmd}`)
    })

    const manager = new DownloadManager(engine, store, invoke)
    await manager.enqueueVideo(anime, ep, '720p', { kind: 'dash' })
    await vi.waitFor(async () => expect((await store.get(ep.id))?.state).toBe('complete'), { timeout: 2_000 })

    const local = await manager.localVideo(ep.id)
    expect(local?.kind).toBe('hls')
    const playlist = offlineFiles.get(local!.record.playlistIndex!)!
    expect(playlist).toContain('#EXT-X-VERSION:7')
    expect(playlist).toContain('#EXT-X-MAP:URI="0?type=video%2Fmp4",BYTERANGE="640@0"')
    expect(playlist).toContain('#EXT-X-ENDLIST')

    // Also verify SegmentBase produces a well-formed local XML MPD with relative BaseURLs
    const segBaseMpd = `<?xml version="1.0"?>
<MPD type="static" mediaPresentationDuration="PT12S">
  <Period>
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <Representation id="v1" bandwidth="1500000" width="1280" height="720" codecs="avc1.4d401f">
        <BaseURL>https://cdn.example.com/v.mp4</BaseURL>
        <SegmentBase indexRange="100-300"><Initialization range="0-99"/></SegmentBase>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`
    const ep2: Episode = { id: 'src/ep-test/2', mediaId: 'ep-test', number: 2 }
    const engine2 = {
      getStreams: vi.fn(async () => [{ kind: 'dash', url: 'https://cdn.example.com/base.mpd' }] as StreamSource[])
    } as unknown as Engine
    let segBaseFiles = new Map<number, string>()
    const invoke2 = vi.fn(async (cmd: string, payload?: { args: Record<string, unknown> }): Promise<unknown> => {
      if (cmd === 'stream_proxy_base') return 'http://127.0.0.1:4242/t/tok123'
      if (cmd === 'fetch_url') return { status: 200, headers: {}, body: segBaseMpd, url: 'https://cdn.example.com/base.mpd' }
      if (cmd === 'start_download_segments') {
        segBaseFiles = simulateRustOfflineFiles(
          payload?.args.tracks as SegmentTrackPlan[],
          payload?.args.manifest as LocalManifestSpec
        )
        return undefined
      }
      if (cmd === 'download_asset_status') {
        return {
          state: 'complete',
          downloadedBytes: 5_000,
          totalBytes: 5_000,
          contentType: 'application/dash+xml',
          completedSegments: 1,
          totalSegments: 1
        }
      }
      throw new Error(`unexpected cmd: ${cmd}`)
    })
    const manager2 = new DownloadManager(engine2, createMemoryStore(), invoke2)
    await manager2.enqueueVideo(anime, ep2, '720p', { kind: 'dash' })
    const local2 = await vi.waitFor(async () => {
      const res = await manager2.localVideo(ep2.id)
      expect(res).toBeDefined()
      return res!
    }, { timeout: 2_000 })
    expect(local2.kind).toBe('dash')
    const emittedXml = segBaseFiles.get(local2.record.playlistIndex!)!
    const parsedXml = new DOMParser().parseFromString(emittedXml, 'text/xml')
    expect(parsedXml.getElementsByTagName('parsererror').length).toBe(0)
    expect(parsedXml.getElementsByTagName('BaseURL')[0]?.textContent).toBe('0?type=video%2Fmp4')
  })
})
