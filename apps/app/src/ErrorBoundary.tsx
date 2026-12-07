import { Component, type ErrorInfo, type ReactNode } from 'react'
import { I18nContext, type I18nContextValue } from './i18n'

interface Props {
  children: ReactNode
}

interface State {
  error: Error | null
}

/** Catches render errors so a crash shows a message + reload instead of a blank window. */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null }

  static contextType = I18nContext
  declare context: I18nContextValue

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('render error:', error, info)
  }

  render(): ReactNode {
    const t = this.context.t
    if (this.state.error) {
      return (
        <div className="grid min-h-full place-items-center bg-ink p-6 pb-[calc(1.5rem+var(--sab))] text-fg">
          <div className="max-w-md text-center">
            <h1 className="text-xl font-extrabold tracking-tight">{t('common.errorTitle')}</h1>
            <p className="mt-2 text-sm text-muted">{String(this.state.error)}</p>
            <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
              <button
                type="button"
                onClick={() => {
                  window.location.hash = '#/library'
                  this.setState({ error: null })
                }}
                className="min-h-10 cursor-pointer rounded-xl bg-accent px-5 text-sm font-semibold text-white hover:bg-accent-deep"
              >
                {t('common.goToLibrary')}
              </button>
              <button
                type="button"
                onClick={() => window.location.reload()}
                className="min-h-10 cursor-pointer rounded-xl bg-surface-2 px-5 text-sm font-semibold text-fg hover:bg-surface-3"
              >
                {t('common.reload')}
              </button>
            </div>
          </div>
        </div>
      )
    }
    return this.props.children
  }
}
