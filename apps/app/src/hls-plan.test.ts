import type { StreamSource } from '@woyomi/core'
import { describe, expect, it } from 'vitest'
import {
  buildHlsDownloadPlan,
  parseHlsAttributes,
  parseHlsMaster,
  parseHlsMediaPlaylist,
  probeHlsStream
} from './hls-plan'
import { DownloadUnsupportedError, type PlaylistFetcher } from './segment-plan'

function mockFetcher(pages: Record<string, { body: string; finalUrl?: string }>): PlaylistFetcher {
  return async (url) => {
    const hit = pages[url]
    if (!hit) throw new Error(`unexpected fetch: ${url}`)
    return { body: hit.body, finalUrl: hit.finalUrl ?? url, headers: {} }
  }
}

describe('hls-plan', () => {
  it('parses RFC 8216 attribute lists with quoted commas', () => {
    const attrs = parseHlsAttributes(
      'TYPE=AUDIO,GROUP-ID="aud,1",NAME="Japanese, Stereo",LANGUAGE="ja",DEFAULT=YES,URI="audio/index.m3u8"'
    )
    expect(attrs).toEqual({
      TYPE: 'AUDIO',
      'GROUP-ID': 'aud,1',
      NAME: 'Japanese, Stereo',
      LANGUAGE: 'ja',
      DEFAULT: 'YES',
      URI: 'audio/index.m3u8'
    })
  })

  it('probes master variants deduplicated by quality and sorted highest first', async () => {
    const master = [
      '#EXTM3U',
      '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=1280x720',
      '720-low.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=2400000,RESOLUTION=1920x1080',
      '1080.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=1280x720',
      '720-high.m3u8'
    ].join('\n')
    const stream: StreamSource = {
      url: 'https://cdn.example.com/ep1/master.m3u8',
      kind: 'hls',
      audio: 'Legendado'
    }
    const parsed = parseHlsMaster(master, stream.url)
    expect(parsed.variants.map((v) => [v.label, v.uri])).toEqual([
      ['1080p', 'https://cdn.example.com/ep1/1080.m3u8'],
      ['720p', 'https://cdn.example.com/ep1/720-high.m3u8']
    ])

    const options = await probeHlsStream(stream, mockFetcher({ [stream.url]: { body: master } }))
    expect(options.map((o) => ({ quality: o.quality, label: o.label, audio: o.audio }))).toEqual([
      { quality: '1080p', label: '1080p (Legendado)', audio: 'Legendado' },
      { quality: '720p', label: '720p (Legendado)', audio: 'Legendado' }
    ])
  })

  it('builds a multi-track plan with fMP4 init segment, demuxed audio, subtitles, AES-128 IVs, and same-site headers', async () => {
    const masterUrl = 'https://api.example.com/stream/ep1'
    const redirectedMaster = 'https://cdn1.example.com/hls/ep1/master.m3u8'
    const master = [
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Japanese",LANGUAGE="ja",DEFAULT=YES,URI="audio/index.m3u8"',
      '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="sub",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="subs/en.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2",AUDIO="aud",SUBTITLES="sub"',
      'video/1080.m3u8'
    ].join('\n')

    const videoMedia = [
      '#EXTM3U',
      '#EXT-X-MEDIA-SEQUENCE:5',
      '#EXT-X-KEY:METHOD=AES-128,URI="keys/k1.bin"',
      '#EXT-X-MAP:URI="init.mp4",BYTERANGE="720@0"',
      '#EXTINF:4.0,',
      '#EXT-X-BYTERANGE:1000@720',
      'seg.m4s',
      '#EXT-X-DISCONTINUITY',
      '#EXT-X-KEY:METHOD=AES-128,URI="https://thirdparty.other/k2.bin",IV=0x0000000000000000000000000000002a',
      '#EXTINF:6.0,',
      '#EXT-X-BYTERANGE:1500',
      'seg.m4s',
      '#EXT-X-ENDLIST'
    ].join('\n')

    const audioMedia = [
      '#EXTM3U',
      '#EXT-X-MAP:URI="init.m4a"',
      '#EXTINF:10.0,',
      'https://thirdparty.other/a1.m4s',
      '#EXT-X-ENDLIST'
    ].join('\n')

    const subMedia = ['#EXTM3U', '#EXTINF:10.0,', 'en-0.vtt', '#EXT-X-ENDLIST'].join('\n')

    const fetcher = mockFetcher({
      [masterUrl]: { body: master, finalUrl: redirectedMaster },
      'https://cdn1.example.com/hls/ep1/video/1080.m3u8': { body: videoMedia },
      'https://cdn1.example.com/hls/ep1/audio/index.m3u8': { body: audioMedia },
      'https://cdn1.example.com/hls/ep1/subs/en.m3u8': { body: subMedia }
    })

    const stream: StreamSource = {
      url: masterUrl,
      kind: 'hls',
      headers: { Referer: 'https://example.com/' }
    }

    const plan = await buildHlsDownloadPlan(stream, '1080p', fetcher)
    expect(plan.localKind).toBe('hls')
    expect(plan.tracks).toHaveLength(3)
    expect(plan.playlistIndex).toBe(6)
    expect(plan.totalSegments).toBe(6) // video(init+2) + audio(init+1) + sub(1)
    expect(plan.estimatedBytes).toBe(2_500_000) // 2_000_000 bps * 10s / 8

    const [video, audio, sub] = plan.tracks
    expect(video?.assetIndex).toBe(0)
    expect(video?.playlistIndex).toBe(3)
    expect(video?.mediaType).toBe('video/mp4')
    expect(video?.initSegment).toMatchObject({
      url: 'https://cdn1.example.com/hls/ep1/video/init.mp4',
      rangeStart: 0,
      rangeLength: 720,
      keyUrl: 'https://cdn1.example.com/hls/ep1/video/keys/k1.bin',
      keySendHeaders: true,
      sendHeaders: true
    })
    // Segment 0 uses mediaSequence 5 as 16-byte big-endian IV
    expect(video?.segments[0]?.keyIv).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 5])
    expect(video?.segments[0]?.rangeStart).toBe(720)
    expect(video?.segments[0]?.rangeLength).toBe(1000)
    // Segment 1 uses explicit IV 0x2a, running byte range offset 1720, discontinuity, and cross-site key has keySendHeaders=false
    expect(video?.segments[1]?.discontinuity).toBe(true)
    expect(video?.segments[1]?.rangeStart).toBe(1720)
    expect(video?.segments[1]?.rangeLength).toBe(1500)
    expect(video?.segments[1]?.keyIv).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 42])
    expect(video?.segments[1]?.keySendHeaders).toBe(false)

    // Cross-site audio segment must not receive source headers
    expect(audio?.assetIndex).toBe(1)
    expect(audio?.playlistIndex).toBe(4)
    expect(audio?.mediaType).toBe('audio/mp4')
    expect(audio?.segments[0]?.sendHeaders).toBe(false)

    expect(sub?.assetIndex).toBe(2)
    expect(sub?.playlistIndex).toBe(5)
    expect(sub?.mediaType).toBe('text/vtt')
  })

  it('rejects live HLS playlists without EXT-X-ENDLIST', () => {
    const live = ['#EXTM3U', '#EXTINF:4.0,', 'seg1.ts'].join('\n')
    expect(() =>
      parseHlsMediaPlaylist(live, 'https://cdn.example/live.m3u8', new URL('https://cdn.example/live.m3u8'), false)
    ).toThrow(DownloadUnsupportedError)
    try {
      parseHlsMediaPlaylist(live, 'https://cdn.example/live.m3u8', new URL('https://cdn.example/live.m3u8'), false)
    } catch (error) {
      expect((error as DownloadUnsupportedError).reason).toBe('live')
    }
  })

  it('rejects DRM-protected SAMPLE-AES and FairPlay playlists', () => {
    const sampleAes = ['#EXTM3U', '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://key"', '#EXTINF:4.0,', 's.ts', '#EXT-X-ENDLIST'].join('\n')
    const fairPlay = [
      '#EXTM3U',
      '#EXT-X-KEY:METHOD=AES-128,URI="https://cdn.example/k",KEYFORMAT="com.apple.streamingkeydelivery"',
      '#EXTINF:4.0,',
      's.ts',
      '#EXT-X-ENDLIST'
    ].join('\n')

    for (const body of [sampleAes, fairPlay]) {
      try {
        parseHlsMediaPlaylist(body, 'https://cdn.example/p.m3u8', new URL('https://cdn.example/p.m3u8'), false)
        expect.unreachable('should have thrown')
      } catch (error) {
        expect(error).toBeInstanceOf(DownloadUnsupportedError)
        expect((error as DownloadUnsupportedError).reason).toBe('drm')
      }
    }
  })

  it('labels bandwidth-only variants distinctly, checks direct-playlist quality, and preserves muxed default audio', async () => {
    const bwMaster = [
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Default Muxed",DEFAULT=YES',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Commentary",DEFAULT=NO,URI="commentary.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=3000000,AUDIO="a"',
      'high.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=800000,AUDIO="a"',
      'low.m3u8'
    ].join('\n')
    const highMedia = ['#EXTM3U', '#EXTINF:4.0,', 's0.ts', '#EXT-X-ENDLIST'].join('\n')
    const stream: StreamSource = { url: 'https://cdn.example.com/m.m3u8', kind: 'hls' }
    const fetcher = mockFetcher({
      [stream.url]: { body: bwMaster },
      'https://cdn.example.com/high.m3u8': { body: highMedia }
    })

    const options = await probeHlsStream(stream, fetcher)
    expect(options.map((o) => o.quality)).toEqual(['3 Mbps', '800 kbps'])

    // Muxed DEFAULT=YES audio (no URI) must NOT be overridden by non-default commentary track
    const plan = await buildHlsDownloadPlan(stream, '3 Mbps', fetcher)
    expect(plan.tracks).toHaveLength(1)

    // Direct media playlist rejects mismatched selectedQuality
    const directStream: StreamSource = { url: 'https://cdn.example.com/high.m3u8', kind: 'hls', quality: '720p' }
    await expect(buildHlsDownloadPlan(directStream, '1080p', fetcher)).rejects.toThrow('HLS quality not found: 1080p')

    // Master EXT-X-SESSION-KEY DRM is rejected during probe
    const sessionKeyMaster = [
      '#EXTM3U',
      '#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,URI="skd://fairplay"',
      '#EXT-X-STREAM-INF:BANDWIDTH=1000000',
      'v.m3u8'
    ].join('\n')
    await expect(
      probeHlsStream({ url: 'https://cdn.example.com/drm.m3u8', kind: 'hls' }, mockFetcher({ 'https://cdn.example.com/drm.m3u8': { body: sessionKeyMaster } }))
    ).rejects.toMatchObject({ reason: 'drm' })

    // Multiple distinct EXT-X-MAP tags are rejected rather than silently dropped
    const multiMap = [
      '#EXTM3U',
      '#EXT-X-MAP:URI="init1.mp4"',
      '#EXTINF:4.0,',
      's1.m4s',
      '#EXT-X-DISCONTINUITY',
      '#EXT-X-MAP:URI="init2.mp4"',
      '#EXTINF:4.0,',
      's2.m4s',
      '#EXT-X-ENDLIST'
    ].join('\n')
    expect(() =>
      parseHlsMediaPlaylist(multiMap, 'https://cdn.example.com/p.m3u8', new URL('https://cdn.example.com/p.m3u8'), false)
    ).toThrow(DownloadUnsupportedError)
  })
})
