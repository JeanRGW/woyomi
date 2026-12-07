import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react'
import { Icon, type IconName } from './icons'
import { useT } from './i18n'

export interface ToastOptions {
  action?: {
    label: string
    onClick: () => void
  }
  icon?: IconName
  tone?: 'default' | 'ok' | 'error'
  duration?: number
}

export interface ToastItem extends ToastOptions {
  id: string
  message: string
}

interface ToastContextValue {
  showToast: (message: string, options?: ToastOptions) => void
  dismissToast: (id: string) => void
}

const ToastContext = createContext<ToastContextValue | null>(null)

export function useToast() {
  const ctx = useContext(ToastContext)
  if (!ctx) {
    throw new Error('useToast must be used within a ToastProvider')
  }
  return ctx
}

let toastIdCounter = 0

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([])

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id))
  }, [])

  const showToast = useCallback(
    (message: string, options?: ToastOptions) => {
      const id = String(++toastIdCounter)
      const item: ToastItem = {
        ...options,
        id,
        message,
        duration: options?.duration ?? 3500
      }
      setToasts((prev) => [...prev.slice(-2), item]) // keep max 3 visible
    },
    []
  )

  return (
    <ToastContext.Provider value={{ showToast, dismissToast }}>
      {children}
      <ToastContainer toasts={toasts} onDismiss={dismissToast} />
    </ToastContext.Provider>
  )
}

function ToastContainer({ toasts, onDismiss }: { toasts: ToastItem[]; onDismiss: (id: string) => void }) {
  const t = useT()

  return (
    <aside
      aria-label={t('toast.notifications')}
      aria-live="polite"
      className="pointer-events-none fixed bottom-[calc(var(--sab)+4.75rem)] left-[var(--sal)] right-[var(--sar)] z-50 flex flex-col items-center gap-2 p-4 md:bottom-[calc(var(--sab)+1.25rem)] md:left-auto md:right-[calc(var(--sar)+1.5rem)] md:items-end"
    >
      {toasts.map((item) => (
        <ToastCard key={item.id} item={item} onDismiss={onDismiss} />
      ))}
    </aside>
  )
}

function ToastCard({ item, onDismiss }: { item: ToastItem; onDismiss: (id: string) => void }) {
  const t = useT()
  useEffect(() => {
    if (!item.duration || item.duration <= 0) return
    const timer = window.setTimeout(() => onDismiss(item.id), item.duration)
    return () => window.clearTimeout(timer)
  }, [item.id, item.duration, onDismiss])

  const iconName = item.icon ?? (item.tone === 'ok' ? 'check' : item.tone === 'error' ? 'refresh' : undefined)

  return (
    <div
      role={item.tone === 'error' ? 'alert' : 'status'}
      className="rise-in pointer-events-auto flex max-w-md items-center gap-3 rounded-2xl border border-line bg-surface-2/95 px-4 py-3 shadow-2xl shadow-black/60 backdrop-blur-xl transition-all"
    >
      {iconName && (
        <div
          className={`grid size-7 shrink-0 place-items-center rounded-xl ${
            item.tone === 'ok'
              ? 'bg-ok-soft text-ok'
              : item.tone === 'error'
                ? 'bg-danger-soft text-danger'
                : 'bg-accent-soft text-accent'
          }`}
        >
          <Icon name={iconName} size={15} />
        </div>
      )}
      <p className="min-w-0 flex-1 text-sm font-semibold text-fg">{item.message}</p>
      {item.action && (
        <button
          type="button"
          onClick={() => {
            item.action?.onClick()
            onDismiss(item.id)
          }}
          className="shrink-0 cursor-pointer rounded-lg bg-accent px-2.5 py-1 text-xs font-bold text-white transition-colors hover:bg-accent-deep"
        >
          {item.action.label}
        </button>
      )}
      <button
        type="button"
        onClick={() => onDismiss(item.id)}
        aria-label={t('toast.dismiss')}
        className="touch-target grid size-7 shrink-0 cursor-pointer place-items-center rounded-full text-muted hover:bg-surface-3 hover:text-fg"
      >
        <Icon name="x" size={14} />
      </button>
    </div>
  )
}
