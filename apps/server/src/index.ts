import 'dotenv/config'
import { Hono, type Context } from 'hono'
import { cors } from 'hono/cors'
import { lookup } from 'node:dns/promises'
import { mkdir, readdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises'
import { isIP } from 'node:net'
import { join, resolve, sep } from 'node:path'
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { mergeSyncPayload, SyncPayloadSchema, type SyncPayload } from '@woyomi/core'

/**
 * Optional self-hosted backend for the web build.
 *  - POST /api/scrape  : CORS-free fetch proxy (plugins in web mode). Off by
 *    default (SCRAPE_ENABLED) so our hosted server isn't an open proxy; a
 *    self-hoster opts in and can gate it with SCRAPE_TOKEN.
 *  - GET  /api/stream  : media/image stream proxy with header forwarding & Range
 *  - GET  /api/sync/:user : export library/progress JSON
 *  - PUT  /api/sync/:user : import library/progress JSON
 *  - GET  /repo/**: serves a plugin repo (index.json + bundles) from
 *    PLUGIN_REPO_DIR, defaulting to the monorepo's plugins dist dirs.
 * Library state is kept per-user as a JSON file on disk — the app is the
 * source of truth, this is a sync bus, not a database.
 * ponytail: file-backed, single-owner. Switch to Postgres/Drizzle if
 * multi-user or higher-volume sync is ever wanted.
 */

// Read lazily so tests (+ tools) can point the repo at a fixture dir.
const repoDir = () => process.env.PLUGIN_REPO_DIR ?? resolve(import.meta.dirname ?? '.', '..', '..', '..')

// Read lazily so tests (+ tools) can point sync state at a throwaway dir.
const dataDir = () => process.env.DATA_DIR ?? './data'

// Read lazily so tests (and operators) can flip them without a restart.
const scrapeEnabled = () => process.env.SCRAPE_ENABLED === 'true'
const scrapeToken = () => {
  const value = process.env.SCRAPE_TOKEN?.trim()
  return value && value.length > 0 ? value : undefined
}
const SCRAPE_MAX_BYTES = 5 * 1024 * 1024
const SCRAPE_TIMEOUT_MS = 15_000
const MAX_REDIRECTS = 5
const MAX_REQUEST_JSON_BYTES = 1024 * 1024
const TOMBSTONE_RETENTION_MS = 180 * 24 * 60 * 60 * 1000
/** Epoch ms floor (~Sep 2001) so synthetic low timestamps in tests are untouched while real tombstones prune cleanly. */
const REAL_EPOCH_FLOOR_MS = 1_000_000_000_000

function maxSyncJsonBytes(): number {
  const raw = Number(process.env.MAX_SYNC_BYTES)
  return Number.isFinite(raw) && raw > 0 ? raw : MAX_REQUEST_JSON_BYTES
}

function allowedCorsOrigin(origin: string): string {
  const configured = process.env.CORS_ORIGIN?.trim()
  if (!configured || configured === '*') return '*'
  const list = configured
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
  return list.includes(origin) ? origin : ''
}

export type DnsResolver = (hostname: string) => Promise<string[]>
let dnsResolver: DnsResolver = async (hostname) => {
  const records = await lookup(hostname, { all: true, verbatim: true })
  return records.map((record) => record.address)
}

/** Test seam for deterministic offline DNS-SSRF testing. */
export function setDnsResolver(resolver?: DnsResolver): void {
  dnsResolver =
    resolver ??
    (async (hostname) => {
      const records = await lookup(hostname, { all: true, verbatim: true })
      return records.map((record) => record.address)
    })
}

const app = new Hono()

// The web build (dev on :1420, or any origin in production) fetches /repo,
// /api/scrape, /api/stream and /api/sync cross-origin.
app.use(
  '*',
  cors({
    origin: (origin) => allowedCorsOrigin(origin),
    allowHeaders: ['content-type', 'authorization', 'range'],
    exposeHeaders: ['content-range', 'accept-ranges', 'content-length']
  })
)

app.get('/health', (c) => c.json({ ok: true }))

// Serve the aggregate plugin repo: index.json merges each plugin package's
// dist/index.json; bundles served from their real paths. Plugin dirs are
// discovered per request so no plugin has to be hardcoded and newly added
// dirs show up without a restart; an empty/missing plugins dir serves an
// empty index.
const repoDirs = async (): Promise<string[]> => {
  const pluginsDir = join(repoDir(), 'plugins')
  try {
    const entries = await readdir(pluginsDir, { withFileTypes: true })
    return entries.filter((e) => e.isDirectory()).map((e) => join(pluginsDir, e.name, 'dist'))
  } catch {
    return []
  }
}

app.get('/repo', async (c) => {
  const merged: { plugins: unknown[] } = { plugins: [] }
  for (const dir of await repoDirs()) {
    try {
      const idx = JSON.parse(await readFile(join(dir, 'index.json'), 'utf8')) as { plugins: Array<{ file: string }> }
      merged.plugins.push(...idx.plugins.map((p) => ({ ...p, file: `/repo/${p.file}` })))
    } catch {
      /* dir may not have been built yet */
    }
  }
  return c.json(merged)
})

app.get('/repo/:file', async (c) => {
  const file = c.req.param('file')
  if (!file.endsWith('.js') && !file.endsWith('.json')) {
    return c.body('not found', 404)
  }
  for (const dir of await repoDirs()) {
    let realRoot: string
    try {
      realRoot = await realpath(dir)
    } catch {
      continue
    }
    const candidate = resolve(realRoot, file)
    if (!candidate.startsWith(realRoot + sep)) continue
    try {
      const realFile = await realpath(candidate)
      if (!realFile.startsWith(realRoot + sep)) continue
      const body = await readFile(realFile, 'utf8')
      const contentType = file.endsWith('.js') ? 'application/javascript' : 'application/json'
      return c.body(body, 200, { 'content-type': contentType, 'x-content-type-options': 'nosniff' })
    } catch {
      /* continue */
    }
  }
  return c.body('not found', 404)
})

const ScrapeBody = z
  .object({
    url: z.string().url(),
    method: z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']).default('GET'),
    headers: z.record(z.string()).default({}),
    body: z.string().optional(),
    redirect: z.enum(['follow', 'manual']).optional()
  })
  .superRefine((value, ctx) => {
    if ((value.method === 'GET' || value.method === 'HEAD') && value.body !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['body'],
        message: `${value.method} requests cannot include a body`
      })
    }
  })

