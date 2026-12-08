import type { PreferencesApi, PreferenceValue } from '@woyomi/core'
import { describe, expect, it } from 'vitest'
import {
  classifyOptionAudio,
  clearScopedQualityPref,
  HIGHEST_QUALITY_TOKEN,
  loadDefaultAudioMode,
  loadDefaultQualityOrder,
  loadEffectiveQualityPref,
  mergeQualityPreference,
  resolveAutoDownloadQuality,
  saveDefaultAudioMode,
  saveDefaultQualityOrder,
  saveScopedQualityPref
} from './download-quality'
import type { VideoDownloadOption } from './downloads'
import { qualitySortRank } from './segment-plan'

function memoryPrefs(): PreferencesApi {
  const data = new Map<string, PreferenceValue>()
  return {
    async get<T extends PreferenceValue>(ns: string, key: string) {
      return data.get(`${ns}:${key}`) as T | undefined
    },
    async getWithDefault<T extends PreferenceValue>(ns: string, key: string, fallback: T) {
      return (data.get(`${ns}:${key}`) as T | undefined) ?? fallback
    },
    async set(ns: string, key: string, value: PreferenceValue) {
      data.set(`${ns}:${key}`, value)
    }
  }
}

function opt(quality: string, height: number, audio?: string): VideoDownloadOption {
  return {
    id: `hls:${audio ?? ''}:${quality}`,
    label: audio ? `${quality} (${audio})` : quality,
    kind: 'hls',
    quality,
    audio,
    sortRank: height * 1_000_000_000
  }
}

