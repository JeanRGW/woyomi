import { useCallback, useEffect, useRef, useState } from 'react'
import { getRuntime, isTauri, type AppRuntime } from './runtime'
import { currentHistoryDepth, historyStateWithDepth } from './router-history'
import { BrowseView } from './views/BrowseView'
import { HistoryView } from './views/HistoryView'
import { LibraryView } from './views/LibraryView'
import { MediaView } from './views/MediaView'
import { ReaderView } from './views/ReaderView'
import { PlayerView } from './views/PlayerView'
import { StoreView } from './views/StoreView'
import { SettingsView } from './views/SettingsView'
import { PluginSettingsView } from './views/PluginSettingsView'
import { DownloadsView } from './views/DownloadsView'
import { useSetLocale, useT } from './i18n'
import { messages, type MessageKey } from './i18n/messages'
import { Icon, type IconName } from './icons'
import logoUrl from './assets/woyomi-logo-horizontal-reverse.svg'

export type Route =
  | { name: 'browse' }
  | { name: 'library'; filter?: 'downloaded' }
  | { name: 'history' }
  | { name: 'downloads' }
  | { name: 'media'; sourceId: string; mediaId: string }
  | { name: 'reader'; sourceId: string; mediaId: string; episodeId: string }
  | { name: 'player'; sourceId: string; mediaId: string; episodeId: string }
  | { name: 'store' }
  | { name: 'settings' }
  | { name: 'plugin-settings' }

function safeDecodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

