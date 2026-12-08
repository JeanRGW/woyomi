import type { StreamSource } from '@woyomi/core'
import { isSameSiteUrl } from './runtime'
import {
  DownloadUnsupportedError,
  formatQualityLabel,
  qualitySortRank,
  resolveHttpUrl,
  type PlaylistFetcher,
  type SegmentDownloadItem,
  type SegmentDownloadPlan,
  type SegmentTrackPlan,
  type VideoDownloadOption
} from './segment-plan'

const MAX_SUBTITLE_TRACKS = 6

export interface HlsMediaRendition {
  type: 'AUDIO' | 'SUBTITLES'
  groupId: string
  name: string
  language?: string
  uri?: string
  isDefault: boolean
  autoselect: boolean
}

export interface HlsVariant {
  uri: string
  bandwidth: number
  resolution?: string
  height?: number
  codecs?: string
  audioGroup?: string
  subtitlesGroup?: string
  label: string
}

export interface ParsedHlsMaster {
  variants: HlsVariant[]
  audioRenditions: HlsMediaRendition[]
  subtitleRenditions: HlsMediaRendition[]
}

export interface ParsedHlsMediaPlaylist {
  initSegment?: SegmentDownloadItem
  segments: SegmentDownloadItem[]
  mediaType: string
  totalDuration: number
}

/** Parse an RFC 8216 attribute list (`KEY=VALUE,KEY2="quoted, value"`). */
export function parseHlsAttributes(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  let i = 0
  const len = raw.length
  while (i < len) {
    while (i < len && (raw[i] === ' ' || raw[i] === '\t' || raw[i] === ',')) i += 1
    if (i >= len) break
    const eq = raw.indexOf('=', i)
    if (eq < 0) break
    const key = raw.slice(i, eq).trim().toUpperCase()
    i = eq + 1
    let value: string
    if (raw[i] === '"') {
      i += 1
      const start = i
      while (i < len && raw[i] !== '"') i += 1
      value = raw.slice(start, i)
      if (raw[i] === '"') i += 1
      while (i < len && raw[i] !== ',') i += 1
    } else {
      const comma = raw.indexOf(',', i)
      if (comma < 0) {
        value = raw.slice(i).trim()
        i = len
      } else {
        value = raw.slice(i, comma).trim()
        i = comma + 1
      }
    }
    if (key) attrs[key] = value
  }
  return attrs
}

export function isHlsMasterPlaylist(text: string): boolean {
  return /(?:^|\r?\n)#EXT-X-STREAM-INF:/m.test(text)
}

function normalizeResolution(resolution?: string): { resolution?: string; height?: number } {
  if (!resolution) return {}
  const match = resolution.trim().match(/^(\d+)x(\d+)$/i)
  if (!match?.[1] || !match[2]) return {}
  const width = Number(match[1])
  const height = Number(match[2])
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return {}
  return { resolution: `${width}x${height}`, height }
}

export function parseHlsMaster(text: string, baseUrl: string): ParsedHlsMaster {
  const lines = text.split(/\r?\n/)
  const audioRenditions: HlsMediaRendition[] = []
  const subtitleRenditions: HlsMediaRendition[] = []
  const rawVariants: HlsVariant[] = []

  let pendingVariant: Record<string, string> | undefined
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line) continue
    if (line.startsWith('#EXT-X-SESSION-KEY:')) {
      const attrs = parseHlsAttributes(line.slice('#EXT-X-SESSION-KEY:'.length))
      const method = (attrs.METHOD ?? 'NONE').toUpperCase()
      const keyFormat = attrs.KEYFORMAT?.trim().toLowerCase()
      if (method !== 'NONE' && (method !== 'AES-128' || (keyFormat && keyFormat !== 'identity'))) {
        throw new DownloadUnsupportedError('drm', `DRM-protected HLS (${method}) cannot be downloaded.`)
      }
      continue
    }
    if (line.startsWith('#EXT-X-MEDIA:')) {
      const attrs = parseHlsAttributes(line.slice('#EXT-X-MEDIA:'.length))
      const type = attrs.TYPE
      const groupId = attrs['GROUP-ID']
      if ((type === 'AUDIO' || type === 'SUBTITLES') && groupId) {
        const uri = attrs.URI ? resolveHttpUrl(attrs.URI, baseUrl).href : undefined
        const entry: HlsMediaRendition = {
          type,
          groupId,
          name: attrs.NAME || attrs.LANGUAGE || (type === 'AUDIO' ? 'Audio' : 'Subtitles'),
          language: attrs.LANGUAGE || undefined,
          uri,
          isDefault: attrs.DEFAULT === 'YES',
          autoselect: attrs.AUTOSELECT === 'YES'
        }
        if (type === 'AUDIO') audioRenditions.push(entry)
        else subtitleRenditions.push(entry)
      }
      continue
    }
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      pendingVariant = parseHlsAttributes(line.slice('#EXT-X-STREAM-INF:'.length))
      continue
    }
    if (line.startsWith('#')) continue
    if (pendingVariant) {
      const bandwidth = Number(pendingVariant.BANDWIDTH) || 0
      const { resolution, height } = normalizeResolution(pendingVariant.RESOLUTION)
      const label = formatQualityLabel(height, bandwidth, 'HLS')
      rawVariants.push({
        uri: resolveHttpUrl(line, baseUrl).href,
        bandwidth,
        resolution,
        height,
        codecs: pendingVariant.CODECS || undefined,
        audioGroup: pendingVariant.AUDIO || undefined,
        subtitlesGroup: pendingVariant.SUBTITLES || undefined,
        label
      })
      pendingVariant = undefined
    }
  }

  // Deduplicate variants that share a display label (keep highest bandwidth).
  const byLabel = new Map<string, HlsVariant>()
  for (const variant of rawVariants) {
    const existing = byLabel.get(variant.label)
    if (!existing || variant.bandwidth > existing.bandwidth) {
      byLabel.set(variant.label, variant)
    }
  }
  const variants = [...byLabel.values()].sort(
    (a, b) => qualitySortRank(b.height, b.bandwidth, b.label) - qualitySortRank(a.height, a.bandwidth, a.label)
  )

  return { variants, audioRenditions, subtitleRenditions }
}

