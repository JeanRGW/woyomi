import {
  API_VERSION,
  Engine,
  FetchResultSchema,
  IndexedDbStore,
  PluginRegistry,
  TTLCache,
  loadPluginSandbox,
  sha256Hex,
  validateManifest,
  type FetchFn,
  type FetchInit,
  type FetchResult,
  type Episode,
  type LibraryStore,
  type MediaPageCache,
  type Media,
  type PluginRegistration,
  type PluginSandbox,
  type PluginStore,
  type PluginStoredBundle,
  type PreferencesApi,
  type SandboxCtx,
  type SandboxTransport
} from '@woyomi/core'
import { createTimeoutSignal } from './compat'
import { DownloadManager } from './downloads'
import { SqliteStore } from './sqlite-store'
import { annotateFetchError, isNetworkError, scrapeRequest, shouldProxy, streamProxyUrl, type ScrapeConfig } from './scrape'
import { makeSyncingStore, startAutoSync, type SyncConfig } from './sync'
import type { LocaleId } from './i18n/messages'

/** Tauri command bridge — resolves only when running inside the native shell. */
declare global {
  interface Window {
    __TAURI_INTERNALS__?: {
      invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
    }
    __media_plugin_register?: (r: PluginRegistration) => void
  }
}

export function isTauri(): boolean {
  return typeof window !== 'undefined' && !!window.__TAURI_INTERNALS__
}

/**
 * Base URL of the localhost media-stream proxy (native shell). Populated once
 * during initRuntime(); the Rust side caches the ephemeral port for the
 * process lifetime, so resolving it at startup keeps proxiedHref synchronous.
 */
let nativeStreamBase = ''

/**
 * Resolve a media URL that needs custom headers (e.g. a hotlink-protection
 * Referer) through the native localhost stream proxy or the web /api/stream
 * proxy. Header-free URLs pass through untouched. Web mode without a proxy
 * configured falls back to the raw URL — a browser <img> can't send headers,
 * so header-gated images simply degrade to today's behavior.
 */
export function proxiedHref(url: string | undefined, headers?: Record<string, string>): string | undefined {
  if (!url) return undefined
  if (!headers || Object.keys(headers).length === 0) return url
  if (!isTauri()) {
    const cfg = getScrapeConfig()
    return cfg.url ? streamProxyUrl(cfg, { url, headers }) : url
  }
  // nativeStreamBase is populated once by initRuntime(); if it's still unset,
  // fall back to the raw URL rather than emitting a broken relative URL.
  if (!nativeStreamBase) return url
  return `${nativeStreamBase}/stream?url=${encodeURIComponent(url)}&headers=${encodeURIComponent(JSON.stringify(headers))}`
}

/** Resolve an image (cover/page) URL, applying source-declared headers. */
export function imageSrc(url: string | undefined, headers?: Record<string, string>): string | undefined {
  return proxiedHref(url, headers)
}

/**
 * Resolve the URL the <video> should load. Streams with custom headers (e.g.
 * a Referer) can't be played directly, so in the native shell we
 * route them through the localhost stream proxy, which applies the headers
 * and forwards Range for seeking. Header-free streams play directly.
 * Web mode: routes through the self-hosted /api/scrape proxy when one is
 * configured (no CORS limits), else direct fetch — which works only for
 * CORS-enabled APIs. Header-gated streams (e.g. Referer MP4s) are routed
 * through the same server's /api/stream endpoint.
 */
export function playableStreamUrl(stream: { url: string; headers?: Record<string, string> }): Promise<string> {
  return Promise.resolve(proxiedHref(stream.url, stream.headers) ?? stream.url)
}

const MULTI_PART_SLDS = new Set(['ac', 'co', 'com', 'edu', 'gob', 'gov', 'mil', 'net', 'nom', 'org'])

function registrableSiteKey(hostname: string): string | undefined {
  const host = hostname.toLowerCase().replace(/\.+$/, '')
  if (!host || /^(\d+\.){3}\d+$/.test(host) || host.includes(':')) return undefined
  const parts = host.split('.')
  if (parts.length < 2) return undefined
  const tld = parts[parts.length - 1] ?? ''
  const sld = parts[parts.length - 2] ?? ''
  if (parts.length >= 3 && tld.length === 2 && MULTI_PART_SLDS.has(sld)) {
    return parts.slice(-3).join('.')
  }
  return parts.slice(-2).join('.')
}

