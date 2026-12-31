import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { marked } from 'marked'
import { sanitizeHtml } from '../sanitize'
import { isVideoType, type Episode, type LibraryEntry, type LibraryStatus, type Media } from '@woyomi/core'
import { isTauri, proxiedHref, type AppRuntime } from '../runtime'
import type { DownloadRecord, VideoDownloadOption } from '../downloads'
import {
  clearScopedQualityPref,
  detectAvailableAudioModes,
  filterOptionsByAudio,
  HIGHEST_QUALITY_TOKEN,
  isHighestQualityToken,
  loadDefaultAudioMode,
  loadDefaultQualityOrder,
  loadEffectiveQualityPref,
  loadScopedQualityPref,
  mergeQualityPreference,
  pickHighestOption,
  resolveAutoDownloadQuality,
  saveScopedQualityPref,
  type AudioPreferenceMode,
  type DownloadQualityScope,
  type EffectiveQualityPref,
  type QualityPromptReason
} from '../download-quality'
import { navigate } from '../App'
import { formatBytes, formatEpisodeLabel } from '../format'
import { Icon } from '../icons'
import { useLocale, useT } from '../i18n'
import { useToast } from '../toast'
import { libraryStatusLabelKey, mediaStatusLabelKey, mediaTypeLabelKey } from '../i18n/messages'
import { BackButton, Banner, Btn, CoverArt, EpisodeRow, MediaDetailSkeleton, Modal, Page, SelectInput, TextInput, Toggle } from '../components'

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
  const locale = useLocale()
  const { showToast } = useToast()
  const [media, setMedia] = useState<Awaited<ReturnType<AppRuntime['engine']['getMedia']>> | null>(null)
  const [episodes, setEpisodes] = useState<Episode[]>([])
  const [entry, setEntry] = useState<LibraryEntry | undefined>()
  const [seen, setSeen] = useState<Set<string>>(new Set())
  const [downloads, setDownloads] = useState<DownloadRecord[]>([])
  const [qualityEpisode, setQualityEpisode] = useState<Episode>()
  const [qualities, setQualities] = useState<VideoDownloadOption[]>([])
  const [qualityPromptReason, setQualityPromptReason] = useState<QualityPromptReason>('initial')
  const [qualityHintValue, setQualityHintValue] = useState<string>()
  const [selectedAudioMode, setSelectedAudioMode] = useState<AudioPreferenceMode>('any')
  const [rememberQuality, setRememberQuality] = useState(true)
  const [rememberScope, setRememberScope] = useState<DownloadQualityScope>('media')
  const [savedQualityPref, setSavedQualityPref] = useState<EffectiveQualityPref>()
  const [qualityPrefModalOpen, setQualityPrefModalOpen] = useState(false)
  const [confirmDeleteEpisode, setConfirmDeleteEpisode] = useState<Episode>()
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
  const prefSeqRef = useRef(0)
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
    setQualityPrefModalOpen(false)
    setConfirmDeleteEpisode(undefined)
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

  const refreshSavedQualityPref = useCallback(async () => {
    if (!runtime.downloads) return
    const seq = ++prefSeqRef.current
    const pref = await loadEffectiveQualityPref(runtime.engine.prefs, `${sourceId}/${mediaId}`, sourceId)
    if (prefSeqRef.current === seq) setSavedQualityPref(pref)
  }, [runtime.downloads, runtime.engine.prefs, sourceId, mediaId])

  useEffect(() => {
    setSavedQualityPref(undefined)
    void refreshSavedQualityPref()
    return () => {
      prefSeqRef.current += 1
    }
  }, [refreshSavedQualityPref])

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
      const { options: available, unsupportedReason } = await manager.probeVideoOptions(media, episode)
      if (loadSeqRef.current !== seq) return
      if (available.length === 0) {
        // Expected outcome, not just an edge case: surface it as a toast so
        // scrolled-down users see it, and keep the Banner as the persistent
        // record. Also releases the row button (the success path clears it
        // later in chooseQuality, which never runs from here).
        const key =
          unsupportedReason === 'drm'
            ? 'downloads.drmUnsupported'
            : unsupportedReason === 'live'
              ? 'downloads.liveUnsupported'
              : 'downloads.formatUnsupported'
        const message = t(key)
        setError(message)
        showToast(message, { tone: 'error', icon: 'download', duration: 6000 })
        setBusyEpisodeId(null)
        return
      }
      const [effectivePref, defaultOrder, defaultAudioMode] = await Promise.all([
        loadEffectiveQualityPref(runtime.engine.prefs, media.id, media.sourceId),
        loadDefaultQualityOrder(runtime.engine.prefs),
        loadDefaultAudioMode(runtime.engine.prefs)
      ])
      if (loadSeqRef.current !== seq) return
      const resolution = resolveAutoDownloadQuality(available, effectivePref, defaultOrder, defaultAudioMode)
      if (resolution.action === 'auto') {
        await enqueueChosenVideo(episode, resolution.option)
        setBusyEpisodeId(null)
        return
      }
      const initialAudioMode =
        resolution.reason === 'audioUnavailable'
          ? 'any'
          : (effectivePref?.pref.audioMode ?? defaultAudioMode)
      setQualities(resolution.options)
      setQualityPromptReason(resolution.reason)
      setQualityHintValue(
        resolution.reason === 'audioUnavailable'
          ? resolution.missingAudioMode
          : (resolution.highlightedQuality ?? resolution.missingQuality)
      )
      setSelectedAudioMode(initialAudioMode)
      setRememberQuality(true)
      setRememberScope(effectivePref?.scope ?? 'media')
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

  async function enqueueChosenVideo(episode: Episode, option: VideoDownloadOption) {
    if (!runtime.downloads || !media) return
    await runtime.downloads.enqueueVideo(media, episode, option.quality, {
      kind: option.kind,
      audio: option.audio
    })
    await runtime.cacheMediaPage(media, episodes)
    const epName = formatEpisodeLabel(t, episode, 'episode')
    showToast(t('downloads.queuedQualityToast', { name: epName, quality: option.label }), {
      icon: 'download',
      tone: 'ok',
      action: {
        label: t('downloads.viewDownloads'),
        onClick: () => navigate({ name: 'downloads' })
      }
    })
  }

  async function chooseQuality(option: VideoDownloadOption, opts?: { asHighest?: boolean }) {
    if (!runtime.downloads || !media || !qualityEpisode) return
    try {
      if (rememberQuality) {
        const scopeId = rememberScope === 'media' ? media.id : media.sourceId
        const previous = await loadScopedQualityPref(runtime.engine.prefs, rememberScope, scopeId)
        const updated = mergeQualityPreference(previous, option, qualities, qualityPromptReason, {
          asHighest: opts?.asHighest,
          audioMode: selectedAudioMode
        })
        await saveScopedQualityPref(runtime.engine.prefs, rememberScope, scopeId, updated)
        await refreshSavedQualityPref()
      }
      await enqueueChosenVideo(qualityEpisode, option)
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      setError(message)
      showToast(message, { tone: 'error', icon: 'download', duration: 6000 })
    } finally {
      setBusyEpisodeId(null)
      setQualityEpisode(undefined)
    }
  }

  async function removeDownloadedEpisode(episode: Episode) {
    const manager = runtime.downloads
    if (!manager || !media) return
    try {
      await manager.remove(episode.id)
      await runtime.cleanupMediaPage(media.id)
      showToast(t('downloads.deletedToast'), { icon: 'trash' })
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), { tone: 'error' })
    }
  }

  async function updateSavedQualityPref(nextOrder: string[], nextAudioMode?: AudioPreferenceMode) {
    if (!media || !savedQualityPref) return
    const scope = savedQualityPref.scope
    const scopeId = scope === 'media' ? media.id : media.sourceId
    const audioMode = nextAudioMode !== undefined ? nextAudioMode : savedQualityPref.pref.audioMode
    try {
      if (nextOrder.length === 0 && (!audioMode || audioMode === 'any')) {
        await clearScopedQualityPref(runtime.engine.prefs, scope, scopeId)
        setQualityPrefModalOpen(false)
      } else {
        await saveScopedQualityPref(runtime.engine.prefs, scope, scopeId, {
          ...savedQualityPref.pref,
          order: nextOrder,
          audioMode: audioMode && audioMode !== 'any' ? audioMode : undefined
        })
      }
      await refreshSavedQualityPref()
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), { tone: 'error' })
    }
  }

  function formatQualityToken(token: string): string {
    return isHighestQualityToken(token) ? t('downloads.highestAvailable') : token
  }

  function formatAudioModeLabel(mode: AudioPreferenceMode): string {
    if (mode === 'dub') return t('downloads.audioDub')
    if (mode === 'sub') return t('downloads.audioSub')
    return t('downloads.audioAny')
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
        <div className="pointer-events-none absolute inset-x-0 top-0 h-96 overflow-hidden sm:h-80">
          <img src={heroCoverUrl} alt="" className="h-full w-full scale-125 object-cover opacity-30 blur-3xl" onError={(e) => (e.currentTarget.hidden = true)} />
          <div className="absolute inset-0 bg-gradient-to-b from-ink/20 via-ink/60 to-ink" />
        </div>
      )}
      <div className="relative mx-auto w-full max-w-4xl px-4 py-5 md:px-8 md:py-8">
        <BackButton />
        <div className="flex flex-col items-center gap-4 text-center sm:flex-row sm:items-start sm:text-left md:gap-6">
          <div className="w-40 shrink-0 overflow-hidden rounded-2xl shadow-2xl shadow-black/50 ring-1 ring-white/10 md:w-44">
            <CoverArt media={media} coverUrl={displayCoverUrl} />
          </div>
          <div className="flex w-full min-w-0 flex-1 flex-col items-center pt-1 sm:items-start">
            <h1 className="text-xl font-extrabold leading-tight tracking-tight text-balance sm:text-2xl md:text-3xl">{media.title}</h1>
            <div className="mt-2.5 flex flex-wrap items-center justify-center gap-1.5 text-[11px] font-bold uppercase tracking-wider sm:justify-start">
              <span className="rounded-full bg-accent-soft px-2.5 py-1 text-accent">{t(mediaTypeLabelKey(media.type))}</span>
              <span className="rounded-full bg-surface-2 px-2.5 py-1 text-muted">{media.sourceId}</span>
              {media.status && <span className="rounded-full bg-surface-2 px-2.5 py-1 text-muted">{t(mediaStatusLabelKey(media.status))}</span>}
            </div>
            <div className="mt-4 flex w-full flex-col gap-2 sm:w-auto sm:flex-row sm:flex-wrap sm:items-center">
              {nextUnseenEpisode && (
                <Btn
                  variant="primary"
                  onClick={() => openEpisode(nextUnseenEpisode)}
                  className="min-h-11 w-full gap-2 sm:min-h-10 sm:w-auto"
                >
                  <Icon name={video ? 'play' : 'bookOpen'} size={16} />
                  {seen.size > 0
                    ? t(video ? 'media.resumeEpisode' : 'media.resumeChapter', { number: nextUnseenEpisode.number })
                    : t(video ? 'media.startWatching' : 'media.startReading')}
                </Btn>
              )}
              <div className="flex w-full items-center gap-2 sm:w-auto">
                <SelectInput
                  aria-label={t('media.addToLibrary')}
                  value={entry?.status ?? ''}
                  onChange={(e) => e.target.value && void setStatus(e.target.value as LibraryStatus)}
                  className="min-h-11 min-w-0 flex-1 sm:min-h-10 sm:flex-none"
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
                    className="min-h-11 shrink-0 sm:min-h-10"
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
            {uniqueTags.length > 0 && (
              <div className="mt-4 flex flex-wrap justify-center gap-1.5 sm:justify-start">
                {uniqueTags.map((tag) => (
                  <span key={tag} className="rounded-full border border-line bg-surface/50 px-2.5 py-0.5 text-[11px] font-medium text-muted">
                    {tag}
                  </span>
                ))}
              </div>
            )}
          </div>
        </div>

        {descriptionHtml && (
          <div className="mt-6">
            <div
              ref={synopsisRef}
              className={`prose-body max-w-none text-justify hyphens-auto ${synopsisExpanded ? '' : 'line-clamp-3'}`}
              dangerouslySetInnerHTML={{ __html: descriptionHtml }}
            />
            {(synopsisClamped || synopsisExpanded) && (
              <button
                type="button"
                onClick={() => setSynopsisExpanded((prev) => !prev)}
                className="mt-2 inline-flex cursor-pointer items-center gap-1 text-xs font-bold text-accent hover:underline"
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
          <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
            {video && runtime.downloads && savedQualityPref && (
              <Btn
                variant="soft"
                className="min-h-8 gap-1.5 px-2.5 text-xs"
                onClick={() => setQualityPrefModalOpen(true)}
                title={t('downloads.manageQualityPref')}
                aria-label={t('downloads.manageQualityPref')}
              >
                <Icon name="sliders" size={13} />
                <span className="max-w-44 truncate">
                  {[
                    savedQualityPref.pref.order.map(formatQualityToken).join(' › '),
                    savedQualityPref.pref.audioMode && savedQualityPref.pref.audioMode !== 'any'
                      ? formatAudioModeLabel(savedQualityPref.pref.audioMode)
                      : ''
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </span>
              </Btn>
            )}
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
              onRemoveDownload={runtime.downloads ? () => setConfirmDeleteEpisode(ep) : undefined}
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
        {qualityPromptReason === 'higherAvailable' && qualityHintValue && (
          <p className="mt-3 rounded-xl bg-accent-soft px-3 py-2 text-xs font-semibold text-accent">
            {t('downloads.higherQualityHint', { quality: qualityHintValue })}
          </p>
        )}
        {qualityPromptReason === 'unavailable' && qualityHintValue && (
          <p className="mt-3 rounded-xl bg-surface-2 px-3 py-2 text-xs font-medium text-muted">
            {t('downloads.qualityUnavailableHint', { quality: formatQualityToken(qualityHintValue) })}
          </p>
        )}
        {qualityPromptReason === 'audioUnavailable' && (qualityHintValue === 'dub' || qualityHintValue === 'sub') && (
          <p className="mt-3 rounded-xl bg-surface-2 px-3 py-2 text-xs font-medium text-muted">
            {t('downloads.audioUnavailableHint', { audio: formatAudioModeLabel(qualityHintValue) })}
          </p>
        )}
        {(() => {
          const { hasDub, hasSub } = detectAvailableAudioModes(qualities)
          const visibleOptions = filterOptionsByAudio(qualities, selectedAudioMode)
          const activeOptions = visibleOptions.length > 0 ? visibleOptions : qualities
          const highestOption = pickHighestOption(activeOptions)
          return (
            <>
              {(hasDub || hasSub) && (
                <div className="mt-3 flex gap-1.5">
                  {(['any', ...(hasSub ? (['sub'] as const) : []), ...(hasDub ? (['dub'] as const) : [])] as AudioPreferenceMode[]).map(
                    (mode) => (
                      <button
                        key={mode}
                        type="button"
                        aria-pressed={selectedAudioMode === mode}
                        onClick={() => setSelectedAudioMode(mode)}
                        className={`min-h-8 flex-1 cursor-pointer rounded-lg px-2.5 text-xs font-semibold transition-colors ${
                          selectedAudioMode === mode
                            ? 'bg-accent text-white'
                            : 'bg-surface-2 text-muted hover:text-fg'
                        }`}
                      >
                        {mode === 'any'
                          ? t('downloads.audioAny')
                          : mode === 'sub'
                            ? t('downloads.alwaysSub')
                            : t('downloads.alwaysDub')}
                      </button>
                    )
                  )}
                </div>
              )}
              <div className="mt-4 flex flex-col gap-2">
                {highestOption && activeOptions.length > 1 && (
                  <Btn
                    variant="primary"
                    onClick={() => void chooseQuality(highestOption, { asHighest: true })}
                  >
                    {t('downloads.highestAvailableWithOption', { quality: highestOption.label })}
                  </Btn>
                )}
                {activeOptions.map((option) => {
                  const isHighlighted =
                    qualityPromptReason === 'higherAvailable' && option.quality === qualityHintValue
                  const isSoleOption = activeOptions.length <= 1
                  return (
                    <Btn
                      key={option.id}
                      variant={isSoleOption ? 'primary' : isHighlighted ? 'outline' : 'soft'}
                      className={isHighlighted && !isSoleOption ? 'border-accent text-accent' : undefined}
                      onClick={() => void chooseQuality(option)}
                    >
                      {option.estimatedBytes
                        ? t('downloads.qualityWithSize', {
                            quality: option.label,
                            size: formatBytes(option.estimatedBytes, locale)
                          })
                        : t('downloads.quality', { quality: option.label })}
                    </Btn>
                  )
                })}
              </div>
            </>
          )
        })()}
        <div className="mt-4 rounded-xl border border-line-soft bg-surface-2/60 p-3">
          <div className="flex items-center justify-between gap-3">
            <span className="text-xs font-semibold text-fg">{t('downloads.rememberQuality')}</span>
            <Toggle
              checked={rememberQuality}
              label={t('downloads.rememberQuality')}
              onChange={setRememberQuality}
            />
          </div>
          {rememberQuality && (
            <div className="mt-2.5 flex gap-1.5">
              <button
                type="button"
                aria-pressed={rememberScope === 'media'}
                onClick={() => setRememberScope('media')}
                className={`min-h-8 flex-1 cursor-pointer rounded-lg px-2.5 text-xs font-semibold transition-colors ${
                  rememberScope === 'media' ? 'bg-accent text-white' : 'bg-surface text-muted hover:text-fg'
                }`}
              >
                {t('downloads.rememberForTitle')}
              </button>
              <button
                type="button"
                aria-pressed={rememberScope === 'source'}
                onClick={() => setRememberScope('source')}
                className={`min-h-8 flex-1 cursor-pointer rounded-lg px-2.5 text-xs font-semibold transition-colors ${
                  rememberScope === 'source' ? 'bg-accent text-white' : 'bg-surface text-muted hover:text-fg'
                }`}
              >
                {t('downloads.rememberForSource')}
              </button>
            </div>
          )}
        </div>
        <div className="mt-3 flex flex-col">
          <Btn variant="ghost" onClick={closeQualityModal}>
            {t('downloads.cancel')}
          </Btn>
        </div>
      </Modal>
      <Modal
        open={qualityPrefModalOpen && !!savedQualityPref}
        onClose={() => setQualityPrefModalOpen(false)}
        labelledBy="quality-pref-modal-title"
      >
        <div className="flex items-center justify-between gap-3">
          <h2 id="quality-pref-modal-title" className="text-lg font-bold">
            {t('downloads.manageQualityPref')}
          </h2>
          <Btn
            variant="ghost"
            className="size-10 px-0"
            onClick={() => setQualityPrefModalOpen(false)}
            aria-label={t('common.close')}
            title={t('common.close')}
          >
            <Icon name="x" size={18} />
          </Btn>
        </div>
        {savedQualityPref && (
          <div className="mt-3 flex flex-col gap-3">
            <p className="text-xs text-muted">
              {t(savedQualityPref.scope === 'media' ? 'downloads.prefScopeTitleHint' : 'downloads.prefScopeSourceHint')}
            </p>
            <div className="flex flex-col gap-1.5">
              <span className="text-xs font-semibold text-muted">{t('downloads.preferredAudioLabel')}</span>
              <div className="flex gap-1.5">
                {(['any', 'sub', 'dub'] as AudioPreferenceMode[]).map((mode) => {
                  const current = savedQualityPref.pref.audioMode ?? 'any'
                  return (
                    <button
                      key={mode}
                      type="button"
                      aria-pressed={current === mode}
                      onClick={() => void updateSavedQualityPref(savedQualityPref.pref.order, mode)}
                      className={`min-h-8 flex-1 cursor-pointer rounded-lg px-2.5 text-xs font-semibold transition-colors ${
                        current === mode ? 'bg-accent text-white' : 'bg-surface-2 text-muted hover:text-fg'
                      }`}
                    >
                      {mode === 'any'
                        ? t('downloads.audioAny')
                        : mode === 'sub'
                          ? t('downloads.alwaysSub')
                          : t('downloads.alwaysDub')}
                    </button>
                  )
                })}
              </div>
            </div>
            <div className="flex flex-col gap-1.5">
              {savedQualityPref.pref.order.map((quality, index) => (
                <div
                  key={quality}
                  className="flex items-center gap-2 rounded-xl border border-line-soft bg-surface-2/60 px-3 py-2"
                >
                  <span className="w-5 text-xs font-bold text-faint">{index + 1}.</span>
                  <span className="min-w-0 flex-1 truncate text-sm font-semibold">{formatQualityToken(quality)}</span>
                  <Btn
                    variant="soft"
                    className="size-9 shrink-0 px-0"
                    disabled={index === 0}
                    onClick={() => {
                      const next = [...savedQualityPref.pref.order]
                      const prev = next[index - 1]
                      if (prev === undefined) return
                      next[index - 1] = quality
                      next[index] = prev
                      void updateSavedQualityPref(next)
                    }}
                    aria-label={t('downloads.moveUp')}
                    title={t('downloads.moveUp')}
                  >
                    <Icon name="chevronLeft" size={16} className="rotate-90" />
                  </Btn>
                  <Btn
                    variant="soft"
                    className="size-9 shrink-0 px-0"
                    disabled={index === savedQualityPref.pref.order.length - 1}
                    onClick={() => {
                      const next = [...savedQualityPref.pref.order]
                      const following = next[index + 1]
                      if (following === undefined) return
                      next[index + 1] = quality
                      next[index] = following
                      void updateSavedQualityPref(next)
                    }}
                    aria-label={t('downloads.moveDown')}
                    title={t('downloads.moveDown')}
                  >
                    <Icon name="chevronRight" size={16} className="rotate-90" />
                  </Btn>
                  <Btn
                    variant="ghost"
                    className="size-9 shrink-0 px-0 text-muted hover:text-danger"
                    onClick={() => {
                      void updateSavedQualityPref(savedQualityPref.pref.order.filter((q) => q !== quality))
                    }}
                    aria-label={t('downloads.removeQuality')}
                    title={t('downloads.removeQuality')}
                  >
                    <Icon name="x" size={16} />
                  </Btn>
                </div>
              ))}
              {!savedQualityPref.pref.order.some(isHighestQualityToken) && (
                <Btn
                  variant="soft"
                  className="min-h-8 text-xs"
                  onClick={() => void updateSavedQualityPref([HIGHEST_QUALITY_TOKEN, ...savedQualityPref.pref.order])}
                >
                  <Icon name="plus" size={12} />
                  {t('downloads.highestAvailable')}
                </Btn>
              )}
            </div>
            <div className="flex flex-wrap justify-between gap-2 pt-1">
              <Btn variant="danger" onClick={() => void updateSavedQualityPref([], 'any')}>
                {t('downloads.resetQualityPref')}
              </Btn>
              <Btn variant="soft" onClick={() => setQualityPrefModalOpen(false)}>
                {t('common.close')}
              </Btn>
            </div>
          </div>
        )}
      </Modal>
      <Modal
        open={!!confirmDeleteEpisode}
        onClose={() => setConfirmDeleteEpisode(undefined)}
        labelledBy="media-delete-download-title"
      >
        <div className="flex items-center justify-between gap-3">
          <h2 id="media-delete-download-title" className="text-lg font-bold">
            {t('downloads.deleteConfirmTitle')}
          </h2>
          <Btn
            variant="ghost"
            className="size-10 px-0"
            onClick={() => setConfirmDeleteEpisode(undefined)}
            aria-label={t('common.close')}
            title={t('common.close')}
          >
            <Icon name="x" size={18} />
          </Btn>
        </div>
        {confirmDeleteEpisode && (
          <>
            <p className="mt-2 text-sm text-muted">
              {t('downloads.deleteConfirmHint', {
                name: formatEpisodeLabel(t, confirmDeleteEpisode, video ? 'episode' : 'chapter'),
                size: formatBytes(
                  downloadsByEpisode.get(confirmDeleteEpisode.id)?.totalBytes
                    ?? downloadsByEpisode.get(confirmDeleteEpisode.id)?.downloadedBytes
                    ?? 0,
                  locale
                )
              })}
            </p>
            <div className="mt-5 flex justify-end gap-2">
              <Btn variant="ghost" onClick={() => setConfirmDeleteEpisode(undefined)}>
                {t('downloads.cancel')}
              </Btn>
              <Btn
                variant="danger"
                onClick={() => {
                  const target = confirmDeleteEpisode
                  setConfirmDeleteEpisode(undefined)
                  void removeDownloadedEpisode(target)
                }}
              >
                {t('downloads.deleteConfirmAction')}
              </Btn>
            </div>
          </>
        )}
      </Modal>
    </div>
  )
}