function parseHexIv(raw: string): number[] {
  const cleaned = raw.trim().replace(/^0x/i, '')
  if (!/^[0-9a-f]{1,32}$/i.test(cleaned)) {
    throw new Error(`Invalid HLS AES-128 IV: ${raw}`)
  }
  const padded = cleaned.padStart(32, '0')
  const bytes: number[] = []
  for (let i = 0; i < 32; i += 2) {
    bytes.push(parseInt(padded.slice(i, i + 2), 16))
  }
  return bytes
}

function mediaSequenceToIv(sequence: number): number[] {
  const bytes = new Array<number>(16).fill(0)
  let value = BigInt(sequence)
  for (let i = 15; i >= 0 && value > 0n; i -= 1) {
    bytes[i] = Number(value & 0xffn)
    value >>= 8n
  }
  return bytes
}

function parseByteRangeSpec(spec: string, previousEnd?: number): { start: number; length: number } {
  const parts = spec.trim().split('@')
  const length = Number(parts[0])
  if (!Number.isInteger(length) || length <= 0) {
    throw new Error(`Invalid HLS byte range length: ${spec}`)
  }
  const start = parts[1] !== undefined ? Number(parts[1]) : previousEnd
  if (start === undefined || !Number.isInteger(start) || start < 0) {
    throw new Error(`Invalid HLS byte range offset: ${spec}`)
  }
  return { start, length }
}

function inferTrackMediaType(
  kind: 'video' | 'audio' | 'subtitle',
  hasInitSegment: boolean,
  sampleUrl?: string
): string {
  if (kind === 'subtitle') return 'text/vtt'
  let pathname = ''
  if (sampleUrl) {
    try {
      pathname = new URL(sampleUrl).pathname.toLowerCase()
    } catch {
      pathname = sampleUrl.toLowerCase()
    }
  }
  const looksFmp4 =
    hasInitSegment
    || pathname.endsWith('.m4s')
    || pathname.endsWith('.mp4')
    || pathname.endsWith('.m4a')
    || pathname.endsWith('.m4v')
    || pathname.endsWith('.cmf')
    || pathname.endsWith('.cmfv')
    || pathname.endsWith('.cmfa')
  if (kind === 'audio') {
    if (looksFmp4) return 'audio/mp4'
    if (pathname.endsWith('.aac')) return 'audio/aac'
    if (pathname.endsWith('.mp3')) return 'audio/mpeg'
    return 'video/mp2t'
  }
  return looksFmp4 ? 'video/mp4' : 'video/mp2t'
}

