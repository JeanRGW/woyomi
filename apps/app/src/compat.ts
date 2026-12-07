/**
 * Lightweight Web API compatibility helpers for older iOS 15 / Android WebViews
 * and non-HTTPS LAN browser origins (where `AbortSignal.timeout`,
 * `structuredClone`, `Object.hasOwn`, and `crypto.randomUUID` may be absent).
 */

export function hasOwn(obj: object, key: PropertyKey): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key)
}

export function clonePlain<T>(value: T): T {
  if (typeof globalThis.structuredClone === 'function') {
    return globalThis.structuredClone(value)
  }
  return JSON.parse(JSON.stringify(value)) as T
}

export function createRandomId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID().replace(/[^a-zA-Z0-9-]/g, '')
  }
  const bytes = new Uint8Array(16)
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes)
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256)
    }
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export interface TimeoutHandle {
  signal: AbortSignal
  cleanup(): void
}

/** Creates an AbortSignal that aborts after `ms` (and also mirrors an optional external signal). */
export function createTimeoutSignal(ms: number, external?: AbortSignal): TimeoutHandle {
  const controller = new AbortController()
  const onExternalAbort = () => controller.abort(external?.reason)
  if (external) {
    if (external.aborted) {
      controller.abort(external.reason)
    } else {
      external.addEventListener('abort', onExternalAbort, { once: true })
    }
  }
  const timer = setTimeout(() => {
    const err = new Error('request timed out')
    err.name = 'TimeoutError'
    controller.abort(err)
  }, ms)
  return {
    signal: controller.signal,
    cleanup() {
      clearTimeout(timer)
      if (external) external.removeEventListener('abort', onExternalAbort)
    }
  }
}