/**
 * True when two HTTP(S) URLs belong to the same origin OR same registrable site
 * (e.g. `api.example.com` and `cdn1.example.com`, or `a.site.co.uk` and
 * `b.site.co.uk`). Keeps multi-CDN segment hosts routed through the proxy
 * while never leaking headers to unrelated origins.
 */
export function isSameSiteUrl(candidate: URL, reference: URL): boolean {
  if (candidate.origin === reference.origin) return true
  const siteA = registrableSiteKey(candidate.hostname)
  const siteB = registrableSiteKey(reference.hostname)
  return siteA !== undefined && siteA === siteB
}

function unescapeXmlAttr(value: string): string {
  return value
    .replaceAll('&amp;', '&')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
}

/**
 * Rewrite a DASH manifest's segment templates and `<BaseURL>` elements so each
 * segment request rides the same stream proxy as the manifest itself.
 *
 * Handles both root-relative (`/i/...`), directory-relative (`seg_$Number$.m4s`),
 * and same-site absolute URLs. `$` variables are preserved verbatim and XML `&`
 * separators are properly unescaped/re-escaped as `&amp;`.
 */
export function rewriteDashManifest(manifest: string, realManifestUrl: string, proxiedManifestUrl: string): string {
  if (!manifest || proxiedManifestUrl === realManifestUrl) return manifest
  const queryIndex = proxiedManifestUrl.indexOf('?')
  if (queryIndex < 0) return manifest
  const base = proxiedManifestUrl.slice(0, queryIndex)
  const params = new URLSearchParams(proxiedManifestUrl.slice(queryIndex + 1))
  if (!params.has('url')) return manifest
  const headersParam = params.get('headers') ?? '{}'
  const token = params.get('token')
  let reference: URL
  try {
    reference = new URL(realManifestUrl)
  } catch {
    return manifest
  }

  const wrap = (rawTemplate: string): string | undefined => {
    const unescaped = unescapeXmlAttr(rawTemplate)
    // Skip non-http schemes (data:, urn:, etc.)
    if (/^[a-z][a-z0-9+.-]*:/i.test(unescaped) && !/^https?:/i.test(unescaped)) return undefined
    let resolved: URL
    try {
      resolved = new URL(unescaped, reference)
    } catch {
      return undefined
    }
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return undefined
    if (!isSameSiteUrl(resolved, reference)) return undefined

    // Preserve DASH `$Var$` template tokens verbatim (URL constructor leaves
    // `$` unencoded in path/query, and we restore any `%24` after encoding).
    const absolute = resolved.toString().replaceAll('%24', '$')
    const next = new URLSearchParams()
    next.set('url', absolute)
    next.set('headers', headersParam)
    if (token) next.set('token', token)
    return `${base}?${next.toString().replaceAll('%24', '$').replaceAll('&', '&amp;')}`
  }

  let rewritten = manifest.replace(/(media|initialization)="([^"]+)"/g, (match, attr: string, template: string) => {
    const wrapped = wrap(template)
    return wrapped ? `${attr}="${wrapped}"` : match
  })
  rewritten = rewritten.replace(/<BaseURL>([^<]+)<\/BaseURL>/g, (match, inner: string) => {
    const trimmed = inner.trim()
    const wrapped = wrap(trimmed)
    return wrapped ? `<BaseURL>${wrapped}</BaseURL>` : match
  })
  return rewritten
}

/**
 * Rewrite an HLS playlist fetched through the app's stream proxy so every URI
 * it references (variant playlists, media segments, `EXT-X-MAP` init sections)
 * rides the same proxy.
 *
 * Relative URIs and same-site subdomain URIs are wrapped; unrelated third-party
 * origins and non-http schemes (`data:`, `skd:`) are kept untouched.
 */