export function parseHlsMediaPlaylist(
  text: string,
  baseUrl: string,
  referenceUrl: URL,
  hasHeaders: boolean,
  trackKind: 'video' | 'audio' | 'subtitle' = 'video'
): ParsedHlsMediaPlaylist {
  const lines = text.split(/\r?\n/)
  let hasEndList = false
  let mediaSequence = 0
  let initSegment: SegmentDownloadItem | undefined
  let currentKey: { url: string; iv?: number[]; sendHeaders: boolean } | undefined
  let pendingDuration: number | undefined
  let pendingRangeRaw: string | undefined
  let pendingDiscontinuity = false
  const lastRangeEndByUrl = new Map<string, number>()
  const segments: SegmentDownloadItem[] = []
  let totalDuration = 0

  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line) continue

    if (line === '#EXT-X-ENDLIST') {
      hasEndList = true
      continue
    }
    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      const parsed = Number(line.slice('#EXT-X-MEDIA-SEQUENCE:'.length).trim())
      if (Number.isInteger(parsed) && parsed >= 0) mediaSequence = parsed
      continue
    }
    if (line === '#EXT-X-DISCONTINUITY') {
      pendingDiscontinuity = true
      continue
    }
    if (line.startsWith('#EXT-X-KEY:')) {
      const attrs = parseHlsAttributes(line.slice('#EXT-X-KEY:'.length))
      const method = (attrs.METHOD ?? 'NONE').toUpperCase()
      if (method === 'NONE') {
        currentKey = undefined
        continue
      }
      if (method !== 'AES-128') {
        throw new DownloadUnsupportedError('drm', `DRM-protected HLS (${method}) cannot be downloaded.`)
      }
      const keyFormat = attrs.KEYFORMAT?.trim().toLowerCase()
      if (keyFormat && keyFormat !== 'identity') {
        throw new DownloadUnsupportedError('drm', `DRM-protected HLS (${keyFormat}) cannot be downloaded.`)
      }
      if (!attrs.URI) {
        throw new DownloadUnsupportedError('drm', 'Encrypted HLS key is missing URI.')
      }
      const keyUrl = resolveHttpUrl(attrs.URI, baseUrl)
      currentKey = {
        url: keyUrl.href,
        iv: attrs.IV ? parseHexIv(attrs.IV) : undefined,
        sendHeaders: hasHeaders && isSameSiteUrl(keyUrl, referenceUrl)
      }
      continue
    }
    if (line.startsWith('#EXT-X-MAP:')) {
      const attrs = parseHlsAttributes(line.slice('#EXT-X-MAP:'.length))
      if (!attrs.URI) continue
      const mapUrl = resolveHttpUrl(attrs.URI, baseUrl)
      const range = attrs.BYTERANGE ? parseByteRangeSpec(attrs.BYTERANGE, 0) : undefined
      const candidate: SegmentDownloadItem = {
        url: mapUrl.href,
        rangeStart: range?.start,
        rangeLength: range?.length,
        duration: 0,
        keyUrl: currentKey?.url,
        keyIv: currentKey ? (currentKey.iv ?? mediaSequenceToIv(mediaSequence)) : undefined,
        keySendHeaders: currentKey?.sendHeaders,
        sendHeaders: hasHeaders && isSameSiteUrl(mapUrl, referenceUrl)
      }
      if (!initSegment) {
        initSegment = candidate
      } else if (
        initSegment.url !== candidate.url
        || initSegment.rangeStart !== candidate.rangeStart
        || initSegment.rangeLength !== candidate.rangeLength
      ) {
        throw new DownloadUnsupportedError(
          'unsupported',
          'HLS playlists with multiple initialization maps are not supported.'
        )
      }
      continue
    }
    if (line.startsWith('#EXTINF:')) {
      const value = line.slice('#EXTINF:'.length).split(',')[0]?.trim() ?? ''
      const parsed = Number(value)
      pendingDuration = Number.isFinite(parsed) && parsed > 0 ? parsed : 1
      continue
    }
    if (line.startsWith('#EXT-X-BYTERANGE:')) {
      pendingRangeRaw = line.slice('#EXT-X-BYTERANGE:'.length).trim()
      continue
    }
    if (line.startsWith('#')) continue

    const segUrl = resolveHttpUrl(line, baseUrl)
    const range = pendingRangeRaw
      ? parseByteRangeSpec(pendingRangeRaw, lastRangeEndByUrl.get(segUrl.href))
      : undefined
    if (range) {
      lastRangeEndByUrl.set(segUrl.href, range.start + range.length)
    }

    const duration = pendingDuration ?? 1
    const seqIndex = mediaSequence + segments.length
    segments.push({
      url: segUrl.href,
      rangeStart: range?.start,
      rangeLength: range?.length,
      duration,
      discontinuity: pendingDiscontinuity || undefined,
      keyUrl: currentKey?.url,
      keyIv: currentKey ? (currentKey.iv ?? mediaSequenceToIv(seqIndex)) : undefined,
      keySendHeaders: currentKey?.sendHeaders,
      sendHeaders: hasHeaders && isSameSiteUrl(segUrl, referenceUrl)
    })
    totalDuration += duration
    pendingDuration = undefined
    pendingRangeRaw = undefined
    pendingDiscontinuity = false
  }

  if (!hasEndList) {
    throw new DownloadUnsupportedError('live', 'Live or unfinished HLS streams cannot be downloaded.')
  }
  if (segments.length === 0) {
    throw new DownloadUnsupportedError('unsupported', 'HLS playlist contains no media segments.')
  }

  const mediaType = inferTrackMediaType(trackKind, !!initSegment, initSegment?.url ?? segments[0]?.url)
  return { initSegment, segments, mediaType, totalDuration }
}

