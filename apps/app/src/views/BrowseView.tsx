import { useEffect, useMemo, useRef, useState } from 'react'
import type { HomeSection, SearchResults, Source } from '@woyomi/core'
import type { AppRuntime } from '../runtime'
import type { SourceResults } from '@woyomi/core'
import { useT } from '../i18n'
import {
  Banner,
  Btn,
  Chip,
  EmptyState,
  HomeRailSkeleton,
  MediaCard,
  MediaCardSkeleton,
  MediaGrid,
  MediaGridSkeleton,
  Page,
  PageHeader,
  SectionHeading,
  SelectInput,
  TextInput
} from '../components'
import { Icon } from '../icons'

/** Runs tasks one at a time; a rejected task never blocks the next. */
type SectionQueue = <T>(task: () => Promise<T>) => Promise<T>

function createQueue(): SectionQueue {
  let tail: Promise<unknown> = Promise.resolve()
  return (task) => {
    const run = tail.then(task, task)
    tail = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }
}

/** True once the element is near the viewport (fallback: always true). */
function useNearViewport<T extends HTMLElement>(rootMargin = '800px') {
  const ref = useRef<T | null>(null)
  const [near, setNear] = useState(false)
  useEffect(() => {
    const el = ref.current
    if (!el || typeof IntersectionObserver === 'undefined') {
      setNear(true)
      return
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setNear(true)
          io.disconnect()
        }
      },
      { rootMargin }
    )
    io.observe(el)
    return () => io.disconnect()
  }, [rootMargin])
  return [ref, near] as const
}

function appendUniqueById<T extends { id: string }>(existing: T[], incoming: T[]): T[] {
  const seen = new Set(existing.map((item) => item.id))
  const merged = [...existing]
  for (const item of incoming) {
    if (!seen.has(item.id)) {
      seen.add(item.id)
      merged.push(item)
    }
  }
  return merged
}

function Segmented<T extends string>({
  options,
  value,
  onChange
}: {
  options: Array<{ value: T; label: string }>
  value: T
  onChange: (v: T) => void
}) {
  return (
    <div className="inline-flex rounded-xl bg-surface-2 p-1">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          aria-pressed={value === o.value}
          onClick={() => onChange(o.value)}
          className={`min-h-8 cursor-pointer rounded-lg px-4 text-[13px] font-bold transition-all ${
            value === o.value ? 'bg-surface text-fg shadow-sm' : 'text-muted hover:text-fg'
          }`}
        >
          {o.label}
        </button>
      ))}
    </div>
  )
}

export function BrowseView({ runtime }: { runtime: AppRuntime }) {
  const t = useT()
  const [mode, setMode] = useState<'home' | 'search'>('home')
  const [sources, setSources] = useState<Source[]>(runtime.registry.sources())

  useEffect(() => {
    setSources(runtime.registry.sources())
  }, [runtime])

  return (
    <Page wide>
      <PageHeader title={t('nav.browse')}>
        <Segmented
          options={[
            { value: 'home', label: t('browse.home') },
            { value: 'search', label: t('browse.search') }
          ]}
          value={mode}
          onChange={setMode}
        />
      </PageHeader>
      {mode === 'home' ? <HomeTab runtime={runtime} sources={sources} /> : <SearchTab runtime={runtime} sources={sources} />}
    </Page>
  )
}

/** Sources that expose a homepage, for the chips row. */
function homeSources(runtime: AppRuntime, sources: Source[]): Source[] {
  return sources.filter((s) => runtime.engine.hasHome(s.id))
}

