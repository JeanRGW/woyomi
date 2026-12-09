import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { LibraryEntry, LibraryStatus, Media, MediaType } from '@woyomi/core'
import type { DownloadRecord } from '../downloads'
import type { AppRuntime } from '../runtime'
import { formatBytes } from '../format'
import { useLocale, useT } from '../i18n'
import { libraryStatusFilterKey, mediaTypeLabelKey } from '../i18n/messages'
import {
  Banner,
  Btn,
  Chip,
  EmptyState,
  MediaCard,
  MediaGrid,
  MediaGridSkeleton,
  Page,
  PageHeader,
  SelectInput,
  TextInput
} from '../components'
import { Icon } from '../icons'
import { navigate } from '../App'

const STATUSES: LibraryStatus[] = ['reading', 'plan', 'completed', 'dropped', 'paused']
const STATUS_SORT_ORDER: Record<LibraryStatus, number> = {
  reading: 0,
  plan: 1,
  paused: 2,
  completed: 3,
  dropped: 4
}
type SortOption = 'updated' | 'title' | 'status'
type LibraryFilter = LibraryStatus | 'all' | 'downloaded'

interface DownloadedMediaSummary {
  media: Media
  count: number
  totalBytes: number
  latestAt: number
}

interface DisplayItem {
  media: Media
  status?: LibraryStatus
  updatedAt: number
  downloaded?: DownloadedMediaSummary
}

