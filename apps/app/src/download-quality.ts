import type { PreferencesApi } from '@woyomi/core'
import type { VideoDownloadOption } from './downloads'

export type DownloadQualityScope = 'media' | 'source'
export type AudioPreferenceMode = 'any' | 'dub' | 'sub'
export type QualityPromptReason = 'initial' | 'higherAvailable' | 'unavailable' | 'audioUnavailable'

/** Special sentinel token in ordered quality preferences meaning "always pick the highest available". */
export const HIGHEST_QUALITY_TOKEN = '__highest__'

export interface DownloadQualityPref {
  /** Ordered preferred qualities, highest priority first (may include `HIGHEST_QUALITY_TOKEN`). */
  order: string[]
  /** Preferred dub/sub audio mode (works across both `stream.audio` and quality-embedded labels). */
  audioMode?: AudioPreferenceMode
  /** Exact preferred audio label when a source provides custom audio tracks (e.g. 'Japanese'). */
  audio?: string
  /** Highest sortRank already seen when saving this preference. */
  knownMaxRank: number
}

export interface EffectiveQualityPref {
  scope: DownloadQualityScope
  pref: DownloadQualityPref
}

export type QualityResolution =
  | {
      action: 'auto'
      option: VideoDownloadOption
      source: DownloadQualityScope | 'default'
    }
  | {
      action: 'prompt'
      reason: QualityPromptReason
      options: VideoDownloadOption[]
      highlightedQuality?: string
      missingQuality?: string
      missingAudioMode?: Exclude<AudioPreferenceMode, 'any'>
    }

export const QUALITY_PRESETS = [
  HIGHEST_QUALITY_TOKEN,
  '2160p',
  '1440p',
  '1080p',
  '720p',
  '480p',
  '360p'
] as const

const APP_PREFS_NS = '__app'
const DEFAULT_ORDER_KEY = 'downloads.defaultQualityOrder'
const DEFAULT_AUDIO_MODE_KEY = 'downloads.defaultAudioMode'

const DUB_PATTERN =
  /(?:^|[\s([\-_/,·])(?:dub|dublado|dublada|dublados|dubladas|dubbed|dubbing|pt-?br\s*dub|eng\s*dub)(?:$|[\s)\]\-_/,·])/i
const SUB_PATTERN =
  /(?:^|[\s([\-_/,·])(?:sub|subbed|subtitled|legendado|legendada|legendados|legendadas|leg)(?:$|[\s)\]\-_/,·])/i

const RESOLUTION_RANK_UNIT = 1_000_000_000

/** Quantize resolution-based ranks to their resolution tier so VBR bitrate
 *  fluctuations within the same resolution (e.g. 1080p 2.4 Mbps vs 2.6 Mbps)
 *  do not falsely trigger "Higher quality available" prompts. */
function qualityTierRank(sortRank: number): number {
  if (sortRank >= RESOLUTION_RANK_UNIT) {
    return Math.floor(sortRank / RESOLUTION_RANK_UNIT) * RESOLUTION_RANK_UNIT
  }
  return sortRank
}

function scopePrefKey(scope: DownloadQualityScope, id: string): string {
  return `downloads.qualityPref.${scope}:${id}`
}

function normalizeQuality(value: string): string {
  return value.trim().toLowerCase()
}

export function isHighestQualityToken(value: string): boolean {
  return value.trim() === HIGHEST_QUALITY_TOKEN
}

/** Detect whether an option represents Dub, Sub, or unspecified audio (checking both `audio` and `quality`/`label`). */
export function classifyOptionAudio(option: Pick<VideoDownloadOption, 'audio' | 'quality' | 'label'>): AudioPreferenceMode {
  const haystack = [option.audio, option.quality, option.label].filter(Boolean).join(' ')
  const hasDub = DUB_PATTERN.test(haystack)
  const hasSub = SUB_PATTERN.test(haystack)
  if (hasDub && !hasSub) return 'dub'
  if (hasSub && !hasDub) return 'sub'
  return 'any'
}

export function detectAvailableAudioModes(options: VideoDownloadOption[]): { hasDub: boolean; hasSub: boolean } {
  let hasDub = false
  let hasSub = false
  for (const option of options) {
    const mode = classifyOptionAudio(option)
    if (mode === 'dub') hasDub = true
    if (mode === 'sub') hasSub = true
  }
  return { hasDub, hasSub }
}

export function filterOptionsByAudio(
  options: VideoDownloadOption[],
  audioMode?: AudioPreferenceMode,
  exactAudio?: string
): VideoDownloadOption[] {
  let pool = options
  if (audioMode && audioMode !== 'any') {
    pool = pool.filter((option) => classifyOptionAudio(option) === audioMode)
  } else if (exactAudio) {
    const target = exactAudio.trim().toLowerCase()
    const exact = pool.filter((option) => option.audio?.trim().toLowerCase() === target)
    if (exact.length > 0) pool = exact
  }
  return pool
}