export function parseHash(hash: string): Route {
  const [path, ...rest] = hash.replace(/^#\/?/, '').split('/')
  switch (path) {
    case 'media':
      return {
        name: 'media',
        sourceId: safeDecodeSegment(rest[0] ?? ''),
        mediaId: rest.slice(1).map(safeDecodeSegment).join('/')
      }
    case 'reader':
      return {
        name: 'reader',
        sourceId: safeDecodeSegment(rest[0] ?? ''),
        mediaId: safeDecodeSegment(rest[1] ?? ''),
        episodeId: rest.slice(2).map(safeDecodeSegment).join('/')
      }
    case 'player':
      return {
        name: 'player',
        sourceId: safeDecodeSegment(rest[0] ?? ''),
        mediaId: safeDecodeSegment(rest[1] ?? ''),
        episodeId: rest.slice(2).map(safeDecodeSegment).join('/')
      }
    case 'store':
      return { name: 'store' }
    case 'downloads':
      return { name: 'downloads' }
    case 'settings':
      return rest[0] === 'plugins' ? { name: 'plugin-settings' } : { name: 'settings' }
    case 'history':
      return { name: 'history' }
    case 'browse':
      return { name: 'browse' }
    case 'library':
      return rest[0] === 'downloaded' ? { name: 'library', filter: 'downloaded' } : { name: 'library' }
    default:
      return { name: 'library' }
  }
}

export function navigate(route: Route, opts?: { replace?: boolean }): void {
  const path =
    route.name === 'browse'
      ? '#/browse'
      : route.name === 'library'
        ? route.filter === 'downloaded'
          ? '#/library/downloaded'
          : '#/library'
        : route.name === 'history'
          ? '#/history'
          : route.name === 'downloads'
            ? '#/downloads'
            : route.name === 'store'
              ? '#/store'
              : route.name === 'settings'
                ? '#/settings'
                : route.name === 'plugin-settings'
                  ? '#/settings/plugins'
                  : `#/${route.name}/${encodeURIComponent(route.sourceId)}/${encodeURIComponent(route.mediaId)}${
                      route.name === 'reader' || route.name === 'player' ? `/${encodeURIComponent(route.episodeId)}` : ''
                    }`
  const url = `${window.location.pathname}${window.location.search}${path}`
  if (opts?.replace) {
    history.replaceState(historyStateWithDepth(currentHistoryDepth()), '', url)
    // replaceState doesn't fire hashchange; notify the router manually
    window.dispatchEvent(new HashChangeEvent('hashchange'))
  } else if (window.location.hash !== path) {
    history.pushState(historyStateWithDepth(currentHistoryDepth() + 1), '', url)
    // pushState doesn't fire hashchange; notify the router manually
    window.dispatchEvent(new HashChangeEvent('hashchange'))
  }
}

const tabs: Array<{ route: Route; labelKey: MessageKey; icon: IconName }> = [
  { route: { name: 'browse' }, labelKey: 'nav.browse', icon: 'browse' },
  { route: { name: 'library' }, labelKey: 'nav.library', icon: 'library' },
  { route: { name: 'history' }, labelKey: 'nav.history', icon: 'history' },
  { route: { name: 'store' }, labelKey: 'nav.plugins', icon: 'plugins' },
  { route: { name: 'settings' }, labelKey: 'nav.settings', icon: 'settings' }
]

function isActive(route: Route, tab: Route): boolean {
  if (tab.name === 'settings') return route.name === 'settings' || route.name === 'plugin-settings'
  return route.name === tab.name
}

export function App() {
  const t = useT()
  const setLocale = useSetLocale()
  const [runtime, setRuntime] = useState<AppRuntime | null>(null)
  const [initError, setInitError] = useState<string | null>(null)
  const [route, setRoute] = useState<Route>(parseHash(window.location.hash))
  const mainRef = useRef<HTMLElement>(null)

  const loadRuntime = useCallback(() => {
    setInitError(null)
    getRuntime().then(
      (value) => setRuntime(value),
      (error: unknown) => setInitError(error instanceof Error ? error.message : String(error))
    )
  }, [])

  useEffect(() => {
    loadRuntime()
  }, [loadRuntime])

  // Re-apply a stored language once the runtime (and its prefs) is available.
  useEffect(() => {
    if (!runtime) return
    let cancelled = false
    runtime
      .getLocale()
      .then((locale) => {
        if (!cancelled && locale && locale in messages) setLocale(locale)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [runtime, setLocale])

  useEffect(() => {
    const onHash = () => setRoute(parseHash(window.location.hash))
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])

  useEffect(() => {
    if (mainRef.current) mainRef.current.scrollTop = 0
  }, [route])

  if (!runtime) {
    return (
      <div className="grid h-full place-items-center bg-ink">
        <div className="flex flex-col items-center gap-3">
          <img src={logoUrl} alt="woyomi" className="h-10" />
          {initError === null ? (
            <p className="text-sm text-muted">{t('common.loadingEngine')}</p>
          ) : (
            <>
              <p className="text-sm text-muted">{t('common.errorTitle')}</p>
              <p className="max-w-sm text-xs text-muted">{initError}</p>
              <button type="button" onClick={loadRuntime} className="rounded-lg bg-surface px-4 py-2 text-sm">
                {t('common.retry')}
              </button>
            </>
          )}
        </div>
      </div>
    )
  }

  const bare = route.name === 'media' || route.name === 'reader' || route.name === 'player'

  return (
    <div className="flex h-full bg-ink text-fg">
      {!bare && (
        <aside className="hidden w-60 shrink-0 flex-col border-r border-line-soft bg-surface/30 md:flex">
          <div className="flex items-center px-5 pb-6 pt-6">
            <img src={logoUrl} alt="woyomi" className="h-7" />
          </div>
          <nav aria-label={t('nav.main')} className="flex flex-col gap-1 px-3">
            {tabs.map((tab) => {
              const active = isActive(route, tab.route)
              return (
                <button
                  key={tab.labelKey}
                  type="button"
                  aria-current={active ? 'page' : undefined}
                  onClick={() => navigate(tab.route)}
                  className={`group flex items-center gap-3 rounded-xl px-3 py-2.5 text-left text-sm font-semibold transition-colors ${
                    active ? 'bg-accent-soft text-accent' : 'text-muted hover:bg-surface-2 hover:text-fg'
                  }`}
                >
                  <Icon name={tab.icon} size={19} />
                  {t(tab.labelKey)}
                </button>
              )
            })}
          </nav>
          {isTauri() && (
            <div className="mt-auto px-5 pb-[calc(1.25rem+var(--sab))]">
              <span className="inline-flex items-center gap-1.5 rounded-full border border-line px-2.5 py-1 text-[10px] font-bold uppercase tracking-wider text-muted">
                <span className="size-1.5 rounded-full bg-ok" />
                {t('common.native')}
              </span>
            </div>
          )}
        </aside>
      )}

      <main ref={mainRef} className={`min-w-0 flex-1 overflow-y-auto ${bare ? 'pb-[var(--sab)]' : 'pb-[calc(68px+var(--sab))] md:pb-[var(--sab)]'}`}>
        <Content route={route} runtime={runtime} />
      </main>

      {!bare && (
        <nav
          aria-label={t('nav.main')}
          className="fixed inset-x-0 bottom-0 z-40 border-t border-line-soft bg-surface/85 backdrop-blur-md md:hidden"
          style={{ paddingBottom: 'var(--sab)', paddingLeft: 'var(--sal)', paddingRight: 'var(--sar)' }}
        >
          <div className="grid grid-cols-5">
            {tabs.map((tab) => {
              const active = isActive(route, tab.route)
              return (
                <button
                  key={tab.labelKey}
                  type="button"
                  aria-current={active ? 'page' : undefined}
                  onClick={() => navigate(tab.route)}
                  className={`flex min-w-0 flex-col items-center gap-1 px-1 py-2 text-[10px] font-bold transition-colors ${
                    active ? 'text-accent' : 'text-muted'
                  }`}
                >
                  <Icon name={tab.icon} size={21} />
                  <span className="max-w-full truncate">{t(tab.labelKey)}</span>
                </button>
              )
            })}
          </div>
        </nav>
      )}
    </div>
  )
}

function Content({ route, runtime }: { route: Route; runtime: AppRuntime }) {
  switch (route.name) {
    case 'browse':
      return <BrowseView runtime={runtime} />
    case 'history':
      return <HistoryView runtime={runtime} />
    case 'library':
      return <LibraryView runtime={runtime} initialFilter={route.filter} />
    case 'downloads':
      return <DownloadsView runtime={runtime} />
    case 'media':
      return <MediaView runtime={runtime} sourceId={route.sourceId} mediaId={route.mediaId} />
    case 'reader':
      return <ReaderView runtime={runtime} sourceId={route.sourceId} mediaId={route.mediaId} episodeId={route.episodeId} />
    case 'player':
      return <PlayerView runtime={runtime} sourceId={route.sourceId} mediaId={route.mediaId} episodeId={route.episodeId} />
    case 'store':
      return <StoreView runtime={runtime} />
    case 'settings':
      return <SettingsView runtime={runtime} />
    case 'plugin-settings':
      return <PluginSettingsView runtime={runtime} />
  }
}