/** Constant-time token comparison (hashing both sides equalizes lengths first). */
function safeTokenEqual(expected: string, provided: string | undefined): boolean {
  if (provided === undefined || provided.length === 0) return false
  const a = createHash('sha256').update(expected).digest()
  const b = createHash('sha256').update(provided).digest()
  return timingSafeEqual(a, b)
}

function bearerToken(header: string | undefined): string | undefined {
  const match = /^Bearer (.+)$/i.exec(header ?? '')
  return match?.[1]
}

/**
 * Scrape/stream gate: compares SCRAPE_TOKEN against the Authorization header,
 * and optionally (ONLY for `/api/stream`, because `<video>`/`<img>` cannot
 * send headers) the `?token=` query param. Comparisons are constant-time.
 */
function scrapeAuthorized(c: Context, allowQueryToken = false): boolean {
  const token = scrapeToken()
  if (!token) return true
  if (safeTokenEqual(token, bearerToken(c.req.header('authorization')))) return true
  return allowQueryToken && safeTokenEqual(token, c.req.query('token'))
}

/**
 * Request headers that must never be forwarded upstream: they would corrupt
 * the request framing, impersonate the upstream host, or leak the proxy's own
 * credentials. Applied case-insensitively.
 */
const STRIPPED_REQUEST_HEADERS = new Set([
  'host',
  'content-length',
  'authorization',
  'connection',
  'transfer-encoding',
  'te',
  'keep-alive',
  'upgrade',
  'proxy-authorization',
  'proxy-connection'
])

