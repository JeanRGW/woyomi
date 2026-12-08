// @vitest-environment jsdom
import type { StreamSource } from '@woyomi/core'
import { describe, expect, it } from 'vitest'
import { buildDashDownloadPlan, parseIsoDuration, probeDashStream } from './dash-plan'
import { DownloadUnsupportedError, type PlaylistFetcher } from './segment-plan'

function mockFetcher(body: string, finalUrl?: string): PlaylistFetcher {
  return async (url) => ({ body, finalUrl: finalUrl ?? url, headers: {} })
}

describe('dash-plan', () => {
  it('parses ISO-8601 MPD durations', () => {
    expect(parseIsoDuration('PT24M12.5S')).toBe(1452.5)
    expect(parseIsoDuration('PT1H2M3S')).toBe(3723)
    expect(parseIsoDuration('PT10S')).toBe(10)
    expect(parseIsoDuration('')).toBe(0)
  })

  it('probes SegmentTemplate MPD with estimated sizes and expands into local HLS fMP4 tracks', async () => {
    const mpd = `<?xml version="1.0"?>
<MPD type="static" mediaPresentationDuration="PT10S">
  <Period>
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <SegmentTemplate timescale="1000" duration="5000" startNumber="1" initialization="init-$RepresentationID$.mp4" media="seg-$RepresentationID$-$Number%03d$.m4s"/>
      <Representation id="v1080" bandwidth="2000000" width="1920" height="1080" codecs="avc1.640028"/>
      <Representation id="v720" bandwidth="1000000" width="1280" height="720" codecs="avc1.4d401f"/>
    </AdaptationSet>
    <AdaptationSet contentType="audio" mimeType="audio/mp4" lang="ja">
      <SegmentTemplate timescale="1000" initialization="aud-init.mp4" media="aud-$Time$.m4s">
        <SegmentTimeline>
          <S t="0" d="5000" r="1"/>
        </SegmentTimeline>
      </SegmentTemplate>
      <Representation id="a128" bandwidth="128000" codecs="mp4a.40.2"/>
    </AdaptationSet>
  </Period>
</MPD>`

    const stream: StreamSource = {
      url: 'https://cdn.example.com/dash/manifest.mpd',
      kind: 'dash',
      headers: { Referer: 'https://example.com/' }
    }
    const fetcher = mockFetcher(mpd)

    const options = await probeDashStream(stream, fetcher)
    expect(options.map((o) => ({ quality: o.quality, estimatedBytes: o.estimatedBytes }))).toEqual([
      { quality: '1080p', estimatedBytes: Math.round(((2_000_000 + 128_000) * 10) / 8) },
      { quality: '720p', estimatedBytes: Math.round(((1_000_000 + 128_000) * 10) / 8) }
    ])

    const plan = await buildDashDownloadPlan(stream, '1080p', fetcher)
    expect(plan.localKind).toBe('hls')
    expect(plan.playlistIndex).toBe(4)
    expect(plan.totalSegments).toBe(6) // video(init+2) + audio(init+2)
    expect(plan.tracks[0]).toMatchObject({
      kind: 'video',
      assetIndex: 0,
      playlistIndex: 2,
      mediaType: 'video/mp4',
      codecs: 'avc1.640028,mp4a.40.2'
    })
    expect(plan.tracks[0]?.initSegment?.url).toBe('https://cdn.example.com/dash/init-v1080.mp4')
    expect(plan.tracks[0]?.segments.map((s) => s.url)).toEqual([
      'https://cdn.example.com/dash/seg-v1080-001.m4s',
      'https://cdn.example.com/dash/seg-v1080-002.m4s'
    ])
    expect(plan.tracks[1]?.segments.map((s) => s.url)).toEqual([
      'https://cdn.example.com/dash/aud-0.m4s',
      'https://cdn.example.com/dash/aud-5000.m4s'
    ])
  })

  it('builds a local MPD for SegmentBase streams (including WebM)', async () => {
    const mpd = `<?xml version="1.0"?>
<MPD type="static" mediaPresentationDuration="PT30S">
  <Period>
    <AdaptationSet contentType="video" mimeType="video/webm">
      <Representation id="vp9" bandwidth="1600000" width="1280" height="720" codecs="vp9">
        <BaseURL>https://media.example.com/video.webm</BaseURL>
        <SegmentBase indexRange="218-600"><Initialization range="0-217"/></SegmentBase>
      </Representation>
    </AdaptationSet>
    <AdaptationSet contentType="audio" mimeType="audio/webm" lang="en">
      <Representation id="opus" bandwidth="128000" codecs="opus">
        <BaseURL>https://other.cdn.net/audio.webm</BaseURL>
        <SegmentBase indexRange="100-300"><Initialization range="0-99"/></SegmentBase>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`

    const stream: StreamSource = {
      url: 'https://api.example.com/ep1.mpd',
      kind: 'dash',
      headers: { Referer: 'https://example.com/' }
    }
    const plan = await buildDashDownloadPlan(stream, '720p', mockFetcher(mpd))
    expect(plan.localKind).toBe('dash')
    expect(plan.playlistIndex).toBe(2)
    expect(plan.tracks).toHaveLength(2)
    expect(plan.tracks[0]?.segments[0]?.sendHeaders).toBe(true)
    expect(plan.tracks[1]?.segments[0]?.sendHeaders).toBe(false)
    expect(plan.manifest.kind).toBe('dash')
    if (plan.manifest.kind === 'dash') {
      expect(plan.manifest.mpdXml).toContain('<BaseURL>0?type=video%2Fwebm</BaseURL>')
      expect(plan.manifest.mpdXml).toContain('<BaseURL>1?type=audio%2Fwebm</BaseURL>')
      expect(plan.manifest.mpdXml).toContain('indexRange="218-600"')
    }
  })

  it('expands SegmentList with byte ranges', async () => {
    const mpd = `<?xml version="1.0"?>
<MPD type="static" mediaPresentationDuration="PT8S">
  <Period>
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <Representation id="v1" bandwidth="900000" height="480">
        <BaseURL>video.mp4</BaseURL>
        <SegmentList timescale="1" duration="4">
          <Initialization range="0-511"/>
          <SegmentURL mediaRange="512-2047"/>
          <SegmentURL mediaRange="2048-4095"/>
        </SegmentList>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`

    const stream: StreamSource = { url: 'https://cdn.example.com/list.mpd', kind: 'dash' }
    const plan = await buildDashDownloadPlan(stream, '480p', mockFetcher(mpd))
    expect(plan.localKind).toBe('hls')
    expect(plan.tracks[0]?.initSegment).toMatchObject({ rangeStart: 0, rangeLength: 512 })
    expect(plan.tracks[0]?.segments).toMatchObject([
      { rangeStart: 512, rangeLength: 1536, duration: 4 },
      { rangeStart: 2048, rangeLength: 2048, duration: 4 }
    ])
  })

  it('rejects dynamic (live) and ContentProtection (DRM) DASH manifests', async () => {
    const live = `<MPD type="dynamic"><Period/></MPD>`
    const drm = `<MPD type="static" mediaPresentationDuration="PT10S">
      <Period>
        <AdaptationSet contentType="video" mimeType="video/mp4">
          <ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"/>
          <Representation id="v1" bandwidth="1000000" height="720"><BaseURL>v.mp4</BaseURL></Representation>
        </AdaptationSet>
      </Period>
    </MPD>`

    await expect(probeDashStream({ url: 'https://cdn.example/live.mpd', kind: 'dash' }, mockFetcher(live))).rejects.toMatchObject({
      reason: 'live'
    })
    await expect(probeDashStream({ url: 'https://cdn.example/drm.mpd', kind: 'dash' }, mockFetcher(drm))).rejects.toMatchObject({
      reason: 'drm'
    })
    await expect(probeDashStream({ url: 'https://cdn.example/drm.mpd', kind: 'dash' }, mockFetcher(drm))).rejects.toBeInstanceOf(
      DownloadUnsupportedError
    )
  })

  it('rejects multi-period, missing-BaseURL, and DRM-only-audio MPDs; handles non-zero SegmentTimeline t and MSE audio priority', async () => {
    const multiPeriod = `<MPD type="static" mediaPresentationDuration="PT20S"><Period id="1"/><Period id="2"/></MPD>`
    await expect(
      probeDashStream({ url: 'https://cdn.example/mp.mpd', kind: 'dash' }, mockFetcher(multiPeriod))
    ).rejects.toMatchObject({ reason: 'unsupported' })

    // Representation without addressing/BaseURL must not download the MPD XML as video
    const noBase = `<MPD type="static" mediaPresentationDuration="PT10S"><Period><AdaptationSet contentType="video" mimeType="video/mp4"><Representation id="v1" bandwidth="1000000" height="720"/></AdaptationSet></Period></MPD>`
    await expect(
      probeDashStream({ url: 'https://cdn.example/nobase.mpd', kind: 'dash' }, mockFetcher(noBase))
    ).rejects.toMatchObject({ reason: 'unsupported' })

    // Non-zero start t with r="-1" + audio codec priority (mp4a over ec-3) + bandwidth-only label
    const offsetMpd = `<?xml version="1.0"?>
<MPD type="static" mediaPresentationDuration="PT12S">
  <Period>
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <SegmentTemplate timescale="1000" initialization="init.mp4" media="v-$Time$.m4s">
        <SegmentTimeline><S t="500000" d="4000" r="-1"/></SegmentTimeline>
      </SegmentTemplate>
      <Representation id="v1" bandwidth="2500000" codecs="avc1.640028"/>
    </AdaptationSet>
    <AdaptationSet contentType="audio" mimeType="audio/mp4">
      <SegmentTemplate timescale="1000" duration="4000" startNumber="1" initialization="a-$RepresentationID$.mp4" media="a-$RepresentationID$-$Number$.m4s"/>
      <Representation id="ac3" bandwidth="384000" codecs="ec-3"/>
      <Representation id="aac" bandwidth="128000" codecs="mp4a.40.2"/>
    </AdaptationSet>
  </Period>
</MPD>`
    const stream: StreamSource = { url: 'https://cdn.example/off.mpd', kind: 'dash' }
    const opts = await probeDashStream(stream, mockFetcher(offsetMpd))
    expect(opts.map((o) => o.quality)).toEqual(['2.5 Mbps'])
    const plan = await buildDashDownloadPlan(stream, '2.5 Mbps', mockFetcher(offsetMpd))
    expect(plan.tracks[0]?.segments).toHaveLength(3)
    expect(plan.tracks[0]?.segments.map((s) => s.url)).toEqual([
      'https://cdn.example/v-500000.m4s',
      'https://cdn.example/v-504000.m4s',
      'https://cdn.example/v-508000.m4s'
    ])
    // Preferred mp4a.40.2 over higher-bitrate ec-3
    expect(plan.tracks[1]?.initSegment?.url).toBe('https://cdn.example/a-aac.mp4')

    // Demuxed MP4 SegmentTemplate video paired ONLY with incompatible WebM audio must not download silent video
    const incompatibleAudio = `<?xml version="1.0"?>
<MPD type="static" mediaPresentationDuration="PT10S">
  <Period>
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <SegmentTemplate timescale="1" duration="5" startNumber="1" initialization="init.mp4" media="v-$Number$.m4s"/>
      <Representation id="v1" bandwidth="1500000" height="720"/>
    </AdaptationSet>
    <AdaptationSet contentType="audio" mimeType="audio/webm">
      <SegmentTemplate timescale="1" duration="5" startNumber="1" initialization="a.webm" media="a-$Number$.webm"/>
      <Representation id="a1" bandwidth="128000"/>
    </AdaptationSet>
  </Period>
</MPD>`
    await expect(
      probeDashStream({ url: 'https://cdn.example/incompat.mpd', kind: 'dash' }, mockFetcher(incompatibleAudio))
    ).rejects.toMatchObject({ reason: 'unsupported' })

    // Fixed-duration SegmentTemplate exceeding MAX_DASH_SEGMENTS (20_000) is rejected before OOM
    const hugeTemplate = `<?xml version="1.0"?>
<MPD type="static" mediaPresentationDuration="PT2H">
  <Period>
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <SegmentTemplate timescale="1000" duration="1" startNumber="1" media="v-$Number$.m4s"/>
      <Representation id="v1" bandwidth="1000000" height="720"/>
    </AdaptationSet>
  </Period>
</MPD>`
    await expect(
      buildDashDownloadPlan({ url: 'https://cdn.example/huge.mpd', kind: 'dash' }, '720p', mockFetcher(hugeTemplate))
    ).rejects.toMatchObject({ reason: 'unsupported' })
  })
})
