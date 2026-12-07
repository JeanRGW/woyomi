import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { marked } from 'marked'
import { sanitizeHtml } from '../sanitize'
import { isVideoType, type Episode, type LibraryEntry, type LibraryStatus, type Media } from '@woyomi/core'
import { isTauri, proxiedHref, type AppRuntime } from '../runtime'
import type { DownloadRecord } from '../downloads'
import { navigate } from '../App'
import { formatEpisodeLabel } from '../format'
import { Icon } from '../icons'
import { useT } from '../i18n'
import { useToast } from '../toast'
import { libraryStatusLabelKey, mediaStatusLabelKey, mediaTypeLabelKey } from '../i18n/messages'
import { BackButton, Banner, Btn, CoverArt, EpisodeRow, MediaDetailSkeleton, Modal, Page, SelectInput, TextInput } from '../components'

const STATUSES: LibraryStatus[] = ['reading', 'plan', 'completed', 'dropped', 'paused']
const EPISODE_PAGE_SIZE = 100

function coverRequestChanged(previous: Media, current: Media): boolean {
  if (previous.coverUrl !== current.coverUrl) return true
  const previousHeaders = previous.coverHeaders ?? {}
  const currentHeaders = current.coverHeaders ?? {}
  const currentKeys = Object.keys(currentHeaders)
  if (Object.keys(previousHeaders).length !== currentKeys.length) return true
  return currentKeys.some((key) => previousHeaders[key] !== currentHeaders[key])
}