/** Response headers that must never be echoed back to the caller. */
const STRIPPED_RESPONSE_HEADERS = new Set([
  'transfer-encoding',
  'connection',
  'set-cookie',
  'set-cookie2',
  'content-encoding',
  'access-control-allow-origin',
  'access-control-allow-credentials',
  'access-control-allow-headers',
  'access-control-allow-methods',
  'access-control-expose-headers'
])

function forwardRequestHeaders(headers: Record<string, string>): Record<string, string> {
  const up: Record<string, string> = { 'user-agent': 'woyomi/0.1 (+web)' }
  for (const [k, v] of Object.entries(headers)) {
    const lk = k.toLowerCase()
    if (STRIPPED_REQUEST_HEADERS.has(lk)) continue
    if (typeof v !== 'string') continue
    up[lk] = v
  }
  return up
}

function forwardResponseHeaders(res: Response): Record<string, string> {
  const out: Record<string, string> = {}
  const wasEncoded = res.headers.has('content-encoding')
  res.headers.forEach((v, k) => {
    const lk = k.toLowerCase()
    if (STRIPPED_RESPONSE_HEADERS.has(lk)) return
    if (wasEncoded && lk === 'content-length') return
    out[k] = v
  })
  return out
}

/** Safe MIME allowlist for `/api/stream` so active HTML/SVG/JS never runs on the server origin. */
function safeStreamContentType(raw: string | null): string {
  if (!raw) return 'application/octet-stream'
  const mime = raw.split(';')[0]?.trim().toLowerCase() ?? ''
  if (!mime || !mime.includes('/')) return 'application/octet-stream'
  if (mime.startsWith('image/')) {
    return mime === 'image/svg+xml' ? 'application/octet-stream' : raw
  }
  if (mime.startsWith('video/') || mime.startsWith('audio/')) return raw
  if (
    mime === 'text/plain' ||
    mime === 'text/vtt' ||
    mime === 'application/octet-stream' ||
    mime === 'application/x-mpegurl' ||
    mime === 'application/vnd.apple.mpegurl' ||
    mime === 'application/dash+xml'
  ) {
    return raw
  }
  return 'application/octet-stream'
}

const ALLOWED_STREAM_RESPONSE_HEADERS = new Set([
  'content-range',
  'accept-ranges',
  'etag',
  'last-modified',
  'cache-control'
])

function buildStreamResponseHeaders(res: Response, overrideContentType?: string): Record<string, string> {
  const out: Record<string, string> = {
    'content-type': overrideContentType ?? safeStreamContentType(res.headers.get('content-type')),
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; sandbox"
  }
  const wasEncoded = res.headers.has('content-encoding')
  res.headers.forEach((v, k) => {
    const lk = k.toLowerCase()
    if (ALLOWED_STREAM_RESPONSE_HEADERS.has(lk)) {
      out[lk] = v
    } else if (!wasEncoded && lk === 'content-length') {
      out[lk] = v
    }
  })
  return out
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

function isSameSiteUrl(candidate: URL, reference: URL): boolean {
  if (candidate.origin === reference.origin) return true
  const siteA = registrableSiteKey(candidate.hostname)
  const siteB = registrableSiteKey(reference.hostname)
  return siteA !== undefined && siteA === siteB
}

function isHlsResponse(target: URL, contentType: string | null): boolean {
  const mime = contentType?.split(';')[0]?.trim().toLowerCase() ?? ''
  if (mime === 'application/vnd.apple.mpegurl' || mime === 'application/x-mpegurl') return true
  return /\.m3u8$/i.test(target.pathname)
}

/**
 * Rewrite an HLS playlist server-side so native HLS players (iOS Safari) and
 * same-site multi-CDN streams resolve all variant/segment/key URIs back through
 * `/api/stream`. Unrelated third-party origins stay direct so caller headers
 * (e.g. Cookie/Referer) are never forwarded to foreign domains.
 */
function rewriteServerHlsPlaylist(
  playlist: string,
  targetUrl: string,
  headersJson: string | undefined,
  token: string | undefined
): string {
  let reference: URL
  try {
    reference = new URL(targetUrl)
  } catch {
    return playlist
  }
  const wrap = (uri: string): string => {
    let resolved: URL
    try {
      resolved = /^[a-z][a-z0-9+.-]*:/i.test(uri) ? new URL(uri) : new URL(uri, reference)
    } catch {
      return uri
    }
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return uri
    if (!isSameSiteUrl(resolved, reference)) return uri
    const params = new URLSearchParams()
    params.set('url', resolved.toString())
    if (headersJson) params.set('headers', headersJson)
    if (token) params.set('token', token)
    return `/api/stream?${params.toString()}`
  }

  return playlist
    .split('\n')
    .map((line) => {
      const trimmed = line.trim()
      if (!trimmed) return line
      if (trimmed.startsWith('#')) {
        return line.replace(/URI="([^"]*)"/g, (match, uri: string) => (uri ? `URI="${wrap(uri)}"` : match))
      }
      return wrap(trimmed)
    })
    .join('\n')
}