function HomeTab({ runtime, sources }: { runtime: AppRuntime; sources: Source[] }) {
  const t = useT()
  const [pinned, setPinned] = useState<string[] | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const avail = useMemo(() => homeSources(runtime, sources), [runtime, sources])
  const [queue] = useState(createQueue)

  useEffect(() => {
    let cancelled = false
    runtime
      .getLandingSources()
      .then((ids) => !cancelled && setPinned(ids))
      .catch(() => !cancelled && setPinned([]))
    return () => {
      cancelled = true
    }
  }, [runtime])

  async function togglePin(sourceId: string) {
    const cur = pinned ?? []
    const nowPinned = !cur.includes(sourceId)
    const next = nowPinned ? [...cur, sourceId] : cur.filter((id) => id !== sourceId)
    setPinned(next)
    if (nowPinned && selected === sourceId) setSelected(null)
    await runtime.setLandingSources(next)
  }

  if (pinned === null) {
    return (
      <div>
        <HomeRailSkeleton />
        <HomeRailSkeleton />
      </div>
    )
  }

  const pinnedSources = avail.filter((s) => pinned.includes(s.id))
  const selectedSource = avail.find((s) => s.id === selected)

  return (
    <div>
      {pinnedSources.length === 0 && !selectedSource && (
        <EmptyState icon="pin" title={t('browse.homeEmptyTitle')} hint={t('browse.homeEmptyHint')} />
      )}
      {pinnedSources.map((s) => (
        <HomeSource key={s.id} runtime={runtime} source={s} pinned onTogglePin={() => togglePin(s.id)} queue={queue} />
      ))}
      {selectedSource && (
        <HomeSource key={selectedSource.id} runtime={runtime} source={selectedSource} pinned={false} onTogglePin={() => togglePin(selectedSource.id)} queue={queue} />
      )}

      <SectionHeading title={t('browse.allSources')} />
      <div className="flex flex-wrap gap-2">
        {avail.map((s) => {
          const isPinned = pinned.includes(s.id)
          return (
            <Chip key={s.id} active={selected === s.id} onClick={() => setSelected(selected === s.id ? null : s.id)}>
              {isPinned && <Icon name="pin" size={13} className="text-accent" />}
              {s.name}
            </Chip>
          )
        })}
        {avail.length === 0 && <p className="text-sm text-muted">{t('browse.noHomeSources')}</p>}
      </div>
    </div>
  )
}

function HomeSource({
  runtime,
  source,
  pinned,
  onTogglePin,
  queue
}: {
  runtime: AppRuntime
  source: Source
  pinned: boolean
  onTogglePin: () => void
  queue: SectionQueue
}) {
  const [sections, setSections] = useState<HomeSection[]>([])
  const [error, setError] = useState('')
  const [reloadKey, setReloadKey] = useState(0)
  const t = useT()

  useEffect(() => {
    let cancelled = false
    setError('')
    runtime.engine
      .getHomeSections(source.id)
      .then((s) => {
        if (!cancelled) setSections(s)
      })
      .catch((e) => {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e))
      })
    return () => {
      cancelled = true
    }
  }, [runtime, source.id, reloadKey])

  return (
    <div className="mb-2">
      <div className="mb-1 mt-6 flex items-center gap-3">
        <h2 className="text-lg font-extrabold tracking-tight">{source.name}</h2>
        <Btn variant="ghost" className="min-h-8 px-2.5 text-xs" onClick={onTogglePin}>
          <Icon name="pin" size={13} className={pinned ? 'text-accent' : ''} />
          {pinned ? t('browse.unpin') : t('browse.pin')}
        </Btn>
      </div>
      {error && (
        <Banner tone="error">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>{error}</span>
            <Btn variant="ghost" className="min-h-8 px-2.5 text-xs" onClick={() => setReloadKey((k) => k + 1)}>
              {t('common.retry')}
            </Btn>
          </div>
        </Banner>
      )}
      {sections.map((sec) => (
        <SectionRail key={sec.id} runtime={runtime} source={source} section={sec} queue={queue} />
      ))}
    </div>
  )
}

function SectionRail({
  runtime,
  source,
  section,
  queue
}: {
  runtime: AppRuntime
  source: Source
  section: HomeSection
  queue: SectionQueue
}) {
  const [result, setResult] = useState<SearchResults | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [sentinel, sentinelNear] = useNearViewport<HTMLDivElement>()
  const mountedRef = useRef(true)
  const t = useT()

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    if (!sentinelNear || result) return
    setLoading(true)
    setError('')
    queue(() => runtime.engine.getHomeSection(source.id, section.id, 1))
      .then((r) => !cancelled && setResult(r))
      .catch((e) => !cancelled && setError(e instanceof Error ? e.message : String(e)))
      .finally(() => !cancelled && setLoading(false))
    return () => {
      cancelled = true
    }
  }, [runtime, source.id, section.id, sentinelNear, queue, result])

  async function loadMore() {
    const page = (result?.page ?? 1) + 1
    setLoading(true)
    setError('')
    try {
      const r = await queue(() => runtime.engine.getHomeSection(source.id, section.id, page))
      if (!mountedRef.current) return
      setResult((prev) => (prev ? { ...r, items: appendUniqueById(prev.items, r.items) } : r))
    } catch (e) {
      if (mountedRef.current) setError(e instanceof Error ? e.message : String(e))
    } finally {
      if (mountedRef.current) setLoading(false)
    }
  }

  return (
    <div className="rise-in">
      <h3 className="mb-2 mt-4 text-sm font-bold text-muted">{section.title}</h3>
      {error && <Banner tone="error">{error}</Banner>}
      <div className="rail no-scrollbar -mx-4 flex gap-3 overflow-x-auto px-4 pb-1 scroll-px-4 md:-mx-8 md:px-8 md:scroll-px-8">
        {result
          ? result.items.map((m) => <MediaCard key={m.id} media={m} className="w-[7.5rem] shrink-0 sm:w-32 md:w-36" />)
          : !error &&
            Array.from({ length: 8 }).map((_, i) => (
              <MediaCardSkeleton key={i} className="w-[7.5rem] shrink-0 sm:w-32 md:w-36" />
            ))}
        {result?.hasNextPage && (
          <button
            type="button"
            onClick={loadMore}
            disabled={loading}
            className="grid w-[7.5rem] shrink-0 cursor-pointer place-items-center self-start rounded-xl bg-surface-2 text-muted transition-colors hover:bg-surface-3 hover:text-accent disabled:opacity-40 sm:w-32 md:w-36"
            style={{ aspectRatio: '2/3' }}
          >
            <span className="flex flex-col items-center gap-1 text-xs font-bold">
              <Icon name="chevronRight" size={20} />
              {loading ? t('common.loading') : t('browse.loadMore')}
            </span>
          </button>
        )}
      </div>
      <div ref={sentinel} />
    </div>
  )
}

