import { useCallback, useEffect, useRef, useState } from 'react'
import type { AppRuntime } from '../runtime'
import { isTauri } from '../runtime'
import { navigate } from '../App'
import { useI18n } from '../i18n'
import { useToast } from '../toast'
import { localeNameKey, messages, type LocaleId } from '../i18n/messages'
import { Btn, Page, SectionHeading, SelectInput, TextInput, Toggle } from '../components'
import { Icon } from '../icons'
import { scrapeRequest } from '../scrape'
import { pullSync, pushSync, syncConfigured, type SyncConfig } from '../sync'
import {
  isHighestQualityToken,
  loadDefaultAudioMode,
  loadDefaultQualityOrder,
  QUALITY_PRESETS,
  saveDefaultAudioMode,
  saveDefaultQualityOrder,
  type AudioPreferenceMode
} from '../download-quality'

export function SettingsView({ runtime }: { runtime: AppRuntime }) {
  const { t, locale, setLocale } = useI18n()
  const { showToast } = useToast()
  const [plugins, setPlugins] = useState(runtime.registry.list())
  const [proxyUrlInput, setProxyUrlInput] = useState('')
  const [proxyToken, setProxyToken] = useState('')
  const [proxyStatus, setProxyStatus] = useState<'idle' | 'testing' | 'ok' | 'failed'>('idle')
  const [proxyError, setProxyError] = useState('')
  const [proxySaved, setProxySaved] = useState(false)
  const [syncConfig, setSyncConfig] = useState<SyncConfig>({ server: '', user: '', token: '' })
  const [autoSyncEnabled, setAutoSyncEnabledState] = useState(true)
  const [syncStatus, setSyncStatus] = useState<'idle' | 'running' | 'ok' | 'failed'>('idle')
  const [syncError, setSyncError] = useState('')
  const [syncSaved, setSyncSaved] = useState(false)
  const [qualityOrder, setQualityOrder] = useState<string[]>([])
  const [defaultAudioMode, setDefaultAudioModeState] = useState<AudioPreferenceMode>('any')
  const [customQualityInput, setCustomQualityInput] = useState('')
  const [qualitySaved, setQualitySaved] = useState(false)
  const proxySavedTimerRef = useRef<number>()
  const syncSavedTimerRef = useRef<number>()
  const qualitySavedTimerRef = useRef<number>()

  const refresh = useCallback(() => setPlugins(runtime.registry.list()), [runtime])
  useEffect(() => {
    let cancelled = false
    refresh()
    runtime
      .getScrapeConfig()
      .then((cfg) => {
        if (cancelled) return
        setProxyUrlInput(cfg.url)
        setProxyToken(cfg.token)
      })
      .catch(() => undefined)
    runtime
      .getSyncConfig()
      .then((cfg) => {
        if (!cancelled) setSyncConfig(cfg)
      })
      .catch(() => undefined)
    runtime
      .getAutoSyncEnabled()
      .then((enabled) => {
        if (!cancelled) setAutoSyncEnabledState(enabled)
      })
      .catch(() => undefined)
    if (runtime.downloads) {
      loadDefaultQualityOrder(runtime.engine.prefs)
        .then((order) => {
          if (!cancelled) setQualityOrder(order)
        })
        .catch(() => undefined)
      loadDefaultAudioMode(runtime.engine.prefs)
        .then((mode) => {
          if (!cancelled) setDefaultAudioModeState(mode)
        })
        .catch(() => undefined)
    }
    return () => {
      cancelled = true
      window.clearTimeout(proxySavedTimerRef.current)
      window.clearTimeout(syncSavedTimerRef.current)
      window.clearTimeout(qualitySavedTimerRef.current)
    }
  }, [refresh, runtime])

  async function exportJson() {
    try {
      const json = await runtime.store.exportJson()
      const blob = new Blob([json], { type: 'application/json' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = 'woyomi-library.json'
      a.click()
      window.setTimeout(() => URL.revokeObjectURL(url), 10_000)
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), { tone: 'error' })
    }
  }

  async function importJson(file: File) {
    try {
      await runtime.store.importJson(await file.text())
      showToast(t('settings.importSuccess'), { tone: 'ok', icon: 'check' })
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      showToast(t('settings.importError', { error: message }), { tone: 'error', duration: 6000 })
    }
  }

  async function saveProxy() {
    try {
      await runtime.setScrapeConfig({ url: proxyUrlInput.trim(), token: proxyToken.trim() })
      setProxySaved(true)
      setProxyStatus('idle')
      window.clearTimeout(proxySavedTimerRef.current)
      proxySavedTimerRef.current = window.setTimeout(() => setProxySaved(false), 2000)
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), { tone: 'error' })
    }
  }

  async function testProxy() {
    setProxyStatus('testing')
    setProxyError('')
    try {
      const config = { url: proxyUrlInput.trim(), token: proxyToken.trim() }
      if (!config.url) throw new Error(t('settings.enterServerUrl'))
      await scrapeRequest(config, 'https://example.com/')
      setProxyStatus('ok')
    } catch (e) {
      setProxyStatus('failed')
      setProxyError(e instanceof Error ? e.message : String(e))
    }
  }

  async function saveSync() {
    try {
      await runtime.setSyncConfig(syncConfig)
      setSyncSaved(true)
      window.clearTimeout(syncSavedTimerRef.current)
      syncSavedTimerRef.current = window.setTimeout(() => setSyncSaved(false), 2000)
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), { tone: 'error' })
    }
  }

  async function runSync(op: 'push' | 'pull') {
    if (!syncConfigured(syncConfig)) {
      setSyncError(t('settings.enterServerAndUser'))
      return
    }
    setSyncStatus('running')
    setSyncError('')
    try {
      if (op === 'push') await pushSync(runtime.store, syncConfig)
      else await pullSync(runtime.store, syncConfig)
      setSyncStatus('ok')
    } catch (e) {
      setSyncStatus('failed')
      setSyncError(e instanceof Error ? e.message : String(e))
    }
  }

  async function updateDefaultQualityOrder(next: string[]) {
    try {
      setQualityOrder(next)
      await saveDefaultQualityOrder(runtime.engine.prefs, next)
      setQualitySaved(true)
      window.clearTimeout(qualitySavedTimerRef.current)
      qualitySavedTimerRef.current = window.setTimeout(() => setQualitySaved(false), 1800)
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), { tone: 'error' })
    }
  }

  async function updateDefaultAudioMode(mode: AudioPreferenceMode) {
    try {
      setDefaultAudioModeState(mode)
      await saveDefaultAudioMode(runtime.engine.prefs, mode)
      setQualitySaved(true)
      window.clearTimeout(qualitySavedTimerRef.current)
      qualitySavedTimerRef.current = window.setTimeout(() => setQualitySaved(false), 1800)
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), { tone: 'error' })
    }
  }

  function addQualityToOrder(raw: string) {
    const trimmed = raw.trim()
    if (!trimmed) return
    if (qualityOrder.some((item) => item.toLowerCase() === trimmed.toLowerCase())) return
    void updateDefaultQualityOrder([...qualityOrder, trimmed])
  }

  const prefsCount = plugins.filter((p) => (p.registration.manifest.prefs?.length ?? 0) > 0).length

  return (
    <Page>
      <div className="mb-5 md:mb-7">
        <h1 className="text-2xl font-extrabold tracking-tight md:text-3xl">{t('nav.settings')}</h1>
      </div>

      <div className="mb-4 flex items-center justify-between gap-3 rounded-2xl border border-line-soft bg-surface px-4 py-3">
        <label htmlFor="settings-language" className="text-sm font-bold">
          {t('settings.language')}
        </label>
        <SelectInput
          id="settings-language"
          value={locale}
          aria-label={t('settings.language')}
          onChange={(e) => {
            const next = e.target.value as LocaleId
            setLocale(next)
            void runtime.setLocale(next)
          }}
        >
          {Object.keys(messages).map((id) => (
            <option key={id} value={id}>
              {t(localeNameKey(id as LocaleId))}
            </option>
          ))}
        </SelectInput>
      </div>

      {runtime.downloads && (
        <>
          <SectionHeading title={t('downloads.title')} />
          <div className="mb-4 rounded-2xl border border-line-soft bg-surface p-4">
            <div className="flex items-center justify-between gap-2">
              <div className="text-sm font-bold">{t('downloads.defaultQualityOrderTitle')}</div>
              {qualitySaved && <span className="text-xs font-semibold text-ok">{t('common.saved')}</span>}
            </div>
            <p className="mt-1 text-xs text-muted">{t('downloads.defaultQualityOrderHint')}</p>

            <div className="mt-3">
              <div className="mb-1.5 text-xs font-semibold text-muted">{t('downloads.preferredAudioLabel')}</div>
              <div className="flex gap-1.5">
                {(['any', 'sub', 'dub'] as AudioPreferenceMode[]).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    aria-pressed={defaultAudioMode === mode}
                    onClick={() => void updateDefaultAudioMode(mode)}
                    className={`min-h-8 flex-1 cursor-pointer rounded-lg px-2.5 text-xs font-semibold transition-colors ${
                      defaultAudioMode === mode ? 'bg-accent text-white' : 'bg-surface-2 text-muted hover:text-fg'
                    }`}
                  >
                    {mode === 'any'
                      ? t('downloads.audioAny')
                      : mode === 'sub'
                        ? t('downloads.alwaysSub')
                        : t('downloads.alwaysDub')}
                  </button>
                ))}
              </div>
            </div>

            {qualityOrder.length > 0 && (
              <div className="mt-3 flex flex-col gap-1.5">
                {qualityOrder.map((quality, index) => (
                  <div
                    key={quality}
                    className="flex items-center gap-2 rounded-xl border border-line-soft bg-surface-2/60 px-3 py-2"
                  >
                    <span className="w-5 text-xs font-bold text-faint">{index + 1}.</span>
                    <span className="min-w-0 flex-1 truncate text-sm font-semibold">
                      {isHighestQualityToken(quality) ? t('downloads.highestAvailable') : quality}
                    </span>
                    <Btn
                      variant="soft"
                      className="size-9 shrink-0 px-0"
                      disabled={index === 0}
                      onClick={() => {
                        const next = [...qualityOrder]
                        const prev = next[index - 1]
                        if (prev === undefined) return
                        next[index - 1] = quality
                        next[index] = prev
                        void updateDefaultQualityOrder(next)
                      }}
                      aria-label={t('downloads.moveUp')}
                      title={t('downloads.moveUp')}
                    >
                      <Icon name="chevronLeft" size={16} className="rotate-90" />
                    </Btn>
                    <Btn
                      variant="soft"
                      className="size-9 shrink-0 px-0"
                      disabled={index === qualityOrder.length - 1}
                      onClick={() => {
                        const next = [...qualityOrder]
                        const following = next[index + 1]
                        if (following === undefined) return
                        next[index + 1] = quality
                        next[index] = following
                        void updateDefaultQualityOrder(next)
                      }}
                      aria-label={t('downloads.moveDown')}
                      title={t('downloads.moveDown')}
                    >
                      <Icon name="chevronRight" size={16} className="rotate-90" />
                    </Btn>
                    <Btn
                      variant="ghost"
                      className="size-9 shrink-0 px-0 text-muted hover:text-danger"
                      onClick={() => void updateDefaultQualityOrder(qualityOrder.filter((q) => q !== quality))}
                      aria-label={t('downloads.removeQuality')}
                      title={t('downloads.removeQuality')}
                    >
                      <Icon name="x" size={16} />
                    </Btn>
                  </div>
                ))}
              </div>
            )}

            <div className="mt-3 flex flex-wrap gap-1.5">
              {QUALITY_PRESETS.filter(
                (preset) => !qualityOrder.some((item) => item.toLowerCase() === preset.toLowerCase())
              ).map((preset) => (
                <button
                  key={preset}
                  type="button"
                  onClick={() => addQualityToOrder(preset)}
                  className="inline-flex min-h-8 cursor-pointer items-center gap-1 rounded-lg bg-surface-2 px-2.5 text-xs font-semibold text-muted transition-colors hover:bg-surface-3 hover:text-fg"
                >
                  <Icon name="plus" size={12} />
                  {isHighestQualityToken(preset) ? t('downloads.highestAvailable') : preset}
                </button>
              ))}
            </div>

            <div className="mt-3 flex gap-2">
              <TextInput
                value={customQualityInput}
                onChange={(e) => setCustomQualityInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    addQualityToOrder(customQualityInput)
                    setCustomQualityInput('')
                  }
                }}
                placeholder={t('downloads.customQualityPlaceholder')}
                aria-label={t('downloads.customQualityPlaceholder')}
                className="min-h-9 flex-1 text-base md:text-sm"
              />
              <Btn
                variant="soft"
                className="min-h-9 px-3 text-xs"
                onClick={() => {
                  addQualityToOrder(customQualityInput)
                  setCustomQualityInput('')
                }}
              >
                {t('downloads.addQuality')}
              </Btn>
            </div>
          </div>
        </>
      )}

      <SectionHeading title={t('settings.plugins')} />
      {plugins.length === 0 ? (
        <p className="rounded-2xl border border-dashed border-line px-4 py-4 text-xs text-muted">{t('settings.noPlugins')}</p>
      ) : (
        <div className="flex flex-col gap-2">
          {plugins.map((p) => (
            <div key={p.registration.manifest.id} className="flex flex-wrap items-center gap-3 rounded-2xl border border-line-soft bg-surface p-3.5 sm:flex-nowrap">
              <div className="grid size-10 shrink-0 place-items-center rounded-xl bg-surface-2 text-muted">
                <Icon name="plugins" size={18} />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-baseline gap-x-2">
                  <strong className="text-sm font-bold">{p.registration.manifest.name}</strong>
                  <span className="text-xs text-faint">
                    {t('common.version', { version: p.registration.manifest.version })} ·{' '}
                    {t(p.origin === 'bundled' ? 'plugin.origin.bundled' : 'plugin.origin.external')}
                  </span>
                </div>
                {p.registration.manifest.description && <div className="truncate text-xs text-muted">{p.registration.manifest.description}</div>}
              </div>
              <div className="ml-auto flex shrink-0 items-center gap-2">
                {p.origin === 'external' && (
                  <Btn
                    variant="danger"
                    className="min-h-9 shrink-0 px-3 text-xs"
                    onClick={() => {
                      void runtime
                        .uninstall(p.registration.manifest.id)
                        .then(refresh)
                        .catch((e) => showToast(e instanceof Error ? e.message : String(e), { tone: 'error' }))
                    }}
                  >
                    {t('settings.uninstall')}
                  </Btn>
                )}
                <Toggle
                  checked={p.enabled}
                  label={t(p.enabled ? 'settings.disable' : 'settings.enable', { name: p.registration.manifest.name })}
                  onChange={() => {
                    void runtime.setPluginEnabled(p.registration.manifest.id, !p.enabled).then(refresh)
                  }}
                />
              </div>
            </div>
          ))}
        </div>
      )}

      <button
        type="button"
        onClick={() => navigate({ name: 'plugin-settings' })}
        className="mt-3 flex w-full cursor-pointer items-center gap-3 rounded-2xl border border-line-soft bg-surface p-3.5 text-left transition-colors hover:border-accent/50"
      >
        <div className="grid size-10 shrink-0 place-items-center rounded-xl bg-accent-soft text-accent">
          <Icon name="sliders" size={18} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-sm font-bold">{t('settings.pluginSettings')}</div>
          <div className="text-xs text-muted">
            {prefsCount > 0 ? t('settings.pluginOptions', { count: prefsCount }) : t('settings.pluginOptionsGeneric')}
          </div>
        </div>
        <Icon name="chevronRight" size={18} className="shrink-0 text-faint" />
      </button>

      {!isTauri() && (
        <>
          <SectionHeading title={t('settings.webProxy')} />
          <div className="rounded-2xl border border-line-soft bg-surface p-4">
            <p className="mb-3 text-xs text-muted">
              {t('settings.webProxyHint')}
              <code className="text-accent">{t('settings.webProxyHintCode')}</code>
              {t('settings.webProxyHintEnd')}
            </p>
            <div className="flex flex-col gap-2">
              <TextInput
                type="url"
                placeholder={t('settings.serverPlaceholder')}
                value={proxyUrlInput}
                onChange={(e) => setProxyUrlInput(e.target.value)}
                aria-label={t('settings.proxyUrl')}
              />
              <TextInput
                type="password"
                placeholder={t('settings.proxyKeyPlaceholder')}
                value={proxyToken}
                onChange={(e) => setProxyToken(e.target.value)}
                aria-label={t('settings.proxyKey')}
              />
              <div className="flex flex-wrap items-center gap-2">
                <Btn variant="soft" onClick={saveProxy} disabled={proxyStatus === 'testing'}>
                  {t('settings.saveProxy')}
                </Btn>
                <Btn variant="soft" onClick={testProxy} disabled={proxyStatus === 'testing'}>
                  {proxyStatus === 'testing' ? t('common.testing') : t('settings.testConnection')}
                </Btn>
                {proxySaved && <span className="text-xs font-semibold text-ok">{t('common.saved')}</span>}
                {proxyStatus === 'ok' && <span className="text-xs font-semibold text-ok">{t('common.ok')}</span>}
                {proxyStatus === 'failed' && <span className="text-xs font-semibold text-danger">{proxyError || t('common.failed')}</span>}
              </div>
            </div>
          </div>
        </>
      )}

      <SectionHeading title={t('settings.librarySync')} />
      <div className="rounded-2xl border border-line-soft bg-surface p-4">
        <p className="mb-3 text-xs text-muted">{t('settings.syncHint')}</p>
        <div className="flex flex-col gap-2">
          <TextInput
            type="url"
            placeholder={t('settings.serverPlaceholder')}
            value={syncConfig.server}
            onChange={(e) => setSyncConfig((current) => ({ ...current, server: e.target.value }))}
            aria-label={t('settings.syncServer')}
          />
          <TextInput
            placeholder={t('settings.syncUserPlaceholder')}
            value={syncConfig.user}
            onChange={(e) => setSyncConfig((current) => ({ ...current, user: e.target.value }))}
            aria-label={t('settings.syncUser')}
          />
          <TextInput
            type="password"
            placeholder={t('settings.syncTokenPlaceholder')}
            value={syncConfig.token}
            onChange={(e) => setSyncConfig((current) => ({ ...current, token: e.target.value }))}
            aria-label={t('settings.syncToken')}
          />
          <div className="flex flex-wrap items-center gap-2">
            <Btn variant="soft" onClick={saveSync} disabled={syncStatus === 'running'}>
              {t('settings.saveSync')}
            </Btn>
            <Btn variant="soft" onClick={() => runSync('push')} disabled={syncStatus === 'running'}>
              {t('settings.push')}
            </Btn>
            <Btn variant="soft" onClick={() => runSync('pull')} disabled={syncStatus === 'running'}>
              {t('settings.pull')}
            </Btn>
            <Toggle
              checked={autoSyncEnabled}
              label={autoSyncEnabled ? t('settings.autoSyncOn') : t('settings.autoSyncOff')}
              onChange={() => {
                const next = !autoSyncEnabled
                setAutoSyncEnabledState(next)
                void runtime.setAutoSyncEnabled(next)
              }}
            />
            <span className="text-xs text-muted">
              {autoSyncEnabled ? t('settings.syncOnOpen') : t('settings.syncManual')}
            </span>
            {syncSaved && <span className="text-xs font-semibold text-ok">{t('common.saved')}</span>}
            {syncStatus === 'running' && <span className="text-xs font-semibold text-muted">{t('settings.syncing')}</span>}
            {syncStatus === 'ok' && <span className="text-xs font-semibold text-ok">{t('common.ok')}</span>}
            {syncStatus === 'failed' && <span className="text-xs font-semibold text-danger">{syncError || t('common.failed')}</span>}
          </div>
          {syncStatus === 'idle' && syncError && <div className="text-xs font-semibold text-danger">{syncError}</div>}
        </div>
      </div>

      <SectionHeading title={t('settings.data')} />
      <div className="flex flex-col gap-2 rounded-2xl border border-line-soft bg-surface p-4 sm:flex-row">
        <Btn variant="soft" onClick={exportJson} className="flex-1">
          <Icon name="download" size={16} />
          {t('settings.exportLibrary')}
        </Btn>
        <label className="relative inline-flex min-h-10 flex-1 cursor-pointer items-center justify-center gap-2 rounded-xl bg-surface-2 px-4 text-sm font-semibold transition-all focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-accent hover:bg-surface-3 active:scale-[0.97]">
          <Icon name="upload" size={16} />
          {t('settings.importLibrary')}
          <input
            type="file"
            accept="application/json"
            className="sr-only"
            onChange={(e) => {
              const file = e.target.files?.[0]
              e.target.value = ''
              if (file) void importJson(file)
            }}
          />
        </label>
      </div>

      <SectionHeading title={t('settings.about')} />
      <div className="flex flex-col gap-1.5 rounded-2xl border border-line-soft bg-surface p-4">
        <div className="text-sm font-bold">{t('settings.privacyPolicy')}</div>
        <p className="text-xs leading-relaxed text-muted">{t('settings.privacyHint')}</p>
        <p className="text-[11px] text-faint">
          <code className="select-all break-all text-muted">https://github.com/JeanRGW/woyomi/blob/main/PRIVACY.md</code>
        </p>
      </div>
    </Page>
  )
}