/**
 * Read a JSON body with a size cap. Returns `tooLarge` for oversized bodies
 * and `undefined` for malformed JSON so handlers can answer 400/413 instead
 * of crashing with an unhandled parse error.
 */
async function readJsonBody(c: Context, maxBytes = MAX_REQUEST_JSON_BYTES): Promise<{ value: unknown } | { tooLarge: true } | undefined> {
  const declared = Number(c.req.header('content-length') ?? '0')
  if (Number.isFinite(declared) && declared > maxBytes) return { tooLarge: true }
  const reader = c.req.raw.body?.getReader()
  if (!reader) return undefined
  const chunks: Uint8Array[] = []
  let bytes = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > maxBytes) {
        await reader.cancel()
        return { tooLarge: true }
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const text = Buffer.concat(chunks, bytes).toString('utf8')
  try {
    return { value: JSON.parse(text) }
  } catch {
    return undefined
  }
}

class ResponseTooLargeError extends Error {}

function isValidUsername(user: string): boolean {
  return user.length >= 1 && user.length <= 128 && !/[\0\r\n]/.test(user)
}

function syncFile(user: string): string {
  // Encode the route parameter before using it as a filename. This preserves
  // existing simple usernames while making separators and traversal segments inert.
  return join(dataDir(), `${encodeURIComponent(user)}.json`)
}

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.')
  if (parts.length !== 4) return false
  const octets = parts.map((p) => Number(p))
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false
  const [a, b] = octets as [number, number, number, number]
  return (
    a === 0 || // 0.0.0.0/8
    a === 10 || // 10.0.0.0/8
    (a === 100 && b >= 64 && b <= 127) || // 100.64.0.0/10 (CGNAT / Tailscale)
    a === 127 || // 127.0.0.0/8 (loopback)
    (a === 169 && b === 254) || // 169.254.0.0/16 (link-local / cloud metadata)
    (a === 172 && b >= 16 && b <= 31) || // 172.16.0.0/12
    (a === 192 && b === 168) || // 192.168.0.0/16
    (a === 198 && (b === 18 || b === 19)) || // 198.18.0.0/15 (benchmarking)
    a >= 224 // multicast (224.0.0.0/4) + reserved/broadcast (240.0.0.0/4)
  )
}

