import { useEffect, useState, type CSSProperties } from 'react'
import { useT } from '../../i18n'

const AUTO_RETRY_LIMIT = 1
const AUTO_RETRY_DELAY_MS = 700

function isLocalProxyOrOffline(url: string): boolean {
  return /^http:\/\/127\.0\.0\.1:\d+\/t\//.test(url) || url.includes('/api/stream?')
}

function withRetryParam(src: string, attempt: number): string {
  if (attempt <= 0 || !/^https?:/i.test(src) || isLocalProxyOrOffline(src)) return src
  try {
    const parsed = new URL(src)
    parsed.searchParams.set('_woyomi_retry', String(attempt))
    return parsed.toString()
  } catch {
    return src
  }
}

/**
 * Page image with automatic transient retry + inline error + tap-to-retry
 * fallback (per-image state so one bad page doesn't kill the strip).
 */
export function ReaderImage({
  src,
  alt,
  eager,
  className = '',
  style,
  onLoad,
  onError
}: {
  src: string
  alt: string
  eager?: boolean
  className?: string
  style?: CSSProperties
  onLoad?: (e: React.SyntheticEvent<HTMLImageElement>) => void
  onError?: () => void
}) {
  const t = useT()
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [retrying, setRetrying] = useState(false)

  useEffect(() => {
    setFailed(false)
    setAttempt(0)
    setRetrying(false)
  }, [src])

  useEffect(() => {
    if (!retrying) return
    const timer = window.setTimeout(() => {
      setRetrying(false)
      setAttempt((n) => n + 1)
    }, AUTO_RETRY_DELAY_MS)
    return () => window.clearTimeout(timer)
  }, [retrying])

  if (failed) {
    return (
      <button
        type="button"
        onClick={(event) => {
          event.stopPropagation()
          setAttempt((n) => n + 1)
          setFailed(false)
        }}
        className="mx-auto flex h-48 w-full max-w-md cursor-pointer flex-col items-center justify-center gap-1 rounded-xl border border-dashed border-line text-sm text-muted hover:text-fg"
      >
        <span>{t('reader.pageFailed')}</span>
        <span className="text-xs font-bold text-accent">{t('reader.tapToRetry')}</span>
      </button>
    )
  }

  const effectiveSrc = withRetryParam(src, attempt)
  const externalDirect = /^https?:/i.test(src) && !isLocalProxyOrOffline(src)

  return (
    <img
      key={`${src}:${attempt}`}
      src={effectiveSrc}
      alt={alt}
      loading={eager ? 'eager' : 'lazy'}
      decoding="async"
      draggable={false}
      referrerPolicy={externalDirect ? 'no-referrer' : undefined}
      className={className}
      style={style}
      onLoad={onLoad}
      onError={() => {
        if (attempt < AUTO_RETRY_LIMIT && !retrying) {
          setRetrying(true)
          return
        }
        setFailed(true)
        onError?.()
      }}
    />
  )
}