export function rewriteHlsPlaylist(playlist: string, proxiedPlaylistUrl: string): string {
  if (!playlist) return playlist
  const queryIndex = proxiedPlaylistUrl.indexOf('?')
  if (queryIndex < 0) return playlist
  const base = proxiedPlaylistUrl.slice(0, queryIndex)
  const params = new URLSearchParams(proxiedPlaylistUrl.slice(queryIndex + 1))
  const target = params.get('url')
  if (!target) return playlist
  const headersParam = params.get('headers') ?? '{}'
  const token = params.get('token')
  let reference: URL
  try {
    reference = new URL(target)
  } catch {
    return playlist
  }
  let basePath = ''
  try {
    basePath = new URL(proxiedPlaylistUrl, 'http://localhost').pathname
  } catch {
    basePath = ''
  }
  const isAlreadyProxied = (uri: string): boolean => {
    if (uri.startsWith(`${base}?`)) return true
    if (basePath && uri.startsWith(`${basePath}?`)) return true
    return /^\/t\/[^/]+\/stream\?/.test(uri) || /^\/api\/stream\?/.test(uri)
  }
  const wrap = (uri: string): string => {
    if (isAlreadyProxied(uri)) return uri
    let absolute = uri
    if (!/^[a-z][a-z0-9+.-]*:/i.test(uri)) {
      try {
        absolute = new URL(uri, target).toString()
      } catch {
        return uri
      }
    }
    if (!/^https?:\/\//i.test(absolute)) return uri
    try {
      if (!isSameSiteUrl(new URL(absolute), reference)) return uri
    } catch {
      return uri
    }
    const next = new URLSearchParams()
    next.set('url', absolute)
    next.set('headers', headersParam)
    if (token) next.set('token', token)
    return `${base}?${next.toString()}`
  }
  return playlist
    .split('\n')
    .map((line) => {
      const trimmed = line.trim()
      if (!trimmed) return line
      if (trimmed.startsWith('#')) {
        // URI attributes (EXT-X-MAP, EXT-X-KEY, EXT-X-MEDIA, ...)
        return line.replace(/URI="([^"]*)"/g, (match, uri: string) => (uri ? `URI="${wrap(uri)}"` : match))
      }
      return wrap(trimmed)
    })
    .join('\n')
}

/** Upper bound on an installable plugin bundle, to keep installs sane. */
const MAX_PLUGIN_BYTES = 5 * 1024 * 1024
/** Cap browser-mode fetch responses to match native Rust `FETCH_MAX_BODY_BYTES`. */
const BROWSER_FETCH_MAX_BYTES = 12 * 1024 * 1024

/** Proxy config for the web build; empty url = proxy disabled (direct fetch). */
let scrapeConfig: ScrapeConfig = { url: '', token: '' }

export function setScrapeConfig(config: ScrapeConfig): void {
  scrapeConfig = config
}

export function getScrapeConfig(): ScrapeConfig {
  return scrapeConfig
}

async function readBoundedText(res: Response, maxBytes: number): Promise<string> {
  const declared = Number(res.headers.get('content-length') ?? '0')
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error(`response body exceeds ${maxBytes} bytes`)
  }
  if (!res.body) return await res.text()
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let size = 0
  let text = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return text + decoder.decode()
      size += value.byteLength
      if (size > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw new Error(`response body exceeds ${maxBytes} bytes`)
      }
      text += decoder.decode(value, { stream: true })
    }
  } finally {
    reader.releaseLock()
  }
}

/**
 * The FetchProvider. Native Tauri: routes to Rust `fetch_url` (reqwest, no
 * CORS). Plain browser (dev / web build): routes through the scrape proxy when
 * one is configured (self-hosted, no CORS limits), else direct fetch.
 *
 * Untrusted plugin calls NEVER set `allowPrivate`; only trusted app-level
 * fetches (`createAppFetchProvider`, used for user-configured plugin repos) opt
 * in so self-hosted LAN repos work while plugins remain SSRF-blocked.
 */