export function MediaView({ runtime, sourceId, mediaId }: { runtime: AppRuntime; sourceId: string; mediaId: string }) {
  const t = useT()
  const { showToast } = useToast()
  const [media, setMedia] = useState<Awaited<ReturnType<AppRuntime['engine']['getMedia']>> | null>(null)
  const [episodes, setEpisodes] = useState<Episode[]>([])
  const [entry, setEntry] = useState<LibraryEntry | undefined>()
  const [seen, setSeen] = useState<Set<string>>(new Set())
  const [downloads, setDownloads] = useState<DownloadRecord[]>([])
  const [qualityEpisode, setQualityEpisode] = useState<Episode>()
  const [qualities, setQualities] = useState<string[]>([])
  const [busyEpisodeId, setBusyEpisodeId] = useState<string | null>(null)
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>('asc')
  const [episodeQuery, setEpisodeQuery] = useState('')
  const [visibleEpisodeCount, setVisibleEpisodeCount] = useState(EPISODE_PAGE_SIZE)
  const [synopsisExpanded, setSynopsisExpanded] = useState(false)
  const [synopsisClamped, setSynopsisClamped] = useState(false)
  const [error, setError] = useState('')
  const [coverOverride, setCoverOverride] = useState<string>()
  const [offlineSnapshot, setOfflineSnapshot] = useState(false)
  const loadSeqRef = useRef(0)
  const synopsisRef = useRef<HTMLDivElement>(null)

  const load = useCallback(async () => {
    // Bumped per run (and on unmount) so a stale getMedia result can never
    // overwrite the state of a newer page.
    const seq = ++loadSeqRef.current
    const alive = () => loadSeqRef.current === seq
    setMedia(null)
    setError('')
    setCoverOverride(undefined)
    setOfflineSnapshot(false)
    setBusyEpisodeId(null)
    setQualityEpisode(undefined)
    try {
      const [m, eps] = await Promise.all([runtime.engine.getMedia(sourceId, mediaId), runtime.engine.getEpisodes(sourceId, mediaId)])
      if (!alive()) return
      setMedia(m)
      setEpisodes(eps)
      let existingEntry = await runtime.store.get(m.id)
      if (existingEntry && coverRequestChanged(existingEntry.media, m)) {
        // Library rows are media snapshots. Refresh routing metadata added by a
        // newer source without changing the user's library status.
        await runtime.store.add(m, existingEntry.status)
        existingEntry = await runtime.store.get(m.id)
      }
      if (!alive()) return
      setEntry(existingEntry)
      const prog = await runtime.store.getProgress(m.id)
      if (!alive()) return
      setSeen(new Set(prog?.seenEpisodeIds ?? []))
      void runtime.cacheMediaPage(m, eps)
    } catch (e) {
      const cached = await runtime.mediaCache.get(`${sourceId}/${mediaId}`)
      if (!alive()) return
      if (cached) {
        setMedia(cached.media)
        setEpisodes(cached.episodes)
        setOfflineSnapshot(true)
        setEntry(await runtime.store.get(cached.media.id))
        const prog = await runtime.store.getProgress(cached.media.id)
        if (!alive()) return
        setSeen(new Set(prog?.seenEpisodeIds ?? []))
        if (cached.coverHash && isTauri()) {
          try {
            const base = (await window.__TAURI_INTERNALS__!.invoke('stream_proxy_base')) as string
            if (alive()) setCoverOverride(`${base}/covers/${cached.coverHash}`)
          } catch (error) {
            console.warn('cached cover unavailable; falling back to its remote URL:', error)
          }
        }
        return
      }
      setError(e instanceof Error ? e.message : String(e))
      // getMedia failed (e.g. dead/phantom entry); the library lookup still
      // resolves, so a broken entry keeps its Remove action.
      const fallbackEntry = await runtime.store.get(`${sourceId}/${mediaId}`).catch(() => undefined)
      if (alive()) setEntry(fallbackEntry)
    }
  }, [runtime, sourceId, mediaId])

  useEffect(() => {
    void load()
    return () => {
      loadSeqRef.current += 1
    }
  }, [load])

  useEffect(() => {
    setVisibleEpisodeCount(EPISODE_PAGE_SIZE)
  }, [sourceId, mediaId, sortOrder, episodeQuery])

  useEffect(() => {
    const manager = runtime.downloads
    setDownloads([])
    if (!manager) return
    let cancelled = false
    const refresh = async () => {
      const list = await manager.list().catch(() => [])
      if (!cancelled) setDownloads(list.filter((record) => record.media.id === `${sourceId}/${mediaId}`))
    }
    void refresh()
    const unsubscribe = manager.subscribe(() => void refresh())
    return () => {
      cancelled = true
      unsubscribe()
    }
  }, [runtime.downloads, sourceId, mediaId])

  const downloadsByEpisode = useMemo(() => new Map(downloads.map((record) => [record.id, record])), [downloads])

  const descriptionHtml = useMemo(
    () => (media?.synopsis ? sanitizeHtml(marked.parse(media.synopsis, { async: false })) : ''),
    [media?.synopsis]
  )

  useEffect(() => {
    setSynopsisExpanded(false)
  }, [sourceId, mediaId, descriptionHtml])

  useEffect(() => {
    if (!descriptionHtml) {
      setSynopsisClamped(false)
      return
    }
    const measure = () => {
      const el = synopsisRef.current
      if (!el || synopsisExpanded) return
      setSynopsisClamped(el.scrollHeight > el.clientHeight + 2)
    }
    measure()
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [descriptionHtml, synopsisExpanded])

  const nextUnseenEpisode = useMemo(() => {
    if (episodes.length === 0) return undefined
    return episodes.find((ep) => !seen.has(ep.id)) ?? episodes[episodes.length - 1]
  }, [episodes, seen])

  const filteredEpisodes = useMemo(() => {
    let list = [...episodes]
    if (sortOrder === 'desc') {
      list.reverse()
    }
    const q = episodeQuery.trim().toLowerCase()
    if (q) {
      list = list.filter((ep) => {
        const numStr = String(ep.number)
        const titleStr = (ep.title ?? '').toLowerCase()
        const seasonStr = ep.season != null ? `s${ep.season}` : ''
        return numStr.includes(q) || titleStr.includes(q) || seasonStr.includes(q)
      })
    }
    return list
  }, [episodes, sortOrder, episodeQuery])

  const visibleEpisodes = useMemo(
    () => filteredEpisodes.slice(0, visibleEpisodeCount),
    [filteredEpisodes, visibleEpisodeCount]
  )

  const uniqueTags = useMemo(
    () => Array.from(new Set((media?.tags ?? []).map((tag) => tag.trim()).filter(Boolean))),
    [media?.tags]
  )

  async function setStatus(status: LibraryStatus) {
    if (!media) return
    try {
      await runtime.store.add(media, status)
      setEntry(await runtime.store.get(media.id))
      await runtime.cacheMediaPage(media, episodes)
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), { tone: 'error' })
    }
  }

  async function toggleSeen(ep: Episode) {
    if (!media) return
    try {
      if (seen.has(ep.id)) await runtime.store.unsetSeen(media.id, ep.id)
      else await runtime.store.setSeen(media.id, ep.id)
      const prog = await runtime.store.getProgress(media.id)
      setSeen(new Set(prog?.seenEpisodeIds ?? []))
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), { tone: 'error' })
    }
  }

  async function downloadEpisode(episode: Episode) {
    const manager = runtime.downloads
    if (!manager || !media || busyEpisodeId !== null) return
    const seq = loadSeqRef.current
    setError('')
    setBusyEpisodeId(episode.id)
    try {
      if (!isVideoType(media.type)) {
        await manager.enqueueReader(media, episode)
        await runtime.cacheMediaPage(media, episodes)
        const chapterName = formatEpisodeLabel(t, episode, 'chapter')
        showToast(t('downloads.queuedToast', { name: chapterName }), {
          icon: 'download',
          tone: 'ok',
          action: {
            label: t('downloads.viewDownloads'),
            onClick: () => navigate({ name: 'downloads' })
          }
        })
        return
      }
      const available = await manager.getVideoQualities(media, episode)
      if (loadSeqRef.current !== seq) return
      if (available.length === 0) {
        const streams = await runtime.engine.getStreams(sourceId, media, episode).catch(() => [])
        if (loadSeqRef.current !== seq) return
        // Expected outcome, not just an edge case: surface it as a toast so
        // scrolled-down users see it, and keep the Banner as the persistent
        // record. Also releases the row button (the success path clears it
        // later in chooseQuality, which never runs from here).
        const message = t(streams.some((s) => s.kind === 'dash') ? 'downloads.dashUnsupported' : 'downloads.hlsUnsupported')
        setError(message)
        showToast(message, { tone: 'error', icon: 'download', duration: 6000 })
        setBusyEpisodeId(null)
        return
      }
      const saved = await runtime.engine.prefs.get<string>('__app', 'downloads.videoQuality').catch(() => undefined)
      if (loadSeqRef.current !== seq) return
      setQualities(saved && available.includes(saved) ? [saved, ...available.filter((quality) => quality !== saved)] : available)
      setQualityEpisode(episode)
    } catch (e) {
      if (loadSeqRef.current !== seq) return
      const message = e instanceof Error ? e.message : String(e)
      setError(message)
      showToast(message, { tone: 'error', icon: 'download', duration: 6000 })
      setBusyEpisodeId(null)
    } finally {
      if (!isVideoType(media.type)) {
        setBusyEpisodeId((cur) => (cur === episode.id ? null : cur))
      }
    }
  }

  async function chooseQuality(quality: string) {
    if (!runtime.downloads || !media || !qualityEpisode) return
    try {
      await runtime.downloads.enqueueVideo(media, qualityEpisode, quality)
      await runtime.engine.prefs.set('__app', 'downloads.videoQuality', quality)
      await runtime.cacheMediaPage(media, episodes)
      const epName = formatEpisodeLabel(t, qualityEpisode, 'episode')
      showToast(t('downloads.queuedToast', { name: epName }), {
        icon: 'download',
        tone: 'ok',
        action: {
          label: t('downloads.viewDownloads'),
          onClick: () => navigate({ name: 'downloads' })
        }
      })
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      setError(message)
      showToast(message, { tone: 'error', icon: 'download', duration: 6000 })
    } finally {
      setBusyEpisodeId(null)
      setQualityEpisode(undefined)
    }
  }

  async function markAllSeen() {
    if (!media) return
    try {
      await runtime.store.setSeenMany(
        media.id,
        episodes.map((e) => e.id)
      )
      const prog = await runtime.store.getProgress(media.id)
      setSeen(new Set(prog?.seenEpisodeIds ?? []))
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), { tone: 'error' })
    }
  }

  async function markAllUnseen() {
    if (!media) return
    try {
      await runtime.store.unsetSeenMany(
        media.id,
        episodes.map((e) => e.id)
      )
      const prog = await runtime.store.getProgress(media.id)
      setSeen(new Set(prog?.seenEpisodeIds ?? []))
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), { tone: 'error' })
    }
  }

  if (error && !media)
    return (
      <Page>
        <BackButton />
        <Banner tone="error">{error}</Banner>
        {entry && (
          <div className="mt-4">
            <Btn
              variant="danger"
              onClick={async () => {
                await runtime.store.remove(entry.media.id)
                await runtime.cleanupMediaPage(entry.media.id)
                navigate({ name: 'library' })
              }}
            >
              {t('media.removeFromLibrary')}
            </Btn>
          </div>
        )}
      </Page>
    )
  if (!media) return <MediaDetailSkeleton />

  const video = isVideoType(media.type)
  const allSeen = episodes.length > 0 && episodes.every((ep) => seen.has(ep.id))
  const displayCoverUrl = coverOverride ?? media.coverUrl
  // Hero blur: route the remote cover through the header proxy; the offline
  // override already points at the local /covers/ URL and needs no headers.
  const heroCoverUrl = coverOverride ? displayCoverUrl : (proxiedHref(media.coverUrl, media.coverHeaders) ?? media.coverUrl)

  const openEpisode = (ep: Episode) =>
    video
      ? navigate({ name: 'player', sourceId, mediaId, episodeId: ep.id })
      : navigate({ name: 'reader', sourceId, mediaId, episodeId: ep.id })

  const closeQualityModal = () => {
    setBusyEpisodeId(null)
    setQualityEpisode(undefined)
  }

  return (
    <div className="relative min-h-full">
      {displayCoverUrl && (
        <div className="pointer-events-none absolute inset-x-0 top-0 h-80 overflow-hidden">
          <img src={heroCoverUrl} alt="" className="h-full w-full scale-125 object-cover opacity-30 blur-3xl" onError={(e) => (e.currentTarget.hidden = true)} />
          <div className="absolute inset-0 bg-gradient-to-b from-ink/20 via-ink/60 to-ink" />
        </div>
      )}
      <div className="relative mx-auto w-full max-w-4xl px-4 py-5 md:px-8 md:py-8">
        <BackButton />
        <div className="flex flex-col gap-4 sm:flex-row md:gap-6">
          <div className="w-32 shrink-0 overflow-hidden rounded-2xl shadow-2xl shadow-black/50 ring-1 ring-white/10 sm:w-36 md:w-44">
            <CoverArt media={media} coverUrl={displayCoverUrl} />
          </div>
          <div className="min-w-0 flex-1 pt-1">
            <h1 className="text-xl font-extrabold leading-tight tracking-tight md:text-3xl">{media.title}</h1>
            <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider">
              <span className="rounded-full bg-accent-soft px-2.5 py-1 text-accent">{t(mediaTypeLabelKey(media.type))}</span>
              <span className="rounded-full bg-surface-2 px-2.5 py-1 text-muted">{media.sourceId}</span>
              {media.status && <span className="rounded-full bg-surface-2 px-2.5 py-1 text-muted">{t(mediaStatusLabelKey(media.status))}</span>}
            </div>
            {uniqueTags.length > 0 && (
              <div className="mt-3 flex flex-wrap gap-1.5">
                {uniqueTags.map((tag) => (
                  <span key={tag} className="rounded-full border border-line px-2.5 py-0.5 text-[11px] font-medium text-muted">
                    {tag}
                  </span>
                ))}
              </div>
            )}
            <div className="mt-4 flex flex-wrap items-center gap-2">
              {nextUnseenEpisode && (
                <Btn
                  variant="primary"
                  onClick={() => openEpisode(nextUnseenEpisode)}
                  className="gap-2"
                >
                  <Icon name={video ? 'play' : 'bookOpen'} size={16} />
                  {seen.size > 0
                    ? t(video ? 'media.resumeEpisode' : 'media.resumeChapter', { number: nextUnseenEpisode.number })
                    : t(video ? 'media.startWatching' : 'media.startReading')}
                </Btn>
              )}
              <SelectInput
                aria-label={t('media.addToLibrary')}
                value={entry?.status ?? ''}
                onChange={(e) => e.target.value && void setStatus(e.target.value as LibraryStatus)}
              >
                <option value="" disabled>
                  {t('media.addToLibrary')}
                </option>
                {STATUSES.map((s) => (
                  <option key={s} value={s}>
                    {t(libraryStatusLabelKey(s, media.type))}
                  </option>
                ))}
              </SelectInput>
              {entry && (
                <Btn
                  variant="danger"
                  onClick={async () => {
                    try {
                      await runtime.store.remove(entry.media.id)
                      await runtime.cleanupMediaPage(entry.media.id)
                      setEntry(undefined)
                    } catch (e) {
                      showToast(e instanceof Error ? e.message : String(e), { tone: 'error' })
                    }
                  }}
                >
                  {t('media.remove')}
                </Btn>
              )}
            </div>
          </div>
        </div>

        {descriptionHtml && (
          <div className="mt-6">
            <div
              ref={synopsisRef}
              className={`prose-body ${synopsisExpanded ? '' : 'line-clamp-3'}`}
              dangerouslySetInnerHTML={{ __html: descriptionHtml }}
            />
            {(synopsisClamped || synopsisExpanded) && (
              <button
                type="button"
                onClick={() => setSynopsisExpanded((prev) => !prev)}
                className="mt-1.5 inline-flex cursor-pointer items-center gap-1 text-xs font-bold text-accent hover:underline"
              >
                {synopsisExpanded ? t('media.readLess') : t('media.readMore')}
              </button>
            )}
          </div>
        )}
        {error && <Banner tone="error">{error}</Banner>}
        {offlineSnapshot && <Banner tone="ok">{t('media.offlineSnapshot')}</Banner>}

        <div className="mb-3 mt-8 flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-sm font-bold uppercase tracking-wider text-muted">
            {t(video ? 'media.episodeCount' : 'media.chapterCount', { count: filteredEpisodes.length })}
          </h2>
          <div className="flex items-center gap-1.5 sm:gap-2">
            <Btn
              variant="ghost"
              className="min-h-8 px-2.5 text-xs"
              onClick={() => setSortOrder((prev) => (prev === 'asc' ? 'desc' : 'asc'))}
              title={sortOrder === 'asc' ? t('media.sortAsc') : t('media.sortDesc')}
              aria-label={sortOrder === 'asc' ? t('media.sortAsc') : t('media.sortDesc')}
            >
              <Icon name="sort" size={14} />
              <span className="hidden sm:inline">{sortOrder === 'asc' ? t('media.sortAsc') : t('media.sortDesc')}</span>
            </Btn>
            <Btn variant="ghost" className="min-h-8 px-2.5 text-xs" onClick={allSeen ? markAllUnseen : markAllSeen}>
              {allSeen ? t('media.markAllUnseen') : t('media.markAllSeen')}
            </Btn>
          </div>
        </div>

        {episodes.length > 5 && (
          <div className="relative mb-3">
            <Icon name="search" size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-faint" />
            <TextInput
              value={episodeQuery}
              onChange={(e) => setEpisodeQuery(e.target.value)}
              placeholder={t(video ? 'media.filterEpisodes' : 'media.filterChapters')}
              className="min-h-9 w-full pl-9 pr-8 text-base md:text-sm"
            />
            {episodeQuery && (
              <button
                type="button"
                onClick={() => setEpisodeQuery('')}
                aria-label={t('common.close')}
                className="touch-target absolute right-2 top-1/2 grid size-6 -translate-y-1/2 cursor-pointer place-items-center rounded-full text-muted hover:bg-surface-3 hover:text-fg"
              >
                <Icon name="clear" size={14} />
              </button>
            )}
          </div>
        )}

        <div className="flex flex-col gap-1.5">
          {visibleEpisodes.map((ep) => (
            <EpisodeRow
              key={ep.id}
              label={formatEpisodeLabel(t, ep, video ? 'episode' : 'chapter')}
              active={seen.has(ep.id)}
              onOpen={() => openEpisode(ep)}
              onToggleSeen={() => void toggleSeen(ep)}
              downloadState={downloadsByEpisode.get(ep.id)?.state}
              busy={busyEpisodeId === ep.id}
              onDownload={runtime.downloads ? () => void downloadEpisode(ep) : undefined}
            />
          ))}
          {filteredEpisodes.length > visibleEpisodeCount && (
            <Btn
              variant="outline"
              className="mt-2 w-full"
              onClick={() => setVisibleEpisodeCount((count) => count + EPISODE_PAGE_SIZE)}
            >
              {t('media.showMoreEpisodes', { count: filteredEpisodes.length - visibleEpisodeCount })}
            </Btn>
          )}
          {filteredEpisodes.length === 0 && episodeQuery && (
            <p className="py-6 text-center text-sm text-muted">{t('library.noMatchesTitle')}</p>
          )}
        </div>
      </div>
      <Modal open={!!qualityEpisode} onClose={closeQualityModal} labelledBy="download-quality-title">
        <div className="flex items-center justify-between gap-3">
          <h2 id="download-quality-title" className="text-lg font-bold">
            {t('downloads.chooseQuality')}
          </h2>
          <Btn
            variant="ghost"
            className="size-10 px-0"
            onClick={closeQualityModal}
            aria-label={t('common.close')}
            title={t('common.close')}
          >
            <Icon name="x" size={18} />
          </Btn>
        </div>
        <div className="mt-4 flex flex-col gap-2">
          {qualities.map((quality) => (
            <Btn key={quality} variant="soft" onClick={() => void chooseQuality(quality)}>
              {t('downloads.quality', { quality })}
            </Btn>
          ))}
          <Btn variant="ghost" onClick={closeQualityModal}>
            {t('downloads.cancel')}
          </Btn>
        </div>
      </Modal>
    </div>
  )
}
