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

const MAX_DASH_SEGMENTS = 20_000

interface XmlElementLike {
  tagName: string
  localName?: string
  textContent: string | null
  childNodes: ArrayLike<XmlNodeLike>
  getAttribute(name: string): string | null
}

interface XmlNodeLike {
  nodeType: number
  tagName?: string
  localName?: string
  textContent: string | null
  childNodes?: ArrayLike<XmlNodeLike>
  getAttribute?(name: string): string | null
}

type AddressingMode = 'template' | 'list' | 'base'

interface DashRepresentationInfo {
  id: string
  kind: 'video' | 'audio'
  mimeType: string
  codecs?: string
  bandwidth: number
  width?: number
  height?: number
  language?: string
  role?: string
  label: string
  baseUrl: string
  hasExplicitBaseUrl: boolean
  mode: AddressingMode
  hasDrm: boolean
  isMp4: boolean
  isWebm: boolean
  durationSeconds: number
  templateEl?: XmlElementLike
  parentTemplateEl?: XmlElementLike
  listEl?: XmlElementLike
  parentListEl?: XmlElementLike
  segmentBaseEl?: XmlElementLike
  parentSegmentBaseEl?: XmlElementLike
}

function parseXmlDocument(xml: string): XmlElementLike {
  if (typeof globalThis.DOMParser !== 'function') {
    throw new DownloadUnsupportedError('unsupported', 'XML parser is unavailable in this environment.')
  }
  const doc = new globalThis.DOMParser().parseFromString(xml, 'text/xml')
  const root = doc.documentElement as unknown as XmlElementLike | null
  if (!root || localTagName(root) === 'parsererror' || doc.getElementsByTagName('parsererror').length > 0) {
    throw new DownloadUnsupportedError('unsupported', 'Invalid DASH manifest XML.')
  }
  return root
}

function localTagName(el: XmlElementLike): string {
  const raw = el.localName || el.tagName || ''
  const colon = raw.indexOf(':')
  return (colon >= 0 ? raw.slice(colon + 1) : raw).toLowerCase()
}

function directChildren(parent: XmlElementLike, name: string): XmlElementLike[] {
  const target = name.toLowerCase()
  const out: XmlElementLike[] = []
  const nodes = parent.childNodes
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i]
    if (!node || node.nodeType !== 1 || !node.tagName) continue
    const el = node as unknown as XmlElementLike
    if (localTagName(el) === target) out.push(el)
  }
  return out
}

function firstChild(parent: XmlElementLike, name: string): XmlElementLike | undefined {
  return directChildren(parent, name)[0]
}

export function parseIsoDuration(raw?: string | null): number {
  if (!raw) return 0
  const match = raw
    .trim()
    .match(/^P(?:(\d+(?:\.\d+)?)Y)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i)
  if (!match) return 0
  const years = Number(match[1] ?? 0)
  const months = Number(match[2] ?? 0)
  const days = Number(match[3] ?? 0)
  const hours = Number(match[4] ?? 0)
  const minutes = Number(match[5] ?? 0)
  const seconds = Number(match[6] ?? 0)
  return (((years * 365 + months * 30 + days) * 24 + hours) * 60 + minutes) * 60 + seconds
}

function resolveBaseUrl(element: XmlElementLike, currentBase: string): { url: string; explicit: boolean } {
  const baseEl = firstChild(element, 'BaseURL')
  const text = baseEl?.textContent?.trim()
  if (!text) return { url: currentBase, explicit: false }
  return { url: resolveHttpUrl(text, currentBase).href, explicit: true }
}

function readRoleValue(element: XmlElementLike): string | undefined {
  const roleEl = firstChild(element, 'Role')
  return roleEl?.getAttribute('value')?.trim().toLowerCase() || undefined
}

function hasContentProtection(element: XmlElementLike): boolean {
  return directChildren(element, 'ContentProtection').length > 0
}

function detectTrackKind(setEl: XmlElementLike, repEl: XmlElementLike, mimeType: string): 'video' | 'audio' | undefined {
  const contentType = (repEl.getAttribute('contentType') ?? setEl.getAttribute('contentType') ?? '').toLowerCase()
  if (contentType === 'video' || mimeType.startsWith('video/')) return 'video'
  if (contentType === 'audio' || mimeType.startsWith('audio/')) return 'audio'
  if (repEl.getAttribute('height') || repEl.getAttribute('width')) return 'video'
  return undefined
}

