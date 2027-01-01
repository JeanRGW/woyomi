import { useEffect, useMemo, useRef, useState } from 'react'
import { fetchRepoIndex, isNewerVersion, type RepoPlugin } from '../provider'
import type { AppRuntime } from '../runtime'
import { createAppFetchProvider } from '../runtime'
import type { MediaType } from '@woyomi/core'
import { useT } from '../i18n'
import { useToast } from '../toast'
import { MEDIA_TYPE_KEY } from '../i18n/messages'
import { Banner, Btn, EmptyState, Page, PageHeader, PluginRowSkeleton, SectionHeading, TextInput } from '../components'
import { Icon } from '../icons'

// No bundled sources and no default repo: users add a plugin repo URL
// themselves. Added repos are persisted via the runtime so they survive restarts.
const DEFAULT_REPOS: string[] = []
const MEDIA_TYPES: MediaType[] = ['manga', 'anime', 'novel', 'movie', 'series']

function PluginIcon({ iconUrl }: { iconUrl?: string }) {
  const [failed, setFailed] = useState(false)
  useEffect(() => setFailed(false), [iconUrl])
  if (iconUrl && !failed) {
    return (
      <img
        className="size-10 shrink-0 rounded-lg object-cover ring-1 ring-white/5"
        src={iconUrl}
        alt=""
        loading="lazy"
        onError={() => setFailed(true)}
      />
    )
  }
  return (
    <div className="grid size-10 shrink-0 place-items-center rounded-lg bg-surface-2 text-muted">
      <Icon name="plugins" size={18} />
    </div>
  )
}