export function createFetchProvider(opts?: { allowPrivate?: boolean }): FetchFn {
  const allowPrivate = opts?.allowPrivate === true
  const invoke = window.__TAURI_INTERNALS__?.invoke
  if (invoke) {
    return async (url: string, init?: FetchInit): Promise<FetchResult> => {
      const raw: unknown = await invoke('fetch_url', {
        args: {
          url,
          method: init?.method ?? 'GET',
          headers: init?.headers ?? {},
          body: init?.body,
          dom: init?.mode === 'dom',
          waitFor: init?.waitFor,
          redirect: init?.redirect,
          allowPrivate
        }
      })
      // The Rust error string and response shape both cross an untyped IPC
      // boundary; validate before trusting it.
      const parsed = FetchResultSchema.safeParse(raw)
      if (!parsed.success) throw new Error(typeof raw === 'string' ? raw : 'fetch_url returned an invalid response')
      return parsed.data
    }
  }

  return async (url: string, init?: FetchInit): Promise<FetchResult> => {
    let parsedUrl: URL
    try {
      parsedUrl = new URL(url)
    } catch {
      throw new Error(`invalid url: ${url}`)
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new Error('url must use http or https')
    }

    const timeout = createTimeoutSignal(15_000)
    try {
      if (init?.mode === 'dom') {
        throw new Error("mode:'dom' requires the native app")
      }
      if (shouldProxy(scrapeConfig, url)) return await scrapeRequest(scrapeConfig, url, init)
      const res = await fetch(url, {
        method: init?.method ?? 'GET',
        headers: init?.headers,
        body: init?.body,
        ...(init?.redirect ? { redirect: init.redirect } : {}),
        signal: timeout.signal
      })
      const body = await readBoundedText(res, BROWSER_FETCH_MAX_BYTES)
      const headers: Record<string, string> = {}
      res.headers.forEach((v, k) => (headers[k] = v))
      return { status: res.status, headers, body }
    } catch (e) {
      // Surface a hint about the proxy on NETWORK failures (fetch rejected:
      // CORS/DNS/unreachable). A non-2xx response from the proxy or the
      // target carries its own message and must not be re-annotated.
      if (isNetworkError(e)) throw annotateFetchError(scrapeConfig, e)
      throw e
    } finally {
      timeout.cleanup()
    }
  }
}

/** Trusted app-level fetch for user-configured plugin repos (allows LAN/self-hosted hosts). */
export function createAppFetchProvider(): FetchFn {
  return createFetchProvider({ allowPrivate: true })
}

export interface AppRuntime {
  engine: Engine
  registry: PluginRegistry
  store: LibraryStore
  plugins: PluginStore
  downloads?: DownloadManager
  /** Local snapshot cache for offline media pages; deliberately excluded from sync. */
  mediaCache: MediaPageCache
  /** Save an offline page only for a library or download-backed title. */
  cacheMediaPage(media: Media, episodes: Episode[]): Promise<void>
  /** Remove an unreferenced page snapshot and its native cover. */
  cleanupMediaPage(mediaId: string): Promise<void>
  installed: Map<string, string> // pluginId -> version
  setInstalled(pluginId: string, version: string): void
  uninstall(pluginId: string): Promise<void>
  /** Persist a per-source enable/disable toggle for a plugin. */
  setSourceEnabled(pluginId: string, sourceId: string, enabled: boolean): Promise<void>
  /** Persist a whole-plugin enable/disable toggle. */
  setPluginEnabled(pluginId: string, enabled: boolean): Promise<void>
  /** Source ids pinned to the Home landing; empty = nothing pinned (hint shown). */
  getLandingSources(): Promise<string[]>
  setLandingSources(ids: string[]): Promise<void>
  /** Custom plugin repo URLs the user added in the store, persisted across restarts. */
  getPluginRepos(): Promise<string[]>
  setPluginRepos(repos: string[]): Promise<void>
  /** Web-mode scrape proxy config. */
  getScrapeConfig(): Promise<ScrapeConfig>
  setScrapeConfig(config: ScrapeConfig): Promise<void>
  /** Server library-sync config. */
  getSyncConfig(): Promise<SyncConfig>
  setSyncConfig(config: SyncConfig): Promise<void>
  /** Auto-sync toggle (default on); sets whether writes/start sync automatically. */
  getAutoSyncEnabled(): Promise<boolean>
  setAutoSyncEnabled(enabled: boolean): Promise<void>
  /** Persisted UI language override; undefined = auto-detect from the OS/browser. */
  getLocale(): Promise<LocaleId | undefined>
  setLocale(locale: LocaleId): Promise<void>
  /**
   * Download + verify + load an external plugin bundle.
   * Throws on sha256 mismatch, invalid manifest, or apiVersion mismatch.
   */
  installExternal(plugin: { id: string; version: string; url: string; sha256: string; manifestUrl?: string }): Promise<void>
}