function parseByteRangeAttr(raw?: string | null): { start: number; length: number } | undefined {
  if (!raw) return undefined
  const match = raw.trim().match(/^(\d+)-(\d+)$/)
  if (!match?.[1] || !match[2]) return undefined
  const start = Number(match[1])
  const end = Number(match[2])
  if (!Number.isInteger(start) || !Number.isInteger(end) || end < start) return undefined
  return { start, length: end - start + 1 }
}

function parseDashManifest(xml: string, manifestUrl: string): {
  durationSeconds: number
  videoReps: DashRepresentationInfo[]
  audioReps: DashRepresentationInfo[]
  hasAnyDrm: boolean
} {
  const mpd = parseXmlDocument(xml)
  if (localTagName(mpd) !== 'mpd') {
    throw new DownloadUnsupportedError('unsupported', 'Manifest root element is not <MPD>.')
  }
  const mpdType = (mpd.getAttribute('type') ?? 'static').toLowerCase()
  if (mpdType === 'dynamic') {
    throw new DownloadUnsupportedError('live', 'Live DASH streams cannot be downloaded.')
  }

  const mpdDuration = parseIsoDuration(mpd.getAttribute('mediaPresentationDuration'))
  const mpdBase = resolveBaseUrl(mpd, manifestUrl)
  const periods = directChildren(mpd, 'Period')
  if (periods.length === 0) {
    throw new DownloadUnsupportedError('unsupported', 'DASH manifest contains no <Period>.')
  }
  if (periods.length > 1) {
    throw new DownloadUnsupportedError('unsupported', 'Multi-period DASH manifests are not supported.')
  }
  const period = periods[0]!
  const periodDuration = parseIsoDuration(period.getAttribute('duration')) || mpdDuration
  const periodBase = resolveBaseUrl(period, mpdBase.url)
  const periodTemplate = firstChild(period, 'SegmentTemplate')
  const periodList = firstChild(period, 'SegmentList')
  const periodBaseEl = firstChild(period, 'SegmentBase')

  const videoReps: DashRepresentationInfo[] = []
  const audioReps: DashRepresentationInfo[] = []
  let hasAnyDrm = false

  for (const setEl of directChildren(period, 'AdaptationSet')) {
    const setDrm = hasContentProtection(setEl)
    if (setDrm) hasAnyDrm = true
    const setBase = resolveBaseUrl(setEl, periodBase.url)
    const setMime = (setEl.getAttribute('mimeType') ?? '').toLowerCase()
    const setCodecs = setEl.getAttribute('codecs') ?? undefined
    const setWidth = Number(setEl.getAttribute('width') ?? 0) || undefined
    const setHeight = Number(setEl.getAttribute('height') ?? 0) || undefined
    const setLang = setEl.getAttribute('lang') ?? undefined
    const setRole = readRoleValue(setEl)
    const setTemplate = firstChild(setEl, 'SegmentTemplate') ?? periodTemplate
    const setList = firstChild(setEl, 'SegmentList') ?? periodList
    const setSegBase = firstChild(setEl, 'SegmentBase') ?? periodBaseEl

    for (const repEl of directChildren(setEl, 'Representation')) {
      const repDrm = setDrm || hasContentProtection(repEl)
      if (repDrm) hasAnyDrm = true
      const mimeType = (repEl.getAttribute('mimeType') ?? setMime).toLowerCase()
      const kind = detectTrackKind(setEl, repEl, mimeType)
      if (!kind) continue

      const repBase = resolveBaseUrl(repEl, setBase.url)
      const hasExplicitBaseUrl =
        repBase.explicit || setBase.explicit || periodBase.explicit || mpdBase.explicit
      const repTemplate = firstChild(repEl, 'SegmentTemplate')
      const repList = firstChild(repEl, 'SegmentList')
      const repSegBase = firstChild(repEl, 'SegmentBase')

      let mode: AddressingMode
      if (repTemplate || setTemplate) mode = 'template'
      else if (repList || setList) mode = 'list'
      else mode = 'base'

      const bandwidth = Number(repEl.getAttribute('bandwidth') ?? 0) || 0
      const width = Number(repEl.getAttribute('width') ?? 0) || setWidth
      const height = Number(repEl.getAttribute('height') ?? 0) || setHeight
      const codecs = repEl.getAttribute('codecs') ?? setCodecs
      const id = repEl.getAttribute('id') ?? `${kind}-${bandwidth}`
      const effectiveMime = mimeType || (kind === 'video' ? 'video/mp4' : 'audio/mp4')
      const isWebm = effectiveMime.includes('webm')
      const isMp4 = effectiveMime.includes('mp4')

      const info: DashRepresentationInfo = {
        id,
        kind,
        mimeType: effectiveMime,
        codecs,
        bandwidth,
        width,
        height,
        language: setLang,
        role: readRoleValue(repEl) ?? setRole,
        label: formatQualityLabel(height, bandwidth, 'DASH'),
        baseUrl: repBase.url,
        hasExplicitBaseUrl,
        mode,
        hasDrm: repDrm,
        isMp4,
        isWebm,
        durationSeconds: periodDuration,
        templateEl: repTemplate,
        parentTemplateEl: setTemplate,
        listEl: repList,
        parentListEl: setList,
        segmentBaseEl: repSegBase,
        parentSegmentBaseEl: setSegBase
      }
      if (kind === 'video') videoReps.push(info)
      else audioReps.push(info)
    }
  }

  return { durationSeconds: periodDuration, videoReps, audioReps, hasAnyDrm }
}