export function isPrivateIp(rawIp: string): boolean {
  const host = rawIp.toLowerCase().replace(/^\[|\]$/g, '').split('%')[0] ?? ''
  if (!host) return true
  if (isPrivateIpv4(host)) return true

  // IPv4-mapped (::ffff:a.b.c.d / ::ffff:7f00:1) and NAT64 (64:ff9b::...)
  const mapped = host.match(/^(?:(?:::ffff:)|64:ff9b::)(.+)$/)
  if (mapped) {
    const tail = mapped[1]!
    if (tail.includes('.')) {
      if (isPrivateIpv4(tail)) return true
    } else {
      const parts = tail.split(':')
      const hi = parts.length >= 2 ? parts.at(-2)! : '0'
      const lo = parts.at(-1) ?? '0'
      const h = Number.parseInt(hi, 16)
      const l = Number.parseInt(lo, 16)
      if (!Number.isNaN(h) && !Number.isNaN(l)) {
        const ipv4 = `${(h >> 8) & 255}.${h & 255}.${(l >> 8) & 255}.${l & 255}`
        if (isPrivateIpv4(ipv4)) return true
      }
    }
    // Conservatively block all ::ffff: mapped IPv6 addresses.
    if (host.startsWith('::ffff:')) return true
  }

  if (host.includes(':')) {
    if (
      host === '::' ||
      host === '::1' ||
      host.startsWith('::') ||
      host.startsWith('fc') ||
      host.startsWith('fd') ||
      /^fe[89ab]/.test(host) || // fe80::/10 link-local
      host.startsWith('ff') || // ff00::/8 multicast
      host.startsWith('64:ff9b:1:') // local-use NAT64
    ) {
      return true
    }
  }

  return false
}

/**
 * Reject loopback/private/link-local targets so the proxy can't be used to
 * hit the host's own network. Also paired with DNS resolution in `assertPublicTarget`.
 */
export function isPrivateTarget(url: URL): boolean {
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
  if (!host || host === 'localhost' || host.endsWith('.localhost')) return true
  return isPrivateIp(host)
}

async function assertPublicTarget(target: URL): Promise<void> {
  if (target.protocol !== 'https:' && target.protocol !== 'http:') {
    throw new Error('only http(s) targets are allowed')
  }
  if (isPrivateTarget(target)) {
    throw new Error('private targets are not allowed')
  }
  const bareHost = target.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '')
  if (isIP(bareHost) !== 0) return
  const addresses = await dnsResolver(bareHost)
  if (addresses.length === 0) throw new Error('unable to resolve upstream host')
  for (const addr of addresses) {
    if (isPrivateIp(addr)) throw new Error('private targets are not allowed')
  }
}

async function fetchPublic(
  url: string,
  init: RequestInit,
  opts?: { redirect?: 'follow' | 'manual' }
): Promise<Response> {
  let currentUrl = url
  const { body: initialBody, headers: initialHeaders, method: initialMethod, ...restInit } = init
  let currentMethod = (initialMethod ?? 'GET').toUpperCase()
  let currentBody = initialBody
  const currentHeaders: Record<string, string> =
    initialHeaders && !Array.isArray(initialHeaders) && !(initialHeaders instanceof Headers)
      ? { ...(initialHeaders as Record<string, string>) }
      : {}

  for (let redirectCount = 0; ; redirectCount += 1) {
    const target = new URL(currentUrl)
    await assertPublicTarget(target)

    const response = await fetch(currentUrl, {
      ...restInit,
      method: currentMethod,
      headers: currentHeaders,
      ...(currentBody !== undefined ? { body: currentBody } : {}),
      redirect: 'manual'
    })
    if (opts?.redirect === 'manual') return response
    if (response.status < 300 || response.status >= 400) return response

    const location = response.headers.get('location')
    if (!location) return response
    if (redirectCount >= MAX_REDIRECTS) throw new Error('too many upstream redirects')
    await response.body?.cancel()

    const nextTarget = new URL(location, target)
    // Per Fetch/HTTP spec: 303 (and 301/302 for POST) switch to GET without body.
    if (response.status === 303 || ((response.status === 301 || response.status === 302) && currentMethod === 'POST')) {
      currentMethod = 'GET'
      currentBody = undefined
      delete currentHeaders['content-type']
      delete currentHeaders['content-length']
    }
    // Strip credentials across origin boundaries.
    if (nextTarget.origin !== target.origin) {
      delete currentHeaders.cookie
      delete currentHeaders.authorization
      delete currentHeaders['proxy-authorization']
    }
    currentUrl = nextTarget.toString()
  }
}