function selectAudioRendition(renditions: HlsMediaRendition[], groupId: string): HlsMediaRendition | undefined {
  // Select across ALL renditions in the group first: per RFC 8216 a DEFAULT=YES
  // rendition without a URI means default audio is muxed in the video stream.
  const group = renditions.filter((r) => r.groupId === groupId)
  const preferred = group.find((r) => r.isDefault) ?? group.find((r) => r.autoselect) ?? group[0]
  return preferred?.uri ? preferred : undefined
}

function selectSubtitleRenditions(renditions: HlsMediaRendition[], groupId: string): HlsMediaRendition[] {
  const candidates = renditions.filter((r) => r.groupId === groupId && !!r.uri)
  const score = (entry: HlsMediaRendition): number => {
    let s = 0
    if (entry.isDefault) s += 100
    if (entry.autoselect) s += 20
    const lang = entry.language?.toLowerCase() ?? ''
    if (lang === 'en' || lang.startsWith('en-')) s += 10
    if (lang === 'pt' || lang.startsWith('pt-')) s += 10
    return s
  }
  return [...candidates].sort((a, b) => score(b) - score(a)).slice(0, MAX_SUBTITLE_TRACKS)
}

function headersForUrl(
  targetUrl: string,
  referenceUrl: URL,
  headers?: Record<string, string>
): Record<string, string> | undefined {
  if (!headers || Object.keys(headers).length === 0) return undefined
  return isSameSiteUrl(new URL(targetUrl), referenceUrl) ? headers : undefined
}

export async function probeHlsStream(
  stream: StreamSource,
  fetchPlaylist: PlaylistFetcher
): Promise<VideoDownloadOption[]> {
  const fetched = await fetchPlaylist(stream.url, stream.headers)
  // Anchor same-site header forwarding to the plugin-declared stream URL rather
  // than a cross-site redirect destination.
  const referenceUrl = new URL(stream.url)
  const hasHeaders = !!stream.headers && Object.keys(stream.headers).length > 0

  if (isHlsMasterPlaylist(fetched.body)) {
    const master = parseHlsMaster(fetched.body, fetched.finalUrl)
    if (master.variants.length === 0) {
      throw new DownloadUnsupportedError('unsupported', 'HLS master playlist contains no variants.')
    }
    return master.variants.map((variant) => ({
      id: `hls:${stream.audio ?? ''}:${variant.label}`,
      label: stream.audio ? `${variant.label} (${stream.audio})` : variant.label,
      kind: 'hls',
      quality: variant.label,
      audio: stream.audio,
      sortRank: qualitySortRank(variant.height, variant.bandwidth, variant.label)
    }))
  }

  // Direct media playlist: validate VOD & DRM up front so the UI surfaces clear feedback.
  parseHlsMediaPlaylist(fetched.body, fetched.finalUrl, referenceUrl, hasHeaders, 'video')
  const quality = stream.quality?.trim() || 'HLS'
  return [
    {
      id: `hls:${stream.audio ?? ''}:${quality}`,
      label: stream.audio ? `${quality} (${stream.audio})` : quality,
      kind: 'hls',
      quality,
      audio: stream.audio,
      sortRank: qualitySortRank(undefined, undefined, quality)
    }
  ]
}

