/* eslint-disable react-refresh/only-export-components -- context + hooks co-located by design */
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { messages, translate, type LocaleId, type MessageKey } from './messages'

const DEFAULT_LOCALE: LocaleId = 'en'

/** Best-effort locale from the OS/browser; falls back to English until a matching catalog exists. */
function detectLocale(): LocaleId {
  if (typeof navigator === 'undefined') return DEFAULT_LOCALE
  const supported = Object.keys(messages) as string[]
  const candidates = navigator.languages?.length ? navigator.languages : [navigator.language]
  for (const tag of candidates) {
    const base = (tag ?? '').toLowerCase().split(/[-_]/)[0] ?? ''
    if (supported.includes(base)) return base as LocaleId
  }
  return DEFAULT_LOCALE
}

export type T = (key: MessageKey, params?: Record<string, string | number>) => string

export interface I18nContextValue {
  locale: LocaleId
  setLocale: (locale: LocaleId) => void
  t: T
}

export const I18nContext = createContext<I18nContextValue>({
  locale: DEFAULT_LOCALE,
  setLocale: () => {},
  t: (key, params) => translate(DEFAULT_LOCALE, key, params)
})

export function I18nProvider({ children }: { children: ReactNode }) {
  const [locale, setLocale] = useState<LocaleId>(detectLocale)
  // Keep <html lang> in sync so screen readers and lang-aware features match the UI.
  useEffect(() => {
    if (typeof document !== 'undefined') document.documentElement.lang = locale
  }, [locale])
  const value = useMemo<I18nContextValue>(() => ({ locale, setLocale, t: (key, params) => translate(locale, key, params) }), [locale])
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>
}

export function useT(): T {
  return useContext(I18nContext).t
}

export function useLocale(): LocaleId {
  return useContext(I18nContext).locale
}

export function useSetLocale(): (locale: LocaleId) => void {
  return useContext(I18nContext).setLocale
}

export function useI18n(): I18nContextValue {
  return useContext(I18nContext)
}