export function pickHighestOption(options: VideoDownloadOption[]): VideoDownloadOption | undefined {
  let best = options[0]
  for (const option of options) {
    if (best && option.sortRank > best.sortRank) best = option
  }
  return best
}

function findMatchingOption(options: VideoDownloadOption[], quality: string): VideoDownloadOption | undefined {
  if (isHighestQualityToken(quality)) {
    return pickHighestOption(options)
  }
  const target = normalizeQuality(quality)
  return (
    options.find((option) => normalizeQuality(option.quality) === target)
    ?? options.find((option) => {
      // Match resolution token inside quality strings that also carry dub/sub (e.g. "1080p" matches "1080p Dublado")
      const resMatch = target.match(/^(\d{3,4}p|4k|uhd|fhd|hd|sd)$/i)
      if (!resMatch) return false
      const token = resMatch[1]!.toLowerCase()
      return new RegExp(`(?:^|[\\s([\\-_/·])${token}(?:$|[\\s)\\]\\-_/·])`, 'i').test(option.quality)
    })
  )
}

export async function loadDefaultQualityOrder(prefs: PreferencesApi): Promise<string[]> {
  try {
    const raw = await prefs.get<string[]>(APP_PREFS_NS, DEFAULT_ORDER_KEY)
    if (!Array.isArray(raw)) return []
    const seen = new Set<string>()
    const cleaned: string[] = []
    for (const item of raw) {
      if (typeof item !== 'string') continue
      const trimmed = item.trim()
      const key = trimmed.toLowerCase()
      if (!trimmed || seen.has(key)) continue
      seen.add(key)
      cleaned.push(trimmed)
    }
    return cleaned
  } catch {
    return []
  }
}

export async function saveDefaultQualityOrder(prefs: PreferencesApi, order: string[]): Promise<void> {
  const seen = new Set<string>()
  const cleaned: string[] = []
  for (const item of order) {
    const trimmed = item.trim()
    const key = trimmed.toLowerCase()
    if (!trimmed || seen.has(key)) continue
    seen.add(key)
    cleaned.push(trimmed)
  }
  await prefs.set(APP_PREFS_NS, DEFAULT_ORDER_KEY, cleaned)
}

export async function loadDefaultAudioMode(prefs: PreferencesApi): Promise<AudioPreferenceMode> {
  try {
    const raw = await prefs.get<string>(APP_PREFS_NS, DEFAULT_AUDIO_MODE_KEY)
    return raw === 'dub' || raw === 'sub' ? raw : 'any'
  } catch {
    return 'any'
  }
}

export async function saveDefaultAudioMode(prefs: PreferencesApi, mode: AudioPreferenceMode): Promise<void> {
  await prefs.set(APP_PREFS_NS, DEFAULT_AUDIO_MODE_KEY, mode)
}

export async function loadScopedQualityPref(
  prefs: PreferencesApi,
  scope: DownloadQualityScope,
  id: string
): Promise<DownloadQualityPref | undefined> {
  try {
    const raw = await prefs.get<string>(APP_PREFS_NS, scopePrefKey(scope, id))
    if (typeof raw !== 'string' || !raw.trim()) return undefined
    const parsed = JSON.parse(raw) as Partial<DownloadQualityPref>
    if (!Array.isArray(parsed.order)) return undefined
    const order = parsed.order
      .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      .map((item) => item.trim())
    const audioMode =
      parsed.audioMode === 'dub' || parsed.audioMode === 'sub' || parsed.audioMode === 'any'
        ? parsed.audioMode
        : undefined
    if (order.length === 0 && (!audioMode || audioMode === 'any')) return undefined
    const knownMaxRank =
      typeof parsed.knownMaxRank === 'number' && Number.isFinite(parsed.knownMaxRank) ? parsed.knownMaxRank : 0
    const audio = typeof parsed.audio === 'string' && parsed.audio.trim() ? parsed.audio.trim() : undefined
    return { order, audioMode, audio, knownMaxRank }
  } catch {
    return undefined
  }
}

export async function saveScopedQualityPref(
  prefs: PreferencesApi,
  scope: DownloadQualityScope,
  id: string,
  pref: DownloadQualityPref
): Promise<void> {
  await prefs.set(APP_PREFS_NS, scopePrefKey(scope, id), JSON.stringify(pref))
}

export async function clearScopedQualityPref(
  prefs: PreferencesApi,
  scope: DownloadQualityScope,
  id: string
): Promise<void> {
  await prefs.set(APP_PREFS_NS, scopePrefKey(scope, id), '')
}

export async function loadEffectiveQualityPref(
  prefs: PreferencesApi,
  mediaId: string,
  sourceId: string
): Promise<EffectiveQualityPref | undefined> {
  const mediaPref = await loadScopedQualityPref(prefs, 'media', mediaId)
  if (mediaPref) return { scope: 'media', pref: mediaPref }
  const sourcePref = await loadScopedQualityPref(prefs, 'source', sourceId)
  if (sourcePref) return { scope: 'source', pref: sourcePref }
  return undefined
}