async function readCappedBody(response: Response): Promise<string> {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let size = 0
  let text = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return text + decoder.decode()
      size += value.byteLength
      if (size > SCRAPE_MAX_BYTES) throw new ResponseTooLargeError('upstream response too large')
      text += decoder.decode(value, { stream: true })
    }
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

app.post('/api/scrape', async (c) => {
  if (!scrapeEnabled()) return c.json({ error: 'scrape proxy disabled' }, 403)
  if (!scrapeAuthorized(c, false)) return c.json({ error: 'unauthorized' }, 401)

  const body = await readJsonBody(c)
  if (body === undefined) return c.json({ error: 'malformed JSON body' }, 400)
  if ('tooLarge' in body) return c.json({ error: 'request body too large' }, 413)

  const parsed = ScrapeBody.safeParse(body.value)
  if (!parsed.success) return c.json({ error: parsed.error.message }, 400)

  const { url, method, headers, body: upBody, redirect } = parsed.data
  const target = new URL(url)
  if (target.protocol !== 'https:' && target.protocol !== 'http:') {
    return c.json({ error: 'only http(s) targets are allowed' }, 400)
  }
  if (isPrivateTarget(target)) return c.json({ error: 'private targets are not allowed' }, 400)

  // Strip hop-by-hop/forbidden headers that would corrupt the upstream request
  // (see STRIPPED_REQUEST_HEADERS); content-length is set by fetch for the body.
  const upHeaders = forwardRequestHeaders(headers)

  let res: Response
  try {
    res = await fetchPublic(
      url,
      {
        method,
        headers: upHeaders,
        ...(upBody !== undefined ? { body: upBody } : {}),
        signal: AbortSignal.timeout(SCRAPE_TIMEOUT_MS)
      },
      { redirect }
    )
  } catch (error) {
    if (error instanceof ResponseTooLargeError) return c.json({ error: error.message }, 413)
    return c.json({ error: 'upstream request failed or timed out' }, 502)
  }
  const outHeaders = forwardResponseHeaders(res)
  let text: string
  try {
    text = await readCappedBody(res)
  } catch (error) {
    if (error instanceof ResponseTooLargeError) return c.json({ error: error.message }, 413)
    return c.json({ error: 'failed to read upstream response' }, 502)
  }
  return c.json({ status: res.status, headers: outHeaders, body: text })
})

/**
 * Stream media for the web build: applies caller-supplied headers (e.g. a
 * Referer) and forwards Range for <video> seeking. Gated
 * like /api/scrape (SCRAPE_ENABLED + optional SCRAPE_TOKEN via ?token=).
 * <video> can't send headers, so the token travels in the query string.
 * ponytail: token-in-query is a log smell; fine for a personal self-hosted box.
 * Reuses the scrape proxy's SSRF guard verbatim.
 */