function isUsableSegmentBase(rep: DashRepresentationInfo, manifestUrl: string): boolean {
  if (!rep.hasExplicitBaseUrl || rep.baseUrl === manifestUrl) return false
  try {
    const pathname = new URL(rep.baseUrl).pathname
    if (pathname.endsWith('/')) return false
  } catch {
    return false
  }
  const segBase = rep.segmentBaseEl ?? rep.parentSegmentBaseEl
  const initEl = segBase ? firstChild(segBase, 'Initialization') : undefined
  if (initEl?.getAttribute('sourceURL')) return false
  return rep.isMp4 || rep.isWebm
}

function isDownloadableRepresentation(rep: DashRepresentationInfo, manifestUrl: string): boolean {
  if (rep.hasDrm) return false
  if (rep.mode === 'base') return isUsableSegmentBase(rep, manifestUrl)
  return rep.isMp4
}

function audioCodecPriority(codecs?: string): number {
  const c = (codecs ?? '').toLowerCase()
  if (!c || c.includes('mp4a') || c.includes('aac') || c.includes('opus') || c.includes('vorbis') || c.includes('flac')) {
    return 2
  }
  if (c.includes('ec-3') || c.includes('ac-3') || c.includes('dtsc')) return 0
  return 1
}

function audioRolePriority(role?: string): number {
  if (role === 'main') return 2
  if (role === 'commentary' || role === 'description' || role === 'supplementary') return 0
  return 1
}

function pickBestAudio(
  audioReps: DashRepresentationInfo[],
  videoRep: DashRepresentationInfo,
  manifestUrl: string
): DashRepresentationInfo | undefined {
  if (audioReps.length > 0 && audioReps.every((r) => r.hasDrm)) {
    throw new DownloadUnsupportedError('drm', 'DRM-protected DASH audio tracks cannot be downloaded.')
  }
  const valid = audioReps.filter((rep) => {
    if (rep.hasDrm) return false
    if (videoRep.mode === 'base') return rep.mode === 'base' && isUsableSegmentBase(rep, manifestUrl)
    return rep.mode !== 'base' && rep.isMp4
  })
  if (valid.length === 0) return undefined
  const sameContainer = valid.filter((r) => r.isMp4 === videoRep.isMp4)
  const pool = sameContainer.length > 0 ? sameContainer : valid
  return [...pool].sort(
    (a, b) =>
      audioRolePriority(b.role) - audioRolePriority(a.role)
      || audioCodecPriority(b.codecs) - audioCodecPriority(a.codecs)
      || b.bandwidth - a.bandwidth
  )[0]
}

