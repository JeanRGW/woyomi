import type { StreamKind } from '@woyomi/core'

export type UnsupportedDownloadReason = 'drm' | 'live' | 'unsupported'

export class DownloadUnsupportedError extends Error {
  constructor(
    public readonly reason: UnsupportedDownloadReason,
    message: string
  ) {
    super(message)
    this.name = 'DownloadUnsupportedError'
  }
}

export interface PlaylistFetchResult {
  body: string
  finalUrl: string
  headers: Record<string, string>
}

export type PlaylistFetcher = (url: string, headers?: Record<string, string>) => Promise<PlaylistFetchResult>

export interface SegmentDownloadItem {
  url: string
  rangeStart?: number
  rangeLength?: number
  duration: number
  discontinuity?: boolean
  keyUrl?: string
  keyIv?: number[]
  keySendHeaders?: boolean
  sendHeaders: boolean
}

export interface SegmentTrackPlan {
  kind: 'video' | 'audio' | 'subtitle'
  assetIndex: number
  playlistIndex?: number
  mediaType: string
  initSegment?: SegmentDownloadItem
  segments: SegmentDownloadItem[]
  name?: string
  language?: string
  isDefault?: boolean
  autoselect?: boolean
  bandwidth?: number
  resolution?: string
  codecs?: string
}

export type LocalManifestSpec =
  | { kind: 'hls'; playlistIndex: number }
  | { kind: 'dash'; playlistIndex: number; mpdXml: string }

export interface SegmentDownloadPlan {
  localKind: StreamKind
  playlistIndex: number
  tracks: SegmentTrackPlan[]
  manifest: LocalManifestSpec
  estimatedBytes?: number
  totalSegments: number
}

export interface VideoDownloadOption {
  id: string
  label: string
  kind: StreamKind
  quality: string
  audio?: string
  estimatedBytes?: number
  sortRank: number
}

export function formatQualityLabel(height?: number, bandwidth?: number, fallback?: string): string {
  if (height !== undefined && Number.isFinite(height) && height > 0) {
    return `${Math.round(height)}p`
  }
  if (fallback && fallback.trim()) return fallback.trim()
  if (bandwidth !== undefined && Number.isFinite(bandwidth) && bandwidth > 0) {
    if (bandwidth >= 1_000_000) {
      const mbps = (bandwidth / 1_000_000).toFixed(1).replace(/\.0$/, '')
      return `${mbps} Mbps`
    }
    return `${Math.max(1, Math.round(bandwidth / 1000))} kbps`
  }
  return 'Auto'
}

export function qualitySortRank(height?: number, bandwidth?: number, label?: string): number {
  if (height !== undefined && Number.isFinite(height) && height > 0) {
    return height * 1_000_000_000 + (bandwidth ?? 0)
  }
  const match = label?.match(/(\d{3,4})p/i)
  if (match?.[1]) {
    return Number(match[1]) * 1_000_000_000 + (bandwidth ?? 0)
  }
  if (label) {
    if (/\b(?:4k|uhd)\b/i.test(label)) return 2160 * 1_000_000_000 + (bandwidth ?? 0)
    if (/\b(?:2k|qhd)\b/i.test(label)) return 1440 * 1_000_000_000 + (bandwidth ?? 0)
    if (/\b(?:fhd|full\s*hd)\b/i.test(label)) return 1080 * 1_000_000_000 + (bandwidth ?? 0)
    if (/\bhd\b/i.test(label)) return 720 * 1_000_000_000 + (bandwidth ?? 0)
    if (/\bsd\b/i.test(label)) return 480 * 1_000_000_000 + (bandwidth ?? 0)
  }
  return bandwidth ?? 0
}

export function resolveHttpUrl(raw: string, baseUrl: string): URL {
  const resolved = new URL(raw, baseUrl)
  if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
    throw new Error(`Unsupported segment URL scheme: ${resolved.protocol}`)
  }
  return resolved
}
