import type { Episode } from '@woyomi/core'
import type { T } from './i18n'

const byteUnits = ['byte', 'kilobyte', 'megabyte', 'gigabyte', 'terabyte'] as const
const byteShortFallback = ['B', 'KB', 'MB', 'GB', 'TB'] as const
const byteFormatters = new Map<string, Intl.NumberFormat>()

/** Canonical episode/chapter label: "Chapter 3 · S1 — Title". */
export function formatEpisodeLabel(t: T, episode: Episode, kind: 'episode' | 'chapter'): string {
  return `${t(kind === 'episode' ? 'common.episode' : 'common.chapter', { number: episode.number })}${
    episode.season != null ? t('common.season', { season: episode.season }) : ''
  }${episode.title ? t('common.title', { title: episode.title }) : ''}`
}

/** Human-readable localized byte size (SI units, e.g. "142.5 MB"). */
export function formatBytes(value: number, locale: string): string {
  const bytes = Number.isFinite(value) && value > 0 ? value : 0
  const unitIndex = bytes === 0 ? 0 : Math.min(Math.floor(Math.log10(bytes) / 3), byteUnits.length - 1)
  const scaled = bytes / 1000 ** unitIndex
  const cacheKey = `${locale}:${unitIndex}`
  try {
    let formatter = byteFormatters.get(cacheKey)
    if (!formatter) {
      formatter = new Intl.NumberFormat(locale, {
        maximumFractionDigits: unitIndex === 0 ? 0 : 1,
        style: 'unit',
        unit: byteUnits[unitIndex],
        unitDisplay: 'short'
      })
      byteFormatters.set(cacheKey, formatter)
    }
    return formatter.format(scaled)
  } catch {
    return `${unitIndex === 0 ? Math.round(scaled) : scaled.toFixed(1)} ${byteShortFallback[unitIndex]}`
  }
}