export function LibraryView({
  runtime,
  initialFilter
}: {
  runtime: AppRuntime
  initialFilter?: 'downloaded'
}) {
  const t = useT()
  const locale = useLocale()
  const [entries, setEntries] = useState<LibraryEntry[]>([])
  const [downloads, setDownloads] = useState<DownloadRecord[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [filter, setFilter] = useState<LibraryFilter>(initialFilter ?? 'all')
  const [typeFilter, setTypeFilter] = useState<MediaType | 'all'>('all')
  const [searchQuery, setSearchQuery] = useState('')
  const [sortBy, setSortBy] = useState<SortOption>('updated')
  const seqRef = useRef(0)

  useEffect(() => {
    setFilter(initialFilter === 'downloaded' ? 'downloaded' : 'all')
  }, [initialFilter])

  const refresh = useCallback(async () => {
    const seq = ++seqRef.current
    setError('')
    try {
      const [list, dlList] = await Promise.all([
        runtime.store.list(),
        runtime.downloads ? runtime.downloads.list().catch(() => []) : Promise.resolve([])
      ])
      if (seqRef.current === seq) {
        setEntries(list)
        setDownloads(dlList)
      }
    } catch (e) {
      if (seqRef.current === seq) setError(e instanceof Error ? e.message : String(e))
    } finally {
      if (seqRef.current === seq) setLoading(false)
    }
  }, [runtime])

  useEffect(() => {
    let cancelled = false
    void refresh()
    const unsubscribe = runtime.downloads?.subscribe(() => {
      void runtime.downloads
        ?.list()
        .then((list) => {
          if (!cancelled) setDownloads(list)
        })
        .catch(() => undefined)
    })
    return () => {
      cancelled = true
      seqRef.current += 1
      unsubscribe?.()
    }
  }, [refresh, runtime.downloads])

  const activeQueueCount = useMemo(
    () => downloads.filter((d) => d.state === 'downloading' || d.state === 'queued').length,
    [downloads]
  )

  const downloadedByMedia = useMemo(() => {
    const map = new Map<string, DownloadedMediaSummary>()
    for (const record of downloads) {
      if (record.state !== 'complete') continue
      const existing = map.get(record.media.id)
      const size = record.totalBytes ?? record.downloadedBytes
      if (existing) {
        existing.count += 1
        existing.totalBytes += size
        if (record.updatedAt > existing.latestAt) existing.latestAt = record.updatedAt
      } else {
        map.set(record.media.id, {
          media: record.media,
          count: 1,
          totalBytes: size,
          latestAt: record.updatedAt
        })
      }
    }
    return map
  }, [downloads])

  const counts = useMemo(
    () =>
      entries.reduce<Record<string, number>>((acc, e) => {
        acc[e.status] = (acc[e.status] ?? 0) + 1
        return acc
      }, {}),
    [entries]
  )

  const baseItems = useMemo<DisplayItem[]>(() => {
    if (filter === 'downloaded') {
      const entriesById = new Map(entries.map((entry) => [entry.media.id, entry]))
      return [...downloadedByMedia.values()]
        .map((summary) => {
          const entry = entriesById.get(summary.media.id)
          return {
            media: entry?.media ?? summary.media,
            status: entry?.status,
            updatedAt: summary.latestAt,
            downloaded: summary
          }
        })
        .sort((a, b) => b.updatedAt - a.updatedAt)
    }
    return entries.map((entry) => ({
      media: entry.media,
      status: entry.status,
      updatedAt: entry.updatedAt ?? 0,
      downloaded: downloadedByMedia.get(entry.media.id)
    }))
  }, [entries, downloadedByMedia, filter])

  const availableTypes = useMemo(() => Array.from(new Set(baseItems.map((e) => e.media.type))), [baseItems])

  const filtered = useMemo(() => {
    let list = baseItems

    if (filter !== 'all' && filter !== 'downloaded') {
      list = list.filter((e) => e.status === filter)
    }

    if (typeFilter !== 'all') {
      list = list.filter((e) => e.media.type === typeFilter)
    }

    const q = searchQuery.trim().toLowerCase()
    if (q) {
      list = list.filter((e) => {
        const title = e.media.title.toLowerCase()
        const source = e.media.sourceId.toLowerCase()
        const tags = (e.media.tags ?? []).map((tag) => tag.toLowerCase())
        return title.includes(q) || source.includes(q) || tags.some((tag) => tag.includes(q))
      })
    }

    if (sortBy === 'title') {
      list = [...list].sort((a, b) => a.media.title.localeCompare(b.media.title))
    } else if (sortBy === 'status') {
      list = [...list].sort((a, b) => {
        const rankA = a.status ? STATUS_SORT_ORDER[a.status] : 99
        const rankB = b.status ? STATUS_SORT_ORDER[b.status] : 99
        return rankA - rankB || a.media.title.localeCompare(b.media.title)
      })
    }

    return list
  }, [baseItems, filter, typeFilter, searchQuery, sortBy])

  const hasAnyContent = entries.length > 0 || downloadedByMedia.size > 0

  return (
    <Page wide>
      <PageHeader title={t('nav.library')}>
        {runtime.downloads && (
          <Btn
            variant="ghost"
            onClick={() => navigate({ name: 'downloads' })}
            aria-label={t('downloads.title')}
            title={t('downloads.title')}
            className="gap-1.5"
          >
            <Icon name="download" size={16} />
            <span className="hidden sm:inline">{t('downloads.title')}</span>
            {activeQueueCount > 0 && (
              <span className="rounded-full bg-accent px-1.5 py-0.5 text-[10px] font-bold leading-none text-white">
                {activeQueueCount}
              </span>
            )}
          </Btn>
        )}
        <Btn variant="ghost" onClick={refresh} aria-label={t('common.refresh')} title={t('common.refresh')}>
          <Icon name="refresh" size={16} />
          <span className="hidden sm:inline">{t('common.refresh')}</span>
        </Btn>
      </PageHeader>

      <div className="no-scrollbar -mx-4 mb-3 flex gap-2 overflow-x-auto px-4 md:-mx-8 md:px-8">
        <Chip active={filter === 'all'} onClick={() => setFilter('all')}>
          {t('library.all')} · {entries.length}
        </Chip>
        {runtime.downloads && (
          <Chip active={filter === 'downloaded'} onClick={() => setFilter('downloaded')}>
            <span className="inline-flex items-center gap-1.5">
              <Icon name="download" size={13} />
              {t('library.downloaded')} · {downloadedByMedia.size}
            </span>
          </Chip>
        )}
        {STATUSES.map((s) => (
          <Chip key={s} active={filter === s} onClick={() => setFilter(s)}>
            {t(libraryStatusFilterKey(s))} · {counts[s] ?? 0}
          </Chip>
        ))}
      </div>

      {hasAnyContent && (
        <div className="mb-5 flex flex-wrap items-center gap-2 sm:gap-3">
          <div className="relative min-w-44 flex-1 sm:max-w-xs">
            <Icon name="search" size={16} className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-faint" />
            <TextInput
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={t('library.searchPlaceholder')}
              className="min-h-9 w-full pl-9 pr-8 text-base md:text-sm"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                aria-label={t('common.close')}
                className="touch-target absolute right-2 top-1/2 grid size-6 -translate-y-1/2 cursor-pointer place-items-center rounded-full text-muted hover:bg-surface-3 hover:text-fg"
              >
                <Icon name="clear" size={14} />
              </button>
            )}
          </div>

          {availableTypes.length > 1 && (
            <div className="no-scrollbar flex gap-1.5 overflow-x-auto py-1">
              <button
                type="button"
                aria-pressed={typeFilter === 'all'}
                onClick={() => setTypeFilter('all')}
                className={`min-h-8 cursor-pointer rounded-lg px-2.5 text-xs font-semibold transition-colors ${
                  typeFilter === 'all' ? 'bg-surface-3 text-fg' : 'text-muted hover:bg-surface-2 hover:text-fg'
                }`}
              >
                {t('library.allTypes')}
              </button>
              {availableTypes.map((type) => (
                <button
                  key={type}
                  type="button"
                  aria-pressed={typeFilter === type}
                  onClick={() => setTypeFilter(type)}
                  className={`min-h-8 cursor-pointer rounded-lg px-2.5 text-xs font-semibold capitalize transition-colors ${
                    typeFilter === type ? 'bg-surface-3 text-fg' : 'text-muted hover:bg-surface-2 hover:text-fg'
                  }`}
                >
                  {t(mediaTypeLabelKey(type))}
                </button>
              ))}
            </div>
          )}

          <div className="ml-auto flex items-center gap-1.5">
            <span className="hidden text-xs font-medium text-muted sm:inline">{t('library.sort')}:</span>
            <SelectInput
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as SortOption)}
              aria-label={t('library.sort')}
              className="min-h-9 px-2.5 text-base font-semibold md:text-xs"
            >
              <option value="updated">{t('library.sortUpdated')}</option>
              <option value="title">{t('library.sortTitle')}</option>
              <option value="status">{t('library.sortStatus')}</option>
            </SelectInput>
          </div>
        </div>
      )}

      {error && (
        <Banner tone="error">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>{error}</span>
            <Btn variant="ghost" className="min-h-8 px-2.5 text-xs" onClick={() => void refresh()}>
              {t('common.retry')}
            </Btn>
          </div>
        </Banner>
      )}

      {loading && !hasAnyContent ? (
        <MediaGridSkeleton count={12} />
      ) : filter === 'downloaded' && downloadedByMedia.size === 0 ? (
        <EmptyState icon="download" title={t('library.downloadedEmptyTitle')} hint={t('library.downloadedEmptyHint')} />
      ) : !hasAnyContent ? (
        <div className="flex flex-col items-center gap-4 rounded-2xl border border-dashed border-line px-6 py-14 text-center">
          <div className="grid size-12 place-items-center rounded-2xl bg-surface-2 text-muted">
            <Icon name="library" size={22} />
          </div>
          <div className="max-w-sm">
            <p className="font-bold">{t('library.emptyTitle')}</p>
            <p className="mt-1 text-sm text-muted">{t('library.emptyHint')}</p>
          </div>
          <Btn variant="primary" onClick={() => navigate({ name: 'browse' })} className="gap-2">
            <Icon name="browse" size={16} />
            {t('library.browseSources')}
          </Btn>
        </div>
      ) : filtered.length === 0 ? (
        <EmptyState icon="search" title={t('library.noMatchesTitle')} hint={t('library.noMatchesHint')} />
      ) : (
        <MediaGrid>
          {filtered.map((item) => (
            <MediaCard
              key={item.media.id}
              media={item.media}
              badge={item.downloaded ? String(item.downloaded.count) : undefined}
              subtitleExtra={
                filter === 'downloaded' && item.downloaded
                  ? formatBytes(item.downloaded.totalBytes, locale)
                  : undefined
              }
            />
          ))}
        </MediaGrid>
      )}
    </Page>
  )
}
