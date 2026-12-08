const DEPTH_KEY = 'woyomiNavDepth'

export function currentHistoryDepth(): number {
  const state = window.history.state as Record<string, unknown> | null
  const value = state?.[DEPTH_KEY]
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

export function historyStateWithDepth(depth: number): Record<string, unknown> {
  const base = window.history.state && typeof window.history.state === 'object' ? window.history.state : {}
  return { ...(base as Record<string, unknown>), [DEPTH_KEY]: Math.max(0, depth) }
}

export function hasInAppHistory(): boolean {
  return currentHistoryDepth() > 0
}