app.get('/api/stream', async (c) => {
  if (!scrapeEnabled()) return c.json({ error: 'scrape proxy disabled' }, 403)
  if (!scrapeAuthorized(c, true)) return c.json({ error: 'unauthorized' }, 401)

  const target = c.req.query('url')
  const headersJson = c.req.query('headers')
  const queryToken = c.req.query('token')
  if (!target) return c.json({ error: 'missing url param' }, 400)
  let parsedTarget: URL
  try {
    parsedTarget = new URL(target)
  } catch {
    return c.json({ error: 'bad url param' }, 400)
  }
  if (parsedTarget.protocol !== 'https:' && parsedTarget.protocol !== 'http:') {
    return c.json({ error: 'only http(s) targets are allowed' }, 400)
  }
  if (isPrivateTarget(parsedTarget)) return c.json({ error: 'private targets are not allowed' }, 400)

  let headers: Record<string, string> = {}
  if (headersJson) {
    try {
      const parsed = JSON.parse(headersJson)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        headers = Object.fromEntries(Object.entries(parsed).filter(([, v]) => typeof v === 'string')) as Record<string, string>
      }
    } catch {
      return c.json({ error: 'bad headers param' }, 400)
    }
  }

  const upHeaders = forwardRequestHeaders(headers)
  const range = c.req.header('range')

  // Abort if the client disconnects OR if upstream takes too long to return
  // response headers. The connect timer is cleared as soon as headers arrive so
  // long-running video streams stay open indefinitely.
  const controller = new AbortController()
  const onClientAbort = () => controller.abort()
  c.req.raw.signal.addEventListener('abort', onClientAbort, { once: true })
  const connectTimer = setTimeout(() => controller.abort(), SCRAPE_TIMEOUT_MS)

  let res: Response
  try {
    res = await fetchPublic(target, {
      method: 'GET',
      headers: range ? { ...upHeaders, range } : upHeaders,
      signal: controller.signal
    })
  } catch {
    clearTimeout(connectTimer)
    c.req.raw.signal.removeEventListener('abort', onClientAbort)
    return c.json({ error: 'upstream request failed or timed out' }, 502)
  }
  clearTimeout(connectTimer)

  if (res.status === 204 || res.status === 205 || res.status === 304) {
    c.req.raw.signal.removeEventListener('abort', onClientAbort)
    return c.body(null, res.status as never, buildStreamResponseHeaders(res))
  }

  // Rewrite HLS playlists server-side so native HLS (iOS Safari) and same-site
  // multi-CDN segments resolve through `/api/stream` with the same headers/token.
  let finalUrl = parsedTarget
  if (res.url) {
    try {
      finalUrl = new URL(res.url)
    } catch {
      /* keep parsedTarget */
    }
  }
  if (res.status === 200 && isHlsResponse(finalUrl, res.headers.get('content-type'))) {
    try {
      const text = await readCappedBody(res)
      const rewritten = rewriteServerHlsPlaylist(text, finalUrl.toString(), headersJson, queryToken)
      const outHeaders = buildStreamResponseHeaders(res, 'application/vnd.apple.mpegurl; charset=utf-8')
      delete outHeaders['content-length']
      return c.body(rewritten, 200, outHeaders)
    } catch (error) {
      if (error instanceof ResponseTooLargeError) return c.json({ error: error.message }, 413)
      return c.json({ error: 'failed to read upstream playlist' }, 502)
    } finally {
      c.req.raw.signal.removeEventListener('abort', onClientAbort)
    }
  }

  const outHeaders = buildStreamResponseHeaders(res)
  if (!res.body) {
    c.req.raw.signal.removeEventListener('abort', onClientAbort)
    return c.json({ error: 'upstream returned no body' }, 502)
  }
  return c.body(res.body as ReadableStream, res.status as never, outHeaders)
})

function authed(c: { req: { header: (k: string) => string | undefined } }): boolean {
  const token = process.env.SYNC_TOKEN?.trim()
  return token !== undefined && token.length > 0 && safeTokenEqual(token, bearerToken(c.req.header('authorization')))
}

const EMPTY_PAYLOAD: SyncPayload = {
  version: 1,
  entries: [],
  progress: [],
  history: [],
  tombstones: { entries: [], progress: [], history: [] }
}

/**
 * Read a user's stored payload, validating its shape. A missing file is an
 * empty payload; corrupt JSON/schema is quarantined (renamed, not overwritten).
 * Transient filesystem errors (EACCES, EMFILE, EBUSY, EIO) are rethrown so the
 * server responds 500 instead of wiping healthy user state.
 */
async function readStoredPayload(user: string): Promise<SyncPayload> {
  const file = syncFile(user)
  let raw: string
  try {
    raw = await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return EMPTY_PAYLOAD
    throw error
  }
  try {
    const parsed = SyncPayloadSchema.safeParse(JSON.parse(raw))
    if (parsed.success) return parsed.data
    console.warn(`woyomi server: invalid payload shape in ${file}; quarantining`)
  } catch {
    console.warn(`woyomi server: unreadable sync file ${file}; quarantining`)
  }
  await rename(file, `${file}.corrupt-${Date.now()}`).catch(() => undefined)
  return EMPTY_PAYLOAD
}