describe('download-quality preferences', () => {
  it('prompts on first download, auto-picks once remembered, and prompts again if a higher quality appears', () => {
    const ep1Options = [opt('720p', 720), opt('480p', 480)]
    expect(resolveAutoDownloadQuality(ep1Options, undefined, [])).toMatchObject({
      action: 'prompt',
      reason: 'initial'
    })

    // User picks 720p with Remember enabled
    const pref1 = mergeQualityPreference(undefined, ep1Options[0]!, ep1Options, 'initial')
    expect(pref1).toEqual({ order: ['720p'], audio: undefined, knownMaxRank: 720_000_000_000 })

    // Ep 2 has same qualities -> auto-selects 720p without prompting
    expect(resolveAutoDownloadQuality(ep1Options, { scope: 'media', pref: pref1 }, [])).toMatchObject({
      action: 'auto',
      option: { quality: '720p' },
      source: 'media'
    })

    // Ep 3 introduces 1080p (strictly higher than knownMaxRank) -> prompts highlighting 1080p
    const ep3Options = [opt('1080p', 1080), opt('720p', 720), opt('480p', 480)]
    const res3 = resolveAutoDownloadQuality(ep3Options, { scope: 'media', pref: pref1 }, [])
    expect(res3).toMatchObject({
      action: 'prompt',
      reason: 'higherAvailable',
      highlightedQuality: '1080p'
    })

    // If user upgrades to 1080p -> prepends 1080p ahead of 720p and updates knownMaxRank
    const prefUpgraded = mergeQualityPreference(pref1, ep3Options[0]!, ep3Options, 'higherAvailable')
    expect(prefUpgraded).toEqual({
      order: ['1080p', '720p'],
      audio: undefined,
      knownMaxRank: 1_080_000_000_000
    })

    // If user instead sticks with 720p -> knownMaxRank updates to 1080p so Ep 4 does not re-prompt
    const prefKept720 = mergeQualityPreference(pref1, ep3Options[1]!, ep3Options, 'higherAvailable')
    expect(prefKept720.order[0]).toBe('720p')
    expect(prefKept720.knownMaxRank).toBe(1_080_000_000_000)
    expect(resolveAutoDownloadQuality(ep3Options, { scope: 'media', pref: prefKept720 }, [])).toMatchObject({
      action: 'auto',
      option: { quality: '720p' }
    })
  })

  it('prompts when preferred quality is unavailable and appends fallback into ordered preferences', () => {
    const pref = { order: ['1080p'], knownMaxRank: 1_080_000_000_000 }
    const epOptions = [opt('720p', 720), opt('480p', 480)]

    const res = resolveAutoDownloadQuality(epOptions, { scope: 'media', pref }, [])
    expect(res).toMatchObject({ action: 'prompt', reason: 'unavailable', missingQuality: '1080p' })

    const updated = mergeQualityPreference(pref, epOptions[0]!, epOptions, 'unavailable')
    expect(updated.order).toEqual(['1080p', '720p'])

    // Future episode without 1080p now auto-picks 720p; episode with 1080p still auto-picks 1080p
    expect(resolveAutoDownloadQuality(epOptions, { scope: 'media', pref: updated }, [])).toMatchObject({
      action: 'auto',
      option: { quality: '720p' }
    })
    expect(
      resolveAutoDownloadQuality([opt('1080p', 1080), ...epOptions], { scope: 'media', pref: updated }, [])
    ).toMatchObject({
      action: 'auto',
      option: { quality: '1080p' }
    })
  })

  it('persists media-scoped over source-scoped preferences and respects global default order', async () => {
    const prefs = memoryPrefs()
    await saveDefaultQualityOrder(prefs, ['1080p', '720p', '1080p'])
    expect(await loadDefaultQualityOrder(prefs)).toEqual(['1080p', '720p'])

    // Global default order auto-selects when no series/source preference exists
    expect(
      resolveAutoDownloadQuality([opt('720p', 720), opt('480p', 480)], undefined, ['1080p', '720p'])
    ).toMatchObject({
      action: 'auto',
      option: { quality: '720p' },
      source: 'default'
    })

    await saveScopedQualityPref(prefs, 'source', 'src1', { order: ['720p'], knownMaxRank: 720_000_000_000 })
    expect(await loadEffectiveQualityPref(prefs, 'src1/m1', 'src1')).toMatchObject({
      scope: 'source',
      pref: { order: ['720p'] }
    })

    await saveScopedQualityPref(prefs, 'media', 'src1/m1', { order: ['1080p'], knownMaxRank: 1_080_000_000_000 })
    expect(await loadEffectiveQualityPref(prefs, 'src1/m1', 'src1')).toMatchObject({
      scope: 'media',
      pref: { order: ['1080p'] }
    })

    await clearScopedQualityPref(prefs, 'media', 'src1/m1')
    expect(await loadEffectiveQualityPref(prefs, 'src1/m1', 'src1')).toMatchObject({
      scope: 'source',
      pref: { order: ['720p'] }
    })
  })

  it('supports always-highest-available without re-prompting on higher resolutions', () => {
    const ep1 = [opt('720p', 720), opt('480p', 480)]
    const pref = mergeQualityPreference(undefined, ep1[0]!, ep1, 'initial', { asHighest: true })
    expect(pref.order).toEqual([HIGHEST_QUALITY_TOKEN])

    const ep2 = [opt('1080p', 1080), opt('720p', 720)]
    expect(resolveAutoDownloadQuality(ep2, { scope: 'media', pref }, [])).toMatchObject({
      action: 'auto',
      option: { quality: '1080p' },
      source: 'media'
    })
  })

  it('classifies and enforces always-dub / always-sub across both audio fields and quality strings', async () => {
    const splitQualityOptions: VideoDownloadOption[] = [
      { id: '1', label: 'FHD Legendado', kind: 'mp4', quality: 'FHD Legendado', sortRank: qualitySortRank(undefined, undefined, 'FHD Legendado') },
      { id: '2', label: 'HD Dublado', kind: 'mp4', quality: 'HD Dublado', sortRank: qualitySortRank(undefined, undefined, 'HD Dublado') },
      { id: '3', label: 'FHD Dublado', kind: 'mp4', quality: 'FHD Dublado', sortRank: qualitySortRank(undefined, undefined, 'FHD Dublado') },
      { id: '4', label: 'SD Legendado', kind: 'mp4', quality: 'SD Legendado', sortRank: qualitySortRank(undefined, undefined, 'SD Legendado') }
    ]

    expect(classifyOptionAudio(splitQualityOptions[0]!)).toBe('sub')
    expect(classifyOptionAudio(splitQualityOptions[1]!)).toBe('dub')

    // Always highest + Always Dub selects FHD Dublado even when FHD Legendado is listed first
    const prefs = memoryPrefs()
    await saveDefaultAudioMode(prefs, 'dub')
    expect(await loadDefaultAudioMode(prefs)).toBe('dub')

    expect(
      resolveAutoDownloadQuality(splitQualityOptions, undefined, [HIGHEST_QUALITY_TOKEN], 'dub')
    ).toMatchObject({
      action: 'auto',
      option: { quality: 'FHD Dublado' },
      source: 'default'
    })

    // Resolution token '720p' or 'HD' matches inside 'HD Dublado' when audioMode is 'dub'
    expect(resolveAutoDownloadQuality(splitQualityOptions, undefined, ['HD'], 'dub')).toMatchObject({
      action: 'auto',
      option: { quality: 'HD Dublado' }
    })

    // When only Sub is available on a new episode and user saved Always Dub -> prompts with audioUnavailable
    const subOnly = [splitQualityOptions[0]!, splitQualityOptions[3]!]
    expect(resolveAutoDownloadQuality(subOnly, undefined, [HIGHEST_QUALITY_TOKEN], 'dub')).toMatchObject({
      action: 'prompt',
      reason: 'audioUnavailable',
      missingAudioMode: 'dub'
    })

    // Untagged sources (no dub/sub markers) do not trip audioUnavailable when Always Dub is configured
    const untagged = [opt('1080p', 1080), opt('720p', 720)]
    expect(resolveAutoDownloadQuality(untagged, undefined, [HIGHEST_QUALITY_TOKEN], 'dub')).toMatchObject({
      action: 'auto',
      option: { quality: '1080p' }
    })

    // Comma delimiter & feminine Portuguese forms (dublada / legendada) are classified accurately
    expect(classifyOptionAudio({ quality: 'Dub, 1080p', label: 'Dub, 1080p' })).toBe('dub')
    expect(classifyOptionAudio({ quality: '1080p Dublada', label: '1080p Dublada' })).toBe('dub')
    expect(classifyOptionAudio({ quality: '720p Legendada', label: '720p Legendada' })).toBe('sub')

    // One-time audioUnavailable fallback with audioMode='any' preserves both audioMode AND saved order (__highest__)
    const savedDubPref = { order: [HIGHEST_QUALITY_TOKEN], audioMode: 'dub' as const, knownMaxRank: 1_080_000_000_000 }
    const mergedFallback = mergeQualityPreference(savedDubPref, subOnly[0]!, subOnly, 'audioUnavailable', {
      audioMode: 'any'
    })
    expect(mergedFallback.audioMode).toBe('dub')
    expect(mergedFallback.order).toEqual([HIGHEST_QUALITY_TOKEN])

    // VBR bitrate fluctuations within the same resolution (1080p 2.4 Mbps -> 3.0 Mbps)
    // must NOT re-prompt "Higher quality available" when the user remembered 720p.
    const vbrEp1: VideoDownloadOption[] = [
      { id: '1', label: '1080p', kind: 'hls', quality: '1080p', sortRank: qualitySortRank(1080, 2_400_000, '1080p') },
      { id: '2', label: '720p', kind: 'hls', quality: '720p', sortRank: qualitySortRank(720, 1_200_000, '720p') }
    ]
    const vbrEp2: VideoDownloadOption[] = [
      { id: '1', label: '1080p', kind: 'hls', quality: '1080p', sortRank: qualitySortRank(1080, 3_200_000, '1080p') },
      { id: '2', label: '720p', kind: 'hls', quality: '720p', sortRank: qualitySortRank(720, 1_300_000, '720p') }
    ]
    const vbrPref = mergeQualityPreference(undefined, vbrEp1[1]!, vbrEp1, 'initial')
    expect(resolveAutoDownloadQuality(vbrEp2, { scope: 'media', pref: vbrPref }, [])).toMatchObject({
      action: 'auto',
      option: { quality: '720p' }
    })
  })
})