function expandDashTemplateString(
  template: string,
  vars: { id: string; bandwidth: number; number?: number; time?: number }
): string {
  return template.replace(/\$([A-Za-z]+)?(?:%0?(\d+)d)?\$|\$\$/g, (match, token?: string, padWidth?: string) => {
    if (match === '$$') return '$'
    if (!token) return match
    const formatNum = (value: number): string => {
      const str = String(Math.trunc(value))
      return padWidth ? str.padStart(Number(padWidth), '0') : str
    }
    switch (token) {
      case 'RepresentationID':
        return vars.id
      case 'Bandwidth':
        return formatNum(vars.bandwidth)
      case 'Number':
        return vars.number !== undefined ? formatNum(vars.number) : match
      case 'Time':
        return vars.time !== undefined ? formatNum(vars.time) : match
      default:
        return match
    }
  })
}

function templateAttr(rep: DashRepresentationInfo, name: string): string | undefined {
  return rep.templateEl?.getAttribute(name) ?? rep.parentTemplateEl?.getAttribute(name) ?? undefined
}

function buildSegmentedTrack(
  rep: DashRepresentationInfo,
  referenceUrl: URL,
  hasHeaders: boolean
): { initSegment?: SegmentDownloadItem; segments: SegmentDownloadItem[]; totalDuration: number } {
  if (rep.mode === 'template') {
    const mediaTpl = templateAttr(rep, 'media')
    if (!mediaTpl) {
      throw new DownloadUnsupportedError('unsupported', 'DASH SegmentTemplate is missing media attribute.')
    }
    const initTpl = templateAttr(rep, 'initialization')
    const timescale = Number(templateAttr(rep, 'timescale') ?? 1) || 1
    const startNumber = Number(templateAttr(rep, 'startNumber') ?? 1)
    const fixedDuration = Number(templateAttr(rep, 'duration') ?? 0)

    let initSegment: SegmentDownloadItem | undefined
    if (initTpl) {
      const initRaw = expandDashTemplateString(initTpl, { id: rep.id, bandwidth: rep.bandwidth })
      const initUrl = resolveHttpUrl(initRaw, rep.baseUrl)
      initSegment = {
        url: initUrl.href,
        duration: 0,
        sendHeaders: hasHeaders && isSameSiteUrl(initUrl, referenceUrl)
      }
    }

    const timeline =
      (rep.templateEl ? firstChild(rep.templateEl, 'SegmentTimeline') : undefined)
      ?? (rep.parentTemplateEl ? firstChild(rep.parentTemplateEl, 'SegmentTimeline') : undefined)

    const segments: SegmentDownloadItem[] = []
    let totalDuration = 0

    if (timeline) {
      const presentationTimeOffset = Number(templateAttr(rep, 'presentationTimeOffset') ?? 0) || 0
      const sElements = directChildren(timeline, 'S')
      const firstTAttr = sElements[0]?.getAttribute('t')
      const firstStartTick =
        firstTAttr !== null && firstTAttr !== undefined && Number.isFinite(Number(firstTAttr))
          ? Number(firstTAttr)
          : presentationTimeOffset
      let currentTime = firstStartTick
      let segNumber = Number.isFinite(startNumber) ? startNumber : 1
      const periodEndTicks =
        rep.durationSeconds > 0 ? firstStartTick + Math.round(rep.durationSeconds * timescale) : 0

      for (let i = 0; i < sElements.length; i += 1) {
        const sEl = sElements[i]
        if (!sEl) continue
        const tAttr = sEl.getAttribute('t')
        if (tAttr !== null) {
          const parsedT = Number(tAttr)
          if (Number.isFinite(parsedT)) currentTime = parsedT
        }
        const d = Number(sEl.getAttribute('d') ?? 0)
        if (!Number.isFinite(d) || d <= 0) continue
        const rAttr = sEl.getAttribute('r')
        let repeatCount = rAttr !== null ? Number(rAttr) : 0
        if (repeatCount < 0) {
          const nextTAttr = sElements[i + 1]?.getAttribute('t')
          const endTick = nextTAttr !== null && nextTAttr !== undefined ? Number(nextTAttr) : periodEndTicks
          const remaining = Math.max(0, endTick - currentTime)
          repeatCount = Math.max(0, Math.ceil(remaining / d) - 1)
        }
        const iterations = repeatCount + 1
        if (segments.length + iterations > MAX_DASH_SEGMENTS) {
          throw new DownloadUnsupportedError(
            'unsupported',
            `DASH manifest exceeds segment limit (${MAX_DASH_SEGMENTS}).`
          )
        }
        const durSec = d / timescale
        for (let k = 0; k < iterations; k += 1) {
          const rawUrl = expandDashTemplateString(mediaTpl, {
            id: rep.id,
            bandwidth: rep.bandwidth,
            number: segNumber,
            time: currentTime
          })
          const segUrl = resolveHttpUrl(rawUrl, rep.baseUrl)
          segments.push({
            url: segUrl.href,
            duration: durSec,
            sendHeaders: hasHeaders && isSameSiteUrl(segUrl, referenceUrl)
          })
          totalDuration += durSec
          currentTime += d
          segNumber += 1
        }
      }
    } else {
      if (fixedDuration <= 0 || rep.durationSeconds <= 0) {
        throw new DownloadUnsupportedError('unsupported', 'DASH SegmentTemplate is missing duration.')
      }
      const durSec = fixedDuration / timescale
      const count = Math.ceil(rep.durationSeconds / durSec)
      if (!Number.isFinite(count) || count <= 0 || count > MAX_DASH_SEGMENTS) {
        throw new DownloadUnsupportedError(
          'unsupported',
          `DASH manifest exceeds segment limit (${MAX_DASH_SEGMENTS}).`
        )
      }
      const start = Number.isFinite(startNumber) ? startNumber : 1
      for (let i = 0; i < count; i += 1) {
        const segNumber = start + i
        const rawUrl = expandDashTemplateString(mediaTpl, {
          id: rep.id,
          bandwidth: rep.bandwidth,
          number: segNumber,
          time: i * fixedDuration
        })
        const segUrl = resolveHttpUrl(rawUrl, rep.baseUrl)
        const remaining = rep.durationSeconds - i * durSec
        const segDur = Math.max(0.001, Math.min(durSec, remaining))
        segments.push({
          url: segUrl.href,
          duration: segDur,
          sendHeaders: hasHeaders && isSameSiteUrl(segUrl, referenceUrl)
        })
        totalDuration += segDur
      }
    }

    if (segments.length === 0) {
      throw new DownloadUnsupportedError('unsupported', 'DASH SegmentTemplate produced no segments.')
    }
    return { initSegment, segments, totalDuration }
  }

  // SegmentList
  const listEl = rep.listEl ?? rep.parentListEl
  if (!listEl) {
    throw new DownloadUnsupportedError('unsupported', 'DASH representation is missing SegmentList.')
  }
  const timescale = Number(listEl.getAttribute('timescale') ?? rep.parentListEl?.getAttribute('timescale') ?? 1) || 1
  const rawDuration = Number(listEl.getAttribute('duration') ?? rep.parentListEl?.getAttribute('duration') ?? 0)
  const defaultSegDur = rawDuration > 0 ? rawDuration / timescale : 4

  const timelineEl = firstChild(listEl, 'SegmentTimeline') ?? (rep.parentListEl ? firstChild(rep.parentListEl, 'SegmentTimeline') : undefined)
  const timelineDurations: number[] = []
  if (timelineEl) {
    for (const sEl of directChildren(timelineEl, 'S')) {
      const d = Number(sEl.getAttribute('d') ?? 0)
      if (!Number.isFinite(d) || d <= 0) continue
      const r = Math.max(0, Number(sEl.getAttribute('r') ?? 0) || 0)
      const count = r + 1
      if (timelineDurations.length + count > MAX_DASH_SEGMENTS) {
        throw new DownloadUnsupportedError(
          'unsupported',
          `DASH manifest exceeds segment limit (${MAX_DASH_SEGMENTS}).`
        )
      }
      for (let k = 0; k < count; k += 1) timelineDurations.push(d / timescale)
    }
  }

  const initEl = firstChild(listEl, 'Initialization')
  let initSegment: SegmentDownloadItem | undefined
  if (initEl) {
    const src = initEl.getAttribute('sourceURL')
    const initUrl = src ? resolveHttpUrl(src, rep.baseUrl) : resolveHttpUrl(rep.baseUrl, rep.baseUrl)
    const range = parseByteRangeAttr(initEl.getAttribute('range'))
    initSegment = {
      url: initUrl.href,
      rangeStart: range?.start,
      rangeLength: range?.length,
      duration: 0,
      sendHeaders: hasHeaders && isSameSiteUrl(initUrl, referenceUrl)
    }
  }

  const segments: SegmentDownloadItem[] = []
  let totalDuration = 0
  const segElements = directChildren(listEl, 'SegmentURL')
  if (segElements.length > MAX_DASH_SEGMENTS) {
    throw new DownloadUnsupportedError(
      'unsupported',
      `DASH manifest exceeds segment limit (${MAX_DASH_SEGMENTS}).`
    )
  }
  for (let i = 0; i < segElements.length; i += 1) {
    const segEl = segElements[i]!
    const media = segEl.getAttribute('media')
    const segUrl = media ? resolveHttpUrl(media, rep.baseUrl) : resolveHttpUrl(rep.baseUrl, rep.baseUrl)
    const range = parseByteRangeAttr(segEl.getAttribute('mediaRange'))
    const segDur = timelineDurations[i] ?? defaultSegDur
    segments.push({
      url: segUrl.href,
      rangeStart: range?.start,
      rangeLength: range?.length,
      duration: segDur,
      sendHeaders: hasHeaders && isSameSiteUrl(segUrl, referenceUrl)
    })
    totalDuration += segDur
  }

  if (segments.length === 0) {
    throw new DownloadUnsupportedError('unsupported', 'DASH SegmentList contains no segments.')
  }
  return { initSegment, segments, totalDuration }
}

function escapeXmlAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

function formatIsoDurationSeconds(seconds: number): string {
  const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : 1
  return `PT${safe.toFixed(3).replace(/\.?0+$/, '')}S`
}

function renderLocalDashMpd(
  durationSeconds: number,
  videoRep: DashRepresentationInfo,
  audioRep?: DashRepresentationInfo
): string {
  const durAttr = formatIsoDurationSeconds(durationSeconds)
  const renderRep = (rep: DashRepresentationInfo, assetIndex: number): string => {
    const baseEl = rep.segmentBaseEl ?? rep.parentSegmentBaseEl
    const indexRange = baseEl?.getAttribute('indexRange')
    const initEl = baseEl ? firstChild(baseEl, 'Initialization') : undefined
    const initRange = initEl?.getAttribute('range')
    const encodedType = encodeURIComponent(rep.mimeType)
    const attrs: string[] = [
      `id="${escapeXmlAttr(rep.id)}"`,
      `mimeType="${escapeXmlAttr(rep.mimeType)}"`,
      `bandwidth="${Math.max(1, Math.round(rep.bandwidth || 1_000_000))}"`
    ]
    if (rep.codecs) attrs.push(`codecs="${escapeXmlAttr(rep.codecs)}"`)
    if (rep.width) attrs.push(`width="${rep.width}"`)
    if (rep.height) attrs.push(`height="${rep.height}"`)

    const segBaseXml =
      indexRange || initRange
        ? `<SegmentBase${indexRange ? ` indexRange="${escapeXmlAttr(indexRange)}"` : ''}>${
            initRange ? `<Initialization range="${escapeXmlAttr(initRange)}"/>` : ''
          }</SegmentBase>`
        : ''

    return [
      `    <AdaptationSet contentType="${rep.kind}" mimeType="${escapeXmlAttr(rep.mimeType)}"${
        rep.language ? ` lang="${escapeXmlAttr(rep.language)}"` : ''
      }>`,
      `      <Representation ${attrs.join(' ')}>`,
      `        <BaseURL>${assetIndex}?type=${encodedType}</BaseURL>`,
      segBaseXml ? `        ${segBaseXml}` : '',
      '      </Representation>',
      '    </AdaptationSet>'
    ]
      .filter(Boolean)
      .join('\n')
  }

  const sets = [renderRep(videoRep, 0)]
  if (audioRep) sets.push(renderRep(audioRep, 1))

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="${durAttr}" minBufferTime="PT2S" profiles="urn:mpeg:dash:profile:isoff-on-demand:2011">`,
    `  <Period id="0" duration="${durAttr}">`,
    ...sets,
    '  </Period>',
    '</MPD>',
    ''
  ].join('\n')
}

function deduplicateVideoReps(videoReps: DashRepresentationInfo[]): DashRepresentationInfo[] {
  const byLabel = new Map<string, DashRepresentationInfo>()
  for (const rep of videoReps) {
    const existing = byLabel.get(rep.label)
    if (!existing) {
      byLabel.set(rep.label, rep)
      continue
    }
    // Prefer MP4 over WebM, then higher bandwidth.
    if (rep.isMp4 && !existing.isMp4) {
      byLabel.set(rep.label, rep)
    } else if (rep.isMp4 === existing.isMp4 && rep.bandwidth > existing.bandwidth) {
      byLabel.set(rep.label, rep)
    }
  }
  return [...byLabel.values()].sort(
    (a, b) => qualitySortRank(b.height, b.bandwidth, b.label) - qualitySortRank(a.height, a.bandwidth, a.label)
  )
}

export async function probeDashStream(
  stream: StreamSource,
  fetchManifest: PlaylistFetcher
): Promise<VideoDownloadOption[]> {
  const fetched = await fetchManifest(stream.url, stream.headers)
  const parsed = parseDashManifest(fetched.body, fetched.finalUrl)
  const candidates = deduplicateVideoReps(
    parsed.videoReps.filter((rep) => isDownloadableRepresentation(rep, fetched.finalUrl))
  )
  const paired: Array<{ rep: DashRepresentationInfo; audio?: DashRepresentationInfo }> = []
  for (const rep of candidates) {
    const audio = pickBestAudio(parsed.audioReps, rep, fetched.finalUrl)
    // If the MPD declares separate audio tracks, never silently download a mute video.
    if (parsed.audioReps.length > 0 && !audio) continue
    paired.push({ rep, audio })
  }
  if (paired.length === 0) {
    if (parsed.hasAnyDrm) {
      throw new DownloadUnsupportedError('drm', 'DRM-protected DASH streams cannot be downloaded.')
    }
    throw new DownloadUnsupportedError('unsupported', 'No downloadable video representations found in DASH manifest.')
  }

  return paired.map(({ rep, audio }) => {
    const totalBandwidth = rep.bandwidth + (audio?.bandwidth ?? 0)
    const estimatedBytes =
      totalBandwidth > 0 && parsed.durationSeconds > 0
        ? Math.round((totalBandwidth * parsed.durationSeconds) / 8)
        : undefined
    return {
      id: `dash:${stream.audio ?? ''}:${rep.label}`,
      label: stream.audio ? `${rep.label} (${stream.audio})` : rep.label,
      kind: 'dash',
      quality: rep.label,
      audio: stream.audio,
      estimatedBytes,
      sortRank: qualitySortRank(rep.height, rep.bandwidth, rep.label)
    }
  })
}

export async function buildDashDownloadPlan(
  stream: StreamSource,
  selectedQuality: string,
  fetchManifest: PlaylistFetcher
): Promise<SegmentDownloadPlan> {
  const fetched = await fetchManifest(stream.url, stream.headers)
  const referenceUrl = new URL(stream.url)
  const hasHeaders = !!stream.headers && Object.keys(stream.headers).length > 0
  const parsed = parseDashManifest(fetched.body, fetched.finalUrl)
  const candidates = deduplicateVideoReps(
    parsed.videoReps.filter((rep) => isDownloadableRepresentation(rep, fetched.finalUrl))
  )
  const paired: Array<{ rep: DashRepresentationInfo; audio?: DashRepresentationInfo }> = []
  for (const rep of candidates) {
    const audio = pickBestAudio(parsed.audioReps, rep, fetched.finalUrl)
    if (parsed.audioReps.length > 0 && !audio) continue
    paired.push({ rep, audio })
  }

  if (paired.length === 0) {
    if (parsed.hasAnyDrm) {
      throw new DownloadUnsupportedError('drm', 'DRM-protected DASH streams cannot be downloaded.')
    }
    throw new DownloadUnsupportedError('unsupported', 'No downloadable video representations found in DASH manifest.')
  }

  const chosen =
    paired.find(({ rep }) => rep.label === selectedQuality)
    ?? (selectedQuality === (stream.quality?.trim() || 'DASH') ? paired[0] : undefined)
  if (!chosen) {
    throw new Error(`DASH quality not found: ${selectedQuality}`)
  }
  const { rep: videoRep, audio: audioRep } = chosen

  if (videoRep.mode === 'base') {
    const videoUrl = resolveHttpUrl(videoRep.baseUrl, fetched.finalUrl)
    const tracks: SegmentTrackPlan[] = [
      {
        kind: 'video',
        assetIndex: 0,
        mediaType: videoRep.mimeType,
        segments: [
          {
            url: videoUrl.href,
            duration: parsed.durationSeconds || 1,
            sendHeaders: hasHeaders && isSameSiteUrl(videoUrl, referenceUrl)
          }
        ],
        bandwidth: videoRep.bandwidth || undefined,
        resolution: videoRep.width && videoRep.height ? `${videoRep.width}x${videoRep.height}` : undefined,
        codecs: videoRep.codecs
      }
    ]
    if (audioRep) {
      const audioUrl = resolveHttpUrl(audioRep.baseUrl, fetched.finalUrl)
      tracks.push({
        kind: 'audio',
        assetIndex: 1,
        mediaType: audioRep.mimeType,
        segments: [
          {
            url: audioUrl.href,
            duration: parsed.durationSeconds || 1,
            sendHeaders: hasHeaders && isSameSiteUrl(audioUrl, referenceUrl)
          }
        ],
        language: audioRep.language,
        isDefault: true,
        autoselect: true
      })
    }
    const playlistIndex = tracks.length
    const mpdXml = renderLocalDashMpd(parsed.durationSeconds, videoRep, audioRep)
    const totalBandwidth = videoRep.bandwidth + (audioRep?.bandwidth ?? 0)
    const estimatedBytes =
      totalBandwidth > 0 && parsed.durationSeconds > 0
        ? Math.round((totalBandwidth * parsed.durationSeconds) / 8)
        : undefined
    return {
      localKind: 'dash',
      playlistIndex,
      tracks,
      manifest: { kind: 'dash', playlistIndex, mpdXml },
      estimatedBytes,
      totalSegments: tracks.length
    }
  }

  // SegmentTemplate / SegmentList -> convert to local HLS fMP4/CMAF playlist!
  const videoSegs = buildSegmentedTrack(videoRep, referenceUrl, hasHeaders)
  const combinedCodecs =
    videoRep.codecs && audioRep?.codecs
      ? `${videoRep.codecs},${audioRep.codecs}`
      : (videoRep.codecs ?? audioRep?.codecs)

  const tracks: SegmentTrackPlan[] = [
    {
      kind: 'video',
      assetIndex: 0,
      mediaType: 'video/mp4',
      initSegment: videoSegs.initSegment,
      segments: videoSegs.segments,
      isDefault: true,
      autoselect: true,
      bandwidth: videoRep.bandwidth + (audioRep?.bandwidth ?? 0) || undefined,
      resolution: videoRep.width && videoRep.height ? `${videoRep.width}x${videoRep.height}` : undefined,
      codecs: combinedCodecs
    }
  ]

  if (audioRep) {
    const audioSegs = buildSegmentedTrack(audioRep, referenceUrl, hasHeaders)
    tracks.push({
      kind: 'audio',
      assetIndex: 1,
      mediaType: 'audio/mp4',
      initSegment: audioSegs.initSegment,
      segments: audioSegs.segments,
      name: audioRep.language || 'Audio',
      language: audioRep.language,
      isDefault: true,
      autoselect: true
    })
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
  const duration = parsed.durationSeconds || videoSegs.totalDuration
  const totalBandwidth = videoRep.bandwidth + (audioRep?.bandwidth ?? 0)
  const estimatedBytes =
    totalBandwidth > 0 && duration > 0 ? Math.round((totalBandwidth * duration) / 8) : undefined

  return {
    localKind: 'hls',
    playlistIndex,
    tracks,
    manifest: { kind: 'hls', playlistIndex },
    estimatedBytes,
    totalSegments
  }
}