export async function buildHlsDownloadPlan(
  stream: StreamSource,
  selectedQuality: string,
  fetchPlaylist: PlaylistFetcher
): Promise<SegmentDownloadPlan> {
  const fetched = await fetchPlaylist(stream.url, stream.headers)
  const referenceUrl = new URL(stream.url)
  const hasHeaders = !!stream.headers && Object.keys(stream.headers).length > 0

  if (!isHlsMasterPlaylist(fetched.body)) {
    const declaredQuality = stream.quality?.trim() || 'HLS'
    if (selectedQuality !== declaredQuality) {
      throw new Error(`HLS quality not found: ${selectedQuality}`)
    }
    const media = parseHlsMediaPlaylist(fetched.body, fetched.finalUrl, referenceUrl, hasHeaders, 'video')
    const track: SegmentTrackPlan = {
      kind: 'video',
      assetIndex: 0,
      mediaType: media.mediaType,
      initSegment: media.initSegment,
      segments: media.segments,
      isDefault: true,
      autoselect: true
    }
    return {
      localKind: 'hls',
      playlistIndex: 1,
      tracks: [track],
      manifest: { kind: 'hls', playlistIndex: 1 },
      totalSegments: (media.initSegment ? 1 : 0) + media.segments.length
    }
  }

  const master = parseHlsMaster(fetched.body, fetched.finalUrl)
  if (master.variants.length === 0) {
    throw new DownloadUnsupportedError('unsupported', 'HLS master playlist contains no variants.')
  }
  const variant =
    master.variants.find((item) => item.label === selectedQuality)
    ?? (selectedQuality === (stream.quality?.trim() || 'HLS') ? master.variants[0] : undefined)
  if (!variant) {
    throw new Error(`HLS quality not found: ${selectedQuality}`)
  }

  const videoFetched = await fetchPlaylist(variant.uri, headersForUrl(variant.uri, referenceUrl, stream.headers))
  const videoMedia = parseHlsMediaPlaylist(videoFetched.body, videoFetched.finalUrl, referenceUrl, hasHeaders, 'video')

  const tracks: SegmentTrackPlan[] = [
    {
      kind: 'video',
      assetIndex: 0,
      mediaType: videoMedia.mediaType,
      initSegment: videoMedia.initSegment,
      segments: videoMedia.segments,
      isDefault: true,
      autoselect: true,
      bandwidth: variant.bandwidth || undefined,
      resolution: variant.resolution,
      codecs: variant.codecs
    }
  ]

  if (variant.audioGroup) {
    const audioRendition = selectAudioRendition(master.audioRenditions, variant.audioGroup)
    if (audioRendition?.uri) {
      const audioFetched = await fetchPlaylist(
        audioRendition.uri,
        headersForUrl(audioRendition.uri, referenceUrl, stream.headers)
      )
      const audioMedia = parseHlsMediaPlaylist(
        audioFetched.body,
        audioFetched.finalUrl,
        referenceUrl,
        hasHeaders,
        'audio'
      )
      tracks.push({
        kind: 'audio',
        assetIndex: tracks.length,
        mediaType: audioMedia.mediaType,
        initSegment: audioMedia.initSegment,
        segments: audioMedia.segments,
        name: audioRendition.name,
        language: audioRendition.language,
        isDefault: true,
        autoselect: true
      })
    }
  }

  if (variant.subtitlesGroup) {
    const subRenditions = selectSubtitleRenditions(master.subtitleRenditions, variant.subtitlesGroup)
    for (const sub of subRenditions) {
      if (!sub.uri) continue
      try {
        const subFetched = await fetchPlaylist(sub.uri, headersForUrl(sub.uri, referenceUrl, stream.headers))
        const subMedia = parseHlsMediaPlaylist(
          subFetched.body,
          subFetched.finalUrl,
          referenceUrl,
          hasHeaders,
          'subtitle'
        )
        tracks.push({
          kind: 'subtitle',
          assetIndex: tracks.length,
          mediaType: 'text/vtt',
          initSegment: subMedia.initSegment,
          segments: subMedia.segments,
          name: sub.name,
          language: sub.language,
          isDefault: sub.isDefault,
          autoselect: sub.autoselect
        })
      } catch (error) {
        // A broken or unsupported subtitle track should not fail the video download.
        console.warn(`skipping HLS subtitle track ${sub.name}:`, error)
      }
    }
  }

  let playlistIndex: number
  if (tracks.length === 1) {
    playlistIndex = 1
  } else {
    const trackCount = tracks.length
    tracks.forEach((track, i) => {
      track.assetIndex = i
      track.playlistIndex = trackCount + i
    })
    playlistIndex = trackCount * 2
  }

  const totalSegments = tracks.reduce(
    (sum, track) => sum + (track.initSegment ? 1 : 0) + track.segments.length,
    0
  )
  const estimatedBytes =
    variant.bandwidth > 0 && videoMedia.totalDuration > 0
      ? Math.round((variant.bandwidth * videoMedia.totalDuration) / 8)
      : undefined

  return {
    localKind: 'hls',
    playlistIndex,
    tracks,
    manifest: { kind: 'hls', playlistIndex },
    estimatedBytes,
    totalSegments
  }
}