function SearchTab({ runtime, sources }: { runtime: AppRuntime; sources: Source[] }) {
  const t = useT()
  const [mode, setMode] = useState<'all' | 'single'>('all')
  const [sourceId, setSourceId] = useState(sources[0]?.id ?? '')
  const [query, setQuery] = useState('')
  const [allResults, setAllResults] = useState<SourceResults[]>([])
  const [single, setSingle] = useState<SearchResults | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadingSourceIds, setLoadingSourceIds] = useState<Set<string>>(() => new Set())
  const [hasSearched, setHasSearched] = useState(false)
  const [error, setError] = useState('')
  // Bumped on each run + mode switch + unmount so late callbacks from an older query are dropped.
  const reqToken = useRef(0)

  useEffect(() => () => void reqToken.current++, [])

  useEffect(() => {
    if (sources.length === 0) {
      setSourceId('')
    } else if (!sources.some((s) => s.id === sourceId)) {
      setSourceId(sources[0]!.id)
    }
  }, [sources, sourceId])

  function changeMode(next: 'all' | 'single') {
    if (next === mode) return
    reqToken.current += 1
    setLoading(false)
    setLoadingSourceIds(new Set())
    setError('')
    setHasSearched(false)
    setMode(next)
  }

  function changeSource(next: string) {
    if (next === sourceId) return
    reqToken.current += 1
    setLoading(false)
    setError('')
    setHasSearched(false)
    setSingle(null)
    setSourceId(next)
  }

  async function run(page = 1) {
    const q = query.trim()
    if (!q) return
    if (mode === 'single' && !sourceId) return
    const token = ++reqToken.current
    setLoading(true)
    setLoadingSourceIds(new Set())
    setError('')
    setHasSearched(true)
    try {
      if (mode === 'all') {
        if (page === 1) {
          // Seed a stable per-source shell in registry order; results stream in as they settle.
          setAllResults(sources.map((s) => ({ sourceId: s.id, sourceName: s.name, page: 1, hasNextPage: false, items: [] })))
        }
        await runtime.engine.searchAll(q, page, (r) => {
          if (reqToken.current !== token) return
          setAllResults((prev) =>
            prev.map((e) =>
              e.sourceId === r.sourceId
                ? { ...e, ...r, items: page > 1 ? appendUniqueById(e.items, r.items) : r.items }
                : e
            )
          )
        })
      } else {
        const res = await runtime.engine.search(sourceId, q, page)
        if (reqToken.current !== token) return
        setSingle(page === 1 ? res : (prev) => (prev ? { ...res, items: appendUniqueById(prev.items, res.items) } : res))
      }
    } catch (e) {
      if (reqToken.current === token) setError(e instanceof Error ? e.message : String(e))
    } finally {
      if (reqToken.current === token) setLoading(false)
    }
  }

  /** Load the next page for one source; in "all" mode each source paginates independently. */
  async function loadMoreSource(r: SourceResults) {
    const q = query.trim()
    if (!q || !r.hasNextPage || loadingSourceIds.has(r.sourceId)) return
    const activeToken = reqToken.current
    setLoadingSourceIds((prev) => new Set(prev).add(r.sourceId))
    setError('')
    try {
      const res = await runtime.engine.search(r.sourceId, q, (r.page ?? 1) + 1)
      if (reqToken.current !== activeToken) return
      setAllResults((prev) =>
        prev.map((e) => (e.sourceId === r.sourceId ? { ...e, ...res, items: appendUniqueById(e.items, res.items) } : e))
      )
    } catch (e) {
      if (reqToken.current === activeToken) setError(e instanceof Error ? e.message : String(e))
    } finally {
      if (reqToken.current === activeToken) {
        setLoadingSourceIds((prev) => {
          const next = new Set(prev)
          next.delete(r.sourceId)
          return next
        })
      }
    }
  }

  const visibleAllResults = useMemo(
    () => allResults.filter((r) => loading || r.items.length > 0 || !!r.error),
    [allResults, loading]
  )
  const hasResults = mode === 'all' ? visibleAllResults.length > 0 : (single?.items.length ?? 0) > 0

  return (
    <div>
      <div className="flex flex-wrap items-center gap-3">
        <Segmented
          options={[
            { value: 'all', label: t('browse.allSources') },
            { value: 'single', label: t('browse.singleSource') }
          ]}
          value={mode}
          onChange={changeMode}
        />
        {mode === 'single' && (
          <SelectInput value={sourceId} onChange={(e) => changeSource(e.target.value)} aria-label={t('browse.singleSource')}>
            {sources.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </SelectInput>
        )}
      </div>
      <div className="mt-3 flex gap-2">
        <div className="relative flex-1">
          <Icon name="search" size={17} className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-faint" />
          <TextInput
            className="w-full pl-10 pr-10"
            placeholder={t('browse.searchPlaceholder')}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && run()}
          />
          {query.trim() && (
            <button
              type="button"
              onClick={() => {
                reqToken.current += 1
                setLoading(false)
                setLoadingSourceIds(new Set())
                setHasSearched(false)
                setQuery('')
                setAllResults([])
                setSingle(null)
              }}
              aria-label={t('common.close')}
              className="touch-target absolute right-2 top-1/2 grid size-6 -translate-y-1/2 cursor-pointer place-items-center rounded-full text-muted hover:bg-surface-3 hover:text-fg"
            >
              <Icon name="clear" size={16} />
            </button>
          )}
        </div>
        <Btn variant="primary" onClick={() => run()} disabled={loading}>
          {loading ? t('browse.searching') : t('browse.search')}
        </Btn>
      </div>
      {error && <Banner tone="error">{error}</Banner>}
      {loading && !hasResults && !error && (
        <div className="mt-6">
          {mode === 'all' ? (
            sources.slice(0, 3).map((s) => (
              <div key={s.id}>
                <SectionHeading title={s.name} />
                <MediaGridSkeleton count={6} />
              </div>
            ))
          ) : (
            <MediaGridSkeleton count={12} />
          )}
        </div>
      )}
      {!hasResults && !loading && !error && (
        <div className="mt-6">
          <EmptyState
            icon="search"
            title={hasSearched ? t('browse.noResultsTitle') : t('browse.searchEmptyTitle')}
            hint={hasSearched ? t('browse.noResultsHint') : t('browse.searchEmptyHint')}
          />
        </div>
      )}

      {mode === 'all' ? (
        visibleAllResults.map((r) => {
          const sourceLoading = loadingSourceIds.has(r.sourceId)
          return (
            <div key={r.sourceId}>
              <SectionHeading
                title={r.sourceName}
                action={r.error ? <span className="text-xs font-normal normal-case text-danger">{r.error}</span> : undefined}
              />
              {r.items.length === 0 && loading && !r.error ? (
                <MediaGridSkeleton count={6} />
              ) : (
                <MediaGrid>{r.items.map((m) => <MediaCard key={m.id} media={m} />)}</MediaGrid>
              )}
              {r.hasNextPage && (
                <Btn variant="outline" className="mt-4 w-full" onClick={() => void loadMoreSource(r)} disabled={sourceLoading}>
                  {sourceLoading ? t('common.loading') : t('browse.loadMoreFrom', { name: r.sourceName })}
                </Btn>
              )}
            </div>
          )
        })
      ) : (
        <>
          <div className="mt-5">
            <MediaGrid>{single?.items.map((m) => <MediaCard key={m.id} media={m} />)}</MediaGrid>
          </div>
          {single?.hasNextPage && (
            <Btn variant="outline" className="mt-4 w-full" onClick={() => run((single.page ?? 1) + 1)} disabled={loading}>
              {loading ? t('common.loading') : t('browse.loadMore')}
            </Btn>
          )}
        </>
      )}
    </div>
  )
}