export function StoreView({ runtime }: { runtime: AppRuntime }) {
  const t = useT()
  const { showToast } = useToast()
  const [repos, setRepos] = useState<string[]>(DEFAULT_REPOS)
  const [repoInput, setRepoInput] = useState('')
  const [searchQuery, setSearchQuery] = useState('')
  const [langFilter, setLangFilter] = useState('all')
  const [typeFilter, setTypeFilter] = useState<MediaType | 'all'>('all')
  const [plugins, setPlugins] = useState<RepoPlugin[]>([])
  const [installRevision, setInstallRevision] = useState(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const refreshSeqRef = useRef(0)

  const provider = useMemo(() => createAppFetchProvider(), [])

  useEffect(() => {
    void refresh()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repos])

  useEffect(() => {
    return () => {
      refreshSeqRef.current += 1
    }
  }, [])

  // Hydrate persisted repository URLs once on mount.
  useEffect(() => {
    let mounted = true
    void runtime
      .getPluginRepos()
      .then((r) => {
        if (mounted) setRepos(r)
      })
      .catch(() => undefined)
    return () => {
      mounted = false
    }
  }, [runtime])

  async function refresh() {
    const seq = ++refreshSeqRef.current
    setBusy(true)
    setError('')
    const byId = new Map<string, RepoPlugin>()
    const failures: string[] = []
    for (const repo of repos) {
      const r = repo.trim()
      if (!r) continue
      try {
        const fetched = await fetchRepoIndex(provider, r)
        if (refreshSeqRef.current !== seq) return
        for (const plugin of fetched) {
          const existing = byId.get(plugin.id)
          if (!existing || isNewerVersion(plugin.version, existing.version)) {
            byId.set(plugin.id, plugin)
          }
        }
      } catch (e) {
        if (refreshSeqRef.current !== seq) return
        failures.push(`${r}: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
    if (refreshSeqRef.current !== seq) return
    setPlugins(Array.from(byId.values()))
    if (failures.length > 0) setError(failures.join('; '))
    setBusy(false)
  }

  async function install(p: RepoPlugin) {
    setBusy(true)
    setError('')
    setMessage('')
    try {
      await runtime.installExternal({ id: p.id, version: p.version, url: p.url, sha256: p.sha256, manifestUrl: p.manifestUrl })
      setInstallRevision((rev) => rev + 1)
      setMessage(t('store.installedMessage', { name: p.name, version: p.version }))
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  function persistRepos(next: string[]) {
    setRepos(next)
    void runtime.setPluginRepos(next)
  }

  function addRepo() {
    const v = repoInput.trim().replace(/\/+$/, '')
    setRepoInput('')
    if (!v) return
    persistRepos(repos.includes(v) ? repos : [...repos, v])
  }

  function removeRepo(url: string) {
    persistRepos(repos.filter((x) => x !== url))
  }

  const mediaTypeLabel = (mt: string) => (mt in MEDIA_TYPE_KEY ? t(MEDIA_TYPE_KEY[mt as MediaType]) : mt)

  const updatablePlugins = useMemo(() => {
    void installRevision
    return plugins.filter((p) => {
      const installedVer = runtime.installed.get(p.id)
      return !!installedVer && isNewerVersion(p.version, installedVer)
    })
  }, [plugins, runtime.installed, installRevision])

  async function updateAll() {
    if (updatablePlugins.length === 0 || busy) return
    setBusy(true)
    setError('')
    let updatedCount = 0
    try {
      for (const p of updatablePlugins) {
        await runtime.installExternal({ id: p.id, version: p.version, url: p.url, sha256: p.sha256, manifestUrl: p.manifestUrl })
        updatedCount += 1
      }
      setInstallRevision((rev) => rev + 1)
      showToast(t('store.updatedAllToast', { count: updatedCount }), { tone: 'ok', icon: 'check' })
    } catch (e) {
      if (updatedCount > 0) setInstallRevision((rev) => rev + 1)
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  // Distinct languages available across all fetched plugins, for the filter.
  const availableLangs = Array.from(new Set(plugins.flatMap((p) => p.lang))).sort()

  const visible = useMemo(() => {
    return plugins.filter((p) => {
      const matchesLang = langFilter === 'all' || p.lang.includes(langFilter)
      const matchesType = typeFilter === 'all' || p.mediaTypes.includes(typeFilter)
      const q = searchQuery.trim().toLowerCase()
      const matchesSearch =
        !q ||
        p.name.toLowerCase().includes(q) ||
        p.id.toLowerCase().includes(q) ||
        (p.description ?? '').toLowerCase().includes(q)
      return matchesLang && matchesType && matchesSearch
    })
  }, [plugins, langFilter, typeFilter, searchQuery])

  const langChip = (code: string, active: boolean, label: string) => (
    <button
      key={code}
      type="button"
      aria-pressed={active}
      onClick={() => setLangFilter(active ? 'all' : code)}
      className={`inline-flex min-h-7 cursor-pointer items-center rounded-full border px-2.5 py-0.5 text-[11px] font-semibold transition-colors ${
        active ? 'border-transparent bg-accent text-white' : 'border-line bg-surface text-muted hover:bg-surface-2 hover:text-fg'
      }`}
    >
      {label}
    </button>
  )

  const typeChip = (type: MediaType | 'all', active: boolean, label: string) => (
    <button
      key={type}
      type="button"
      aria-pressed={active}
      onClick={() => setTypeFilter(type)}
      className={`inline-flex min-h-7 cursor-pointer items-center rounded-full border px-2.5 py-0.5 text-[11px] font-semibold capitalize transition-colors ${
        active ? 'border-transparent bg-accent text-white' : 'border-line bg-surface text-muted hover:bg-surface-2 hover:text-fg'
      }`}
    >
      {label}
    </button>
  )

  return (
    <Page>
      <PageHeader title={t('nav.plugins')}>
        <Btn variant="ghost" onClick={refresh} disabled={busy} aria-label={t('common.refresh')} title={t('common.refresh')}>
          <Icon name="refresh" size={16} className={busy ? 'animate-spin' : ''} />
          <span className="hidden sm:inline">{busy ? t('common.refreshing') : t('common.refresh')}</span>
        </Btn>
      </PageHeader>

      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault()
          addRepo()
        }}
      >
        <TextInput
          type="url"
          placeholder={t('store.addRepoPlaceholder')}
          value={repoInput}
          onChange={(e) => setRepoInput(e.target.value)}
        />
        <Btn
          type="submit"
          variant="primary"
          aria-label={t('store.addRepo')}
          title={t('store.addRepo')}
          className="shrink-0"
        >
          <Icon name="plus" size={16} />
          <span className="hidden sm:inline">{t('store.addRepo')}</span>
        </Btn>
      </form>
      <div className="mt-2 flex flex-wrap gap-1.5">
        {repos.map((r) => (
          <span key={r} className="inline-flex max-w-full items-center gap-1 rounded-lg border border-line bg-surface py-0.5 pl-2.5 pr-1 text-[11px] font-medium text-muted">
            <span className="min-w-0 truncate">{r}</span>
            <button
              type="button"
              onClick={() => removeRepo(r)}
              aria-label={t('store.removeRepo', { url: r })}
              className="grid size-6 shrink-0 cursor-pointer place-items-center rounded-md text-faint transition-colors hover:bg-danger-soft hover:text-danger"
            >
              <Icon name="x" size={12} />
            </button>
          </span>
        ))}
      </div>

      {plugins.length > 0 && (
        <div className="relative mt-3">
          <Icon name="search" size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-faint" />
          <TextInput
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder={t('store.searchPlaceholder')}
            className="min-h-9 w-full pl-9 pr-8 text-sm"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              aria-label={t('common.close')}
              className="absolute right-1.5 top-1/2 grid size-7 -translate-y-1/2 cursor-pointer place-items-center rounded-full text-muted hover:bg-surface-3 hover:text-fg"
            >
              <Icon name="clear" size={14} />
            </button>
          )}
        </div>
      )}

      {error && <Banner tone="error">{error}</Banner>}
      {message && <Banner tone="ok">{message}</Banner>}

      <SectionHeading
        title={t('store.available')}
        action={
          updatablePlugins.length > 0 ? (
            <Btn variant="primary" className="min-h-8 px-3 text-xs" onClick={updateAll} disabled={busy}>
              <Icon name="download" size={14} />
              {t('store.updateAll', { count: updatablePlugins.length })}
            </Btn>
          ) : undefined
        }
      />

      {plugins.length > 0 && (
        <div className="mt-2 flex flex-col gap-1.5">
          {availableLangs.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] font-bold uppercase tracking-wider text-muted">{t('store.language')}:</span>
              {langChip('all', langFilter === 'all', t('store.allLanguages'))}
              {availableLangs.map((l) => langChip(l, langFilter === l, l.toUpperCase()))}
            </div>
          )}
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[11px] font-bold uppercase tracking-wider text-muted">{t('store.type')}:</span>
            {typeChip('all', typeFilter === 'all', t('store.allTypes'))}
            {MEDIA_TYPES.map((type) => typeChip(type, typeFilter === type, mediaTypeLabel(type)))}
          </div>
        </div>
      )}

      {plugins.length === 0 ? (
        busy ? (
          <PluginRowSkeleton count={4} />
        ) : (
          <EmptyState icon="plugins" title={t('store.emptyTitle')} hint={t('store.emptyHint')} />
        )
      ) : visible.length === 0 ? (
        <EmptyState icon="search" title={t('store.noMatchesTitle')} hint={t('store.noMatchesHint')} />
      ) : (
        <div className="mt-3 flex flex-col gap-1.5">
          {visible.map((p) => {
            const installedVer = runtime.installed.get(p.id)
            const updateAvailable = !!installedVer && isNewerVersion(p.version, installedVer)
            return (
              <div key={p.id} className="flex items-center gap-2.5 rounded-xl border border-line-soft bg-surface px-2.5 py-2 transition-colors hover:border-line">
                <PluginIcon iconUrl={p.iconUrl} />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-baseline gap-x-1.5">
                    <strong className="truncate text-[13px] font-bold leading-snug">{p.name}</strong>
                    <span className="text-[11px] text-faint">
                      {t('common.version', { version: p.version })}
                      {p.lang.length ? ` · ${p.lang.join(', ')}` : ''}
                    </span>
                  </div>
                  <div className="text-[11px] font-medium capitalize text-muted">
                    {p.mediaTypes.map(mediaTypeLabel).join(', ')}
                    {p.nsfw ? ` · ${t('store.nsfw')}` : ''}
                  </div>
                  {p.description && <div className="mt-0.5 line-clamp-2 text-[11px] leading-snug text-muted">{p.description}</div>}
                </div>
                {installedVer ? (
                  <Btn variant="outline" disabled={!updateAvailable || busy} className="ml-auto min-h-8 shrink-0 px-2.5 text-xs" onClick={() => install(p)}>
                    {!updateAvailable ? (
                      <>
                        <Icon name="check" size={14} />
                        {t('store.installed')}
                      </>
                    ) : (
                      t('store.update', { version: p.version })
                    )}
                  </Btn>
                ) : (
                  <Btn variant="primary" onClick={() => install(p)} disabled={busy} className="ml-auto min-h-8 shrink-0 px-2.5 text-xs">
                    <Icon name="download" size={14} />
                    {t('store.install')}
                  </Btn>
                )}
              </div>
            )
          })}
        </div>
      )}

      <p className="mt-6 text-center text-[11px] leading-relaxed text-faint">
        {t('store.disclaimer')}
      </p>
    </Page>
  )
}