/** Write the payload atomically (tmp + rename) so a crash can't leave a half-written file. */
async function writeStoredPayload(user: string, payload: SyncPayload): Promise<void> {
  const file = syncFile(user)
  await mkdir(dataDir(), { recursive: true })
  const tmp = `${file}.tmp-${Date.now()}-${randomUUID()}`
  try {
    await writeFile(tmp, JSON.stringify(payload))
    await rename(tmp, file)
  } catch (error) {
    await unlink(tmp).catch(() => undefined)
    throw error
  }
}

// Per-user in-process lock: concurrent PUTs serialize instead of losing updates
// (read-modify-write must not interleave). ponytail: single-process only.
const userLocks = new Map<string, Promise<void>>()
function withUserLock<T>(user: string, fn: () => Promise<T>): Promise<T> {
  const prev = userLocks.get(user) ?? Promise.resolve()
  const next = prev.then(fn, fn)
  const tail = next.then(
    () => undefined,
    () => undefined
  )
  userLocks.set(user, tail)
  void tail.finally(() => {
    if (userLocks.get(user) === tail) userLocks.delete(user)
  })
  return next
}

/**
 * Order-independent, idempotent merge of two library snapshots (the stored one
 * and a client's full export). Single implementation lives in @woyomi/core so
 * every client applies identical semantics. Exported under the historical name
 * for tests and callers.
 */
export const mergeLibraries = mergeSyncPayload

function pruneAgedEpochTombstones(payload: SyncPayload, now: number): SyncPayload {
  const cutoff = now - TOMBSTONE_RETENTION_MS
  const keep = (t: { deletedAt: number }) => t.deletedAt < REAL_EPOCH_FLOOR_MS || t.deletedAt >= cutoff
  return {
    ...payload,
    tombstones: {
      entries: payload.tombstones.entries.filter(keep),
      progress: payload.tombstones.progress.filter(keep),
      history: payload.tombstones.history.filter(keep)
    }
  }
}

app.get('/api/sync/:user', async (c) => {
  if (!authed(c)) return c.json({ error: 'unauthorized' }, 401)
  const user = c.req.param('user')
  if (!isValidUsername(user)) return c.json({ error: 'invalid user' }, 400)
  return c.json(await readStoredPayload(user))
})

app.put('/api/sync/:user', async (c) => {
  if (!authed(c)) return c.json({ error: 'unauthorized' }, 401)
  const user = c.req.param('user')
  if (!isValidUsername(user)) return c.json({ error: 'invalid user' }, 400)
  const body = await readJsonBody(c, maxSyncJsonBytes())
  if (body === undefined) return c.json({ error: 'malformed JSON body' }, 400)
  if ('tooLarge' in body) return c.json({ error: 'request body too large' }, 413)
  const parsed = SyncPayloadSchema.safeParse(body.value)
  if (!parsed.success) return c.json({ error: parsed.error.message }, 400)
  const merged = await withUserLock(user, async () => {
    const stored = await readStoredPayload(user)
    const result = pruneAgedEpochTombstones(mergeSyncPayload(stored, parsed.data), Date.now())
    await writeStoredPayload(user, result)
    return result
  })
  return c.json(merged)
})

export const server = app

const isDirectEntry =
  (import.meta as { main?: boolean }).main === true ||
  (Boolean(process.argv[1]) && fileURLToPath(import.meta.url) === resolve(process.argv[1]!))

if (isDirectEntry) {
  const port = Number(process.env.PORT ?? 8787)
  const { serve } = await import('@hono/node-server')
  serve({ fetch: app.fetch, port }, (info) => {
    console.log(`woyomi server on http://localhost:${info.port}`)
  })
}