let runtimePromise: Promise<AppRuntime> | undefined

export function getRuntime(): Promise<AppRuntime> {
  if (!runtimePromise) {
    runtimePromise = initRuntime().catch((error: unknown) => {
      // Never cache a failed init: callers surface the error and can retry.
      runtimePromise = undefined
      throw error
    })
  }
  return runtimePromise
}

async function initRuntime(): Promise<AppRuntime> {
  const native = isTauri()
  if (native) {
    // The Rust stream proxy port is constant per process (OnceLock), so
    // resolve it once here to keep proxiedHref()/imageSrc() synchronous.
    try {
      const base: unknown = await window.__TAURI_INTERNALS__!.invoke('stream_proxy_base')
      nativeStreamBase = typeof base === 'string' ? base : ''
    } catch (error) {
      nativeStreamBase = ''
      console.warn('stream proxy unavailable; header-gated media will use raw URLs:', error)
    }
  }
  let store: LibraryStore
  let plugins: PluginStore
  let prefs: PreferencesApi
  let sqlite: SqliteStore | undefined
  let mediaCache: MediaPageCache

  if (native) {
    sqlite = new SqliteStore()
    store = sqlite
    plugins = sqlite.pluginStore()
    prefs = sqlite.preferencesApi()
    mediaCache = sqlite.mediaPageCache()
  } else {
    const idb = new IndexedDbStore()
    store = idb
    plugins = idb.pluginStore()
    prefs = idb.preferencesApi()
    mediaCache = idb.mediaPageCache()
  }

  // Web-mode proxy config: empty url = direct fetch. Read before the engine
  // is built so createFetchProvider() routes consistently everywhere.
  setScrapeConfig({
    url: (await prefs.get<string>('__app', 'scrape.url')) ?? '',
    token: (await prefs.get<string>('__app', 'scrape.token')) ?? ''
  })

  const autoSyncEnabled = async (): Promise<boolean> => (await prefs.get<boolean>('__app', 'autoSync.enabled')) ?? true
  const syncConfig = async (): Promise<SyncConfig> => ({
    server: (await prefs.get<string>('__app', 'sync.server')) ?? '',
    user: (await prefs.get<string>('__app', 'sync.user')) ?? '',
    token: (await prefs.get<string>('__app', 'sync.token')) ?? ''
  })
  const autoSync = startAutoSync({ getConfig: syncConfig, getStore: () => store, isEnabled: autoSyncEnabled })
  store = makeSyncingStore(store, autoSync.markDirty)

  const sandboxes = new Map<string, PluginSandbox>()
  const pluginLocks = new Map<string, Promise<unknown>>()

  function withPluginLock<T>(pluginId: string, fn: () => Promise<T>): Promise<T> {
    const prev = pluginLocks.get(pluginId) ?? Promise.resolve()
    const next = prev.then(fn, fn)
    const tail = next.then(
      () => undefined,
      () => undefined
    )
    pluginLocks.set(pluginId, tail)
    void tail.finally(() => {
      if (pluginLocks.get(pluginId) === tail) pluginLocks.delete(pluginId)
    })
    return next
  }

  try {
    let installed = new Map<string, string>()
    /** Replace (never mutate) the map so React consumers see a new identity on change. */
    function replaceInstalled(mutate: (map: Map<string, string>) => void): void {
      const next = new Map(installed)
      mutate(next)
      installed = next
    }
    const cache = new TTLCache()

    const engine = new Engine({
      fetch: createFetchProvider({ allowPrivate: false }),
      cache,
      sourceThrottleMs: 300,
      sourcePrefs: prefs,
      canSearch: (id) => registry.sources().some((s) => s.id === id)
    })
    const registry = new PluginRegistry()

    /** Context handed to the sandbox: fetch routes through the engine's throttle+timeout. */
    function sandboxCtx(): SandboxCtx {
      return {
        fetch: (sourceId, url, init) => engine.getSourceFetch(sourceId)(url, init),
        cache: {
          get: (key) => Promise.resolve(cache.get(key)),
          set: (key, value, ttlMs) => Promise.resolve(cache.set(key, value, ttlMs))
        },
        prefs
      }
    }

    function createSandboxTransport(): SandboxTransport {
      const worker = new Worker(new URL('./plugin-worker.ts', import.meta.url), { type: 'module' })
      return {
        post: (msg) => worker.postMessage(msg),
        onMessage: (cb) => {
          worker.onmessage = (ev) => cb(ev.data)
        },
        onError: (cb) => {
          worker.onerror = (ev) => {
            ev.preventDefault()
            cb(new Error(ev.message || 'plugin worker error'))
            return true
          }
          worker.onmessageerror = () => {
            cb(new Error('plugin worker message deserialization error'))
          }
        },
        terminate: () => worker.terminate()
      }
    }

    function createSandbox(code: string): Promise<PluginSandbox> {
      return loadPluginSandbox({ code, ctx: sandboxCtx(), createTransport: createSandboxTransport })
    }

    function registerPlugin(sandbox: PluginSandbox, origin: 'bundled' | 'external'): void {
      const registration: PluginRegistration = { manifest: sandbox.manifest, sources: sandbox.sources }
      if (origin === 'bundled') registry.registerBundled(registration)
      else registry.registerExternal(registration)
      for (const source of sandbox.sources) engine.registerSource(source, sandbox.manifest.id)
      sandboxes.set(sandbox.manifest.id, sandbox)
    }

    async function applyPersistedPluginToggles(pluginId: string): Promise<void> {
      const entry = registry.list().find((p) => p.registration.manifest.id === pluginId)
      if (!entry) return
      const disabled = await prefs.get<string[]>(pluginId, 'sources.disabled')
      if (disabled) {
        for (const source of entry.registration.sources) {
          registry.setSourceEnabled(source.id, !disabled.includes(source.id))
        }
      }
      const enabled = await prefs.get<boolean>(pluginId, 'plugin.enabled')
      if (enabled === false) registry.setEnabled(pluginId, false)
    }

    async function loadInstalled(plugin: PluginStoredBundle): Promise<void> {
      let sandbox: PluginSandbox | undefined
      try {
        if (plugin.code.length > MAX_PLUGIN_BYTES) throw new Error('stored plugin bundle too large')
        const actualSha = await sha256Hex(plugin.code)
        if (actualSha !== plugin.sha256.toLowerCase()) {
          throw new Error('stored plugin sha256 mismatch')
        }
        sandbox = await createSandbox(plugin.code)
        if (sandbox.manifest.id !== plugin.id) {
          sandbox.terminate()
          return
        }
        registerPlugin(sandbox, 'external')
        replaceInstalled((m) => m.set(plugin.id, sandbox!.manifest.version))
      } catch (e) {
        sandbox?.terminate()
        // A plugin whose code no longer matches its stored manifest is dropped
        // rather than blocking app boot.
        console.warn(`dropping stored plugin ${plugin.id}:`, e)
      }
    }

    // Rehydrate externally-installed plugins concurrently to keep startup fast
    // even on low-end mobile devices.
    const storedPlugins = await plugins.list()
    await Promise.all(storedPlugins.map((plugin) => loadInstalled(plugin)))

    for (const plugin of registry.list()) {
      await applyPersistedPluginToggles(plugin.registration.manifest.id)
    }

    async function setSourceEnabled(pluginId: string, sourceId: string, enabled: boolean): Promise<void> {
      registry.setSourceEnabled(sourceId, enabled)
      const disabled = (await prefs.get<string[]>(pluginId, 'sources.disabled')) ?? []
      const next = enabled ? disabled.filter((s) => s !== sourceId) : [...new Set([...disabled, sourceId])]
      await prefs.set(pluginId, 'sources.disabled', next)
    }

    async function setPluginEnabled(pluginId: string, enabled: boolean): Promise<void> {
      registry.setEnabled(pluginId, enabled)
      await prefs.set(pluginId, 'plugin.enabled', enabled)
    }

    const downloads = sqlite
      ? new DownloadManager(engine, sqlite.downloadStore(), (cmd, args) => window.__TAURI_INTERNALS__!.invoke(cmd, args))
      : undefined
    await downloads?.initialize()

    async function cacheMediaPage(media: Media, episodes: Episode[]): Promise<void> {
      const hasLibraryEntry = !!(await store.get(media.id))
      const hasDownloads = !!downloads && (await downloads.list()).some((record) => record.media.id === media.id)
      if (!hasLibraryEntry && !hasDownloads) return

      const coverHash = media.coverUrl ? await sha256Hex(media.coverUrl) : undefined
      const previous = await mediaCache.get(media.id)
      await mediaCache.save(media.id, { media, episodes, coverHash })
      if (previous?.coverHash && previous.coverHash !== coverHash && native) {
        void removeCachedCoverIfUnreferenced(previous.coverHash)
      }
      if (media.coverUrl && native) {
        void window.__TAURI_INTERNALS__!.invoke('cache_cover_image', {
          args: { url: media.coverUrl, headers: media.coverHeaders ?? {} }
        }).catch(() => {})
      }
    }

    async function cleanupMediaPage(mediaId: string): Promise<void> {
      const hasLibraryEntry = !!(await store.get(mediaId))
      const hasDownloads = !!downloads && (await downloads.list()).some((record) => record.media.id === mediaId)
      if (hasLibraryEntry || hasDownloads) return

      const page = await mediaCache.get(mediaId)
      await mediaCache.remove(mediaId)
      if (page?.coverHash && native) {
        void removeCachedCoverIfUnreferenced(page.coverHash)
      }
    }

    async function removeCachedCoverIfUnreferenced(fileHash: string): Promise<void> {
      const stillReferenced = (await mediaCache.list()).some((page) => page.coverHash === fileHash)
      if (stillReferenced) return
      await removeCachedCover(fileHash).catch(() => {})
    }

    async function removeCachedCover(fileHash: string): Promise<void> {
      await window.__TAURI_INTERNALS__!.invoke('remove_cached_cover', { args: { fileHash } })
    }

    // Startup cache sweep: preload active library + download media IDs once (O(N+M))
    // instead of re-scanning the downloads table per cached page.
    const [libraryEntries, downloadRecords, cachedPages] = await Promise.all([
      store.list(),
      downloads ? downloads.list() : Promise.resolve([]),
      mediaCache.list()
    ])
    const activeMediaIds = new Set<string>([
      ...libraryEntries.map((entry) => entry.media.id),
      ...downloadRecords.map((record) => record.media.id)
    ])
    const removedCovers = new Set<string>()
    for (const page of cachedPages) {
      if (!activeMediaIds.has(page.media.id)) {
        await mediaCache.remove(page.media.id)
        if (page.coverHash) removedCovers.add(page.coverHash)
      }
    }
    if (native && removedCovers.size > 0) {
      const remaining = await mediaCache.list()
      const keptHashes = new Set(remaining.map((p) => p.coverHash).filter((h): h is string => !!h))
      for (const hash of removedCovers) {
        if (!keptHashes.has(hash)) void removeCachedCover(hash).catch(() => {})
      }
    }

    return {
      engine,
      registry,
      store,
      plugins,
      downloads,
      mediaCache,
      cacheMediaPage,
      cleanupMediaPage,
      get installed() {
        return installed
      },
      setInstalled(id, version) {
        replaceInstalled((m) => m.set(id, version))
      },
      async uninstall(id) {
        await withPluginLock(id, async () => {
          await plugins.remove(id)
          replaceInstalled((m) => m.delete(id))
          registry.unregister(id)
          engine.unregisterPlugin(id)
          sandboxes.get(id)?.terminate()
          sandboxes.delete(id)
        })
      },
      setSourceEnabled,
      setPluginEnabled,
      getLandingSources: async () => (await prefs.get<string[]>('__app', 'landing.sources')) ?? [],
      setLandingSources: (ids: string[]) => prefs.set('__app', 'landing.sources', ids),
      getPluginRepos: async () => (await prefs.get<string[]>('__app', 'pluginRepos')) ?? [],
      setPluginRepos: (repos: string[]) => prefs.set('__app', 'pluginRepos', repos),
      getScrapeConfig: async () => getScrapeConfig(),
      setScrapeConfig: async (config) => {
        setScrapeConfig(config)
        await prefs.set('__app', 'scrape.url', config.url)
        await prefs.set('__app', 'scrape.token', config.token)
      },
      getSyncConfig: syncConfig,
      setSyncConfig: async (config) => {
        await prefs.set('__app', 'sync.server', config.server)
        await prefs.set('__app', 'sync.user', config.user)
        await prefs.set('__app', 'sync.token', config.token)
      },
      getAutoSyncEnabled: autoSyncEnabled,
      setAutoSyncEnabled: (enabled: boolean) => prefs.set('__app', 'autoSync.enabled', enabled),
      getLocale: async () => await prefs.get<LocaleId>('__app', 'locale'),
      setLocale: (locale: LocaleId) => prefs.set('__app', 'locale', locale),
      async installExternal(plugin) {
        await withPluginLock(plugin.id, async () => {
          const provider = createAppFetchProvider()
          const codeRes = await provider(plugin.url)
          if (codeRes.status < 200 || codeRes.status >= 300) throw new Error(`download ${plugin.url} -> HTTP ${codeRes.status}`)
          const code = codeRes.body
          if (code.length > MAX_PLUGIN_BYTES) {
            throw new Error(`plugin bundle too large: ${(code.length / 1024).toFixed(0)} KiB`)
          }

          const actual = await sha256Hex(code)
          if (actual !== plugin.sha256.toLowerCase()) {
            throw new Error(`sha256 mismatch for ${plugin.id}: expected ${plugin.sha256}, got ${actual}`)
          }

          const sandbox = await createSandbox(code)
          try {
            const manifest = validateManifest(sandbox.manifest)
            if (manifest.id !== plugin.id) throw new Error(`manifest id ${manifest.id} != ${plugin.id}`)
            if (manifest.apiVersion !== API_VERSION) {
              throw new Error(`plugin ${manifest.id} targets apiVersion ${manifest.apiVersion}, runtime is ${API_VERSION}`)
            }
            if (manifest.version !== plugin.version) {
              throw new Error(`manifest version ${manifest.version} != ${plugin.version}`)
            }
            const actualSourceIds = sandbox.sources.map((s) => s.id)
            if (
              actualSourceIds.length !== manifest.sourceIds.length ||
              actualSourceIds.some((id) => !manifest.sourceIds.includes(id))
            ) {
              throw new Error(`plugin ${manifest.id} registered sources do not match manifest.sourceIds`)
            }
            // Reject colliding source IDs owned by another installed plugin.
            for (const other of registry.list()) {
              if (other.registration.manifest.id === manifest.id) continue
              for (const src of other.registration.sources) {
                if (actualSourceIds.includes(src.id)) {
                  throw new Error(`source id '${src.id}' is already owned by plugin '${other.registration.manifest.id}'`)
                }
              }
            }

            // The sidecar manifest must agree with the bundle's embedded manifest.
            if (plugin.manifestUrl) {
              const mf = await provider(plugin.manifestUrl)
              if (mf.status < 200 || mf.status >= 300) throw new Error(`manifest ${plugin.manifestUrl} -> HTTP ${mf.status}`)
              let sidecarJson: unknown
              try {
                sidecarJson = JSON.parse(mf.body)
              } catch {
                throw new Error(`sidecar manifest for ${plugin.id} is not valid JSON`)
              }
              const sidecar = validateManifest(sidecarJson)
              if (
                sidecar.id !== manifest.id ||
                sidecar.version !== manifest.version ||
                sidecar.apiVersion !== manifest.apiVersion ||
                JSON.stringify(sidecar.sourceIds) !== JSON.stringify(manifest.sourceIds)
              ) {
                throw new Error(`sidecar manifest for ${plugin.id} does not match the bundle`)
              }
            }

            // Persist BEFORE replacing the live plugin so storage/quota failures
            // leave the existing working plugin untouched.
            await plugins.save({ id: plugin.id, code, sha256: actual, manifest })

            const previousSandbox = sandboxes.get(plugin.id)
            engine.unregisterPlugin(plugin.id)
            registerPlugin(sandbox, 'external')
            previousSandbox?.terminate()
            replaceInstalled((m) => m.set(plugin.id, manifest.version))
          } catch (e) {
            sandbox.terminate()
            throw e
          }
          await applyPersistedPluginToggles(plugin.id).catch((err) => {
            console.warn('failed to apply persisted plugin toggles:', err)
          })
        })
      }
    }
  } catch (error) {
    autoSync.stop()
    for (const sandbox of sandboxes.values()) sandbox.terminate()
    sandboxes.clear()
    throw error
  }
}