export function resolveAutoDownloadQuality(
  options: VideoDownloadOption[],
  effectivePref: EffectiveQualityPref | undefined,
  defaultOrder: string[],
  defaultAudioMode: AudioPreferenceMode = 'any'
): QualityResolution {
  if (options.length === 0) {
    return { action: 'prompt', reason: 'initial', options: [] }
  }

  const { hasDub, hasSub } = detectAvailableAudioModes(options)
  const hasTaggedAudio = hasDub || hasSub

  if (effectivePref) {
    const { pref, scope } = effectivePref
    const rawAudioMode = pref.audioMode ?? defaultAudioMode
    const effectiveAudioMode = hasTaggedAudio ? rawAudioMode : 'any'
    const pool = filterOptionsByAudio(options, effectiveAudioMode, pref.audio)

    if (pool.length === 0 && effectiveAudioMode !== 'any') {
      return {
        action: 'prompt',
        reason: 'audioUnavailable',
        options,
        missingAudioMode: effectiveAudioMode
      }
    }

    const effectivePool = pool.length > 0 ? pool : options
    let matched: VideoDownloadOption | undefined
    let matchedViaHighest = false
    for (const quality of pref.order) {
      matched = findMatchingOption(effectivePool, quality)
      if (matched) {
        matchedViaHighest = isHighestQualityToken(quality)
        break
      }
    }

    const highestOption = pickHighestOption(effectivePool)!
    const higherQualityAppeared =
      !matchedViaHighest
      && qualityTierRank(highestOption.sortRank) > qualityTierRank(pref.knownMaxRank)
      && (!matched || normalizeQuality(highestOption.quality) !== normalizeQuality(matched.quality))

    if (higherQualityAppeared) {
      const ordered = [
        highestOption,
        ...(matched && matched.id !== highestOption.id ? [matched] : []),
        ...options.filter((o) => o.id !== highestOption.id && o.id !== matched?.id)
      ]
      return {
        action: 'prompt',
        reason: 'higherAvailable',
        options: ordered,
        highlightedQuality: highestOption.quality
      }
    }

    if (matched) {
      return { action: 'auto', option: matched, source: scope }
    }

    return {
      action: 'prompt',
      reason: 'unavailable',
      options,
      missingQuality: pref.order[0]
    }
  }

  if (defaultOrder.length > 0) {
    const effectiveAudioMode = hasTaggedAudio ? defaultAudioMode : 'any'
    const pool = filterOptionsByAudio(options, effectiveAudioMode)
    if (pool.length === 0 && effectiveAudioMode !== 'any') {
      return {
        action: 'prompt',
        reason: 'audioUnavailable',
        options,
        missingAudioMode: effectiveAudioMode
      }
    }
    const effectivePool = pool.length > 0 ? pool : options
    for (const quality of defaultOrder) {
      const matched = findMatchingOption(effectivePool, quality)
      if (matched) {
        return { action: 'auto', option: matched, source: 'default' }
      }
    }
    return {
      action: 'prompt',
      reason: 'unavailable',
      options,
      missingQuality: defaultOrder[0]
    }
  }

  return { action: 'prompt', reason: 'initial', options }
}

export function mergeQualityPreference(
  previous: DownloadQualityPref | undefined,
  chosen: VideoDownloadOption,
  availableOptions: VideoDownloadOption[],
  reason: QualityPromptReason,
  opts?: { asHighest?: boolean; audioMode?: AudioPreferenceMode }
): DownloadQualityPref {
  const isOneTimeAudioFallback =
    reason === 'audioUnavailable' && (!opts?.audioMode || opts.audioMode === 'any')
  const audioMode = isOneTimeAudioFallback
    ? previous?.audioMode
    : (opts?.audioMode ?? previous?.audioMode)
  const rankPool = filterOptionsByAudio(availableOptions, audioMode, chosen.audio)
  const effectiveRankPool = rankPool.length > 0 ? rankPool : availableOptions
  const seenMaxRank = effectiveRankPool.reduce(
    (max, option) => Math.max(max, qualityTierRank(option.sortRank)),
    0
  )
  const knownMaxRank = Math.max(qualityTierRank(previous?.knownMaxRank ?? 0), seenMaxRank)

  const prevOrder = previous?.order ?? []
  const token = opts?.asHighest ? HIGHEST_QUALITY_TOKEN : chosen.quality
  const tokenNorm = normalizeQuality(token)
  const withoutToken = prevOrder.filter((q) => normalizeQuality(q) !== tokenNorm)

  // Preserve saved quality priority on one-time audioUnavailable fallbacks so a
  // single missing-dub episode doesn't downgrade future episodes or replace __highest__.
  const order =
    isOneTimeAudioFallback && prevOrder.length > 0
      ? prevOrder
      : !opts?.asHighest && reason === 'unavailable' && prevOrder.length > 0
        ? [...withoutToken, token]
        : [token, ...withoutToken]

  return {
    order,
    audioMode: audioMode && audioMode !== 'any' ? audioMode : undefined,
    audio: audioMode && audioMode !== 'any' ? undefined : (chosen.audio ?? previous?.audio),
    knownMaxRank
  }
}
