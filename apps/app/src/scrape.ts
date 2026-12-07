import { FetchResultSchema, type FetchInit, type FetchResult } from '@woyomi/core'
import { createTimeoutSignal } from './compat'

/** Web-mode scrape-proxy config (Settings > Web proxy). */
export interface ScrapeConfig {
  /** base URL of the self-hosted server; empty = proxy disabled (direct fetch) */
  url: string
  /** optional shared secret sent as `Authorization: Bearer <token>` */
  token: string
}

const SCRAPE_REQUEST_TIMEOUT_MS = 15_000

/** The scrape endpoint for a base URL (trailing slash normalized). */
export function proxyUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/api/scrape`
}

/**
 * Stream-media endpoint: like proxyUrl but for GET /api/stream. A <video> can't
 * send headers, so the token rides in the query string when set.
 */
export function streamProxyUrl(config: ScrapeConfig, stream: { url: string; headers?: Record<string, string> }): string {
  const base = `${config.url.replace(/\/+$/, '')}/api/stream`
  const params = new URLSearchParams({ url: stream.url, headers: JSON.stringify(stream.headers ?? {}) })
  if (config.token) params.set('token', config.token)
  return `${base}?${params.toString()}`
}

/**
 * Whether a target should route through the proxy. Requests to the proxy's
 * own origin (e.g. the plugin repo served from the same self-hosted server)
 * must NOT be proxied — the proxy's SSRF guard would reject them.
 */
export function shouldProxy(config: ScrapeConfig, url: string): boolean {
  if (!config.url) return false
  try {
    const target = new URL(url)
    const proxy = new URL(config.url)
    return target.origin !== proxy.origin
  } catch {
    return false
  }
}

/**
 * True for genuine network failures (the request itself never completed); false
 * for server responses and domain errors. Recognizes browser fetch TypeErrors,
 * timeout/abort errors, and native Rust `fetch failed:`/`read body:` prefixes
 * (see src-tauri/src/lib.rs).
 */
export function isNetworkError(error: unknown): boolean {
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) return true
  if (error instanceof TypeError) {
    // Do not misclassify URL construction TypeErrors as unreachable-proxy errors.
    return !/invalid url/i.test(error.message)
  }
  const message = error instanceof Error ? error.message : String(error)
  return message.startsWith('fetch failed:') || message.startsWith('read body:')
}

/**
 * Route a plugin fetch through the scrape proxy. The server answers
 * `{ status, headers, body }`, which maps back to the plugin FetchResult.
 * A non-2xx proxy response throws with the server's message — but as a plain
 * Error (NOT a network failure), so it is not re-annotated with a proxy hint.
 */
export async function scrapeRequest(config: ScrapeConfig, url: string, init?: FetchInit): Promise<FetchResult> {
  const timeout = createTimeoutSignal(SCRAPE_REQUEST_TIMEOUT_MS)
  let res: Response
  let rawText: string
  try {
    res = await fetch(proxyUrl(config.url), {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(config.token ? { authorization: `Bearer ${config.token}` } : {}) },
      body: JSON.stringify({
        url,
        method: init?.method ?? 'GET',
        headers: init?.headers ?? {},
        ...(init?.body !== undefined ? { body: init.body } : {}),
        ...(init?.redirect ? { redirect: init.redirect } : {})
      }),
      signal: timeout.signal
    })
    rawText = await res.text()
  } finally {
    timeout.cleanup()
  }

  let data: { status?: number; headers?: Record<string, string>; body?: string; error?: string } | undefined
  try {
    data = JSON.parse(rawText) as typeof data
  } catch {
    // Reverse proxies (nginx/Caddy/Cloudflare) often return HTML on 502/504.
  }

  if (!res.ok) {
    throw new Error(data?.error ?? `scrape proxy -> HTTP ${res.status}`)
  }
  const parsed = FetchResultSchema.safeParse({
    status: data?.status ?? 0,
    headers: data?.headers ?? {},
    body: data?.body ?? ''
  })
  if (!parsed.success) {
    throw new Error('scrape proxy returned an invalid response')
  }
  return parsed.data
}

/**
 * Annotate a NETWORK failure (fetch itself rejected — CORS, DNS, unreachable
 * proxy) with a hint about the proxy. Server responses (4xx/5xx from the
 * proxy) carry their own message and must NOT be re-annotated.
 */
export function annotateFetchError(config: ScrapeConfig, error: unknown): Error {
  const err = error instanceof Error ? error : new Error(String(error))
  if (!config.url) {
    err.message = `${err.message} — this request needs a web proxy (HTML/CORS sources). Configure one in Settings > Web proxy.`
  } else {
    err.message = `${err.message} — web proxy at ${config.url} unreachable. Check the server is running, the URL, and the key in Settings > Web proxy.`
  }
  return err
}
