import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'
import { accessSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { server, isPrivateTarget, mergeLibraries, setDnsResolver } from './index'
import type { LibraryEntry, SyncPayload } from '@woyomi/core'

const TOKEN = 'test-sync-token'

const originalDataDir = process.env.DATA_DIR
const originalSyncToken = process.env.SYNC_TOKEN

beforeEach(() => {
  process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'woyomi-server-test-'))
  process.env.SYNC_TOKEN = TOKEN
})
afterEach(() => {
  if (process.env.DATA_DIR) rmSync(process.env.DATA_DIR, { recursive: true, force: true })
  if (originalDataDir === undefined) delete process.env.DATA_DIR
  else process.env.DATA_DIR = originalDataDir
  if (originalSyncToken === undefined) delete process.env.SYNC_TOKEN
  else process.env.SYNC_TOKEN = originalSyncToken
})

function entry(id: string, status = 'reading', updatedAt = 10): LibraryEntry {
  return {
    media: { id, title: id, mediaId: id, sourceId: 's', type: 'manga' },
    status: status as LibraryEntry['status'],
    addedAt: updatedAt,
    updatedAt
  }
}

function payload(overrides: Partial<SyncPayload> = {}): SyncPayload {
  return { version: 1, entries: [], progress: [], history: [], tombstones: { entries: [], progress: [], history: [] }, ...overrides }
}

describe('sync api', () => {
  it('requires auth', async () => {
    const res = await server.request('/api/sync/bob')
    expect(res.status).toBe(401)
  })

  it.each(['bearer', 'BEARER', 'bEaReR'])('accepts the %s auth scheme', async (scheme) => {
    const res = await server.request('/api/sync/bob', { headers: { authorization: `${scheme} ${TOKEN}` } })
    expect(res.status).toBe(200)
  })

  it('caps multibyte request bodies by bytes without content-length', async () => {
    const body = JSON.stringify({ padding: '界'.repeat(400_000) })
    expect(body.length).toBeLessThan(1024 * 1024)
    const res = await server.request('/api/sync/bob', {
      method: 'PUT',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body
    })
    expect(res.status).toBe(413)
  })

  it('stops reading a streamed body once the byte limit is exceeded', async () => {
    const cancel = vi.fn()
    const body = new ReadableStream<Uint8Array>({
      pull(controller) { controller.enqueue(new Uint8Array(600_000)) },
      cancel
    })
    const request = new Request('http://localhost/api/sync/bob', {
      method: 'PUT', headers: { authorization: `Bearer ${TOKEN}` }, body,
      duplex: 'half'
    } as RequestInit)
    const res = await server.request(request)
    expect(res.status).toBe(413)
    expect(cancel).toHaveBeenCalled()
  })

  it('round-trips library json with auth', async () => {
    const put = await server.request(`/api/sync/bob`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify(
        payload({
          entries: [entry('s/1', 'reading', 1)],
          history: [{ media: { id: 's/1', mediaId: '1', sourceId: 's', title: 'T', type: 'manga' }, episode: { id: 'e/1', number: 1, mediaId: '1' }, openedAt: 2 }]
        })
      )
    })
    expect(put.status).toBe(200)

    const get = await server.request(`/api/sync/bob`, { headers: { authorization: `Bearer ${TOKEN}` } })
    const data = (await get.json()) as { entries: Array<{ media: { title: string } }>; history: Array<{ openedAt: number }> }
    expect(data.entries[0]?.media.title).toBe('s/1')
    expect(data.history[0]?.openedAt).toBe(2)
  })

  it('returns the merged payload from PUT', async () => {
    const res = await server.request(`/api/sync/carol`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify(payload({ entries: [entry('s/1', 'reading', 5)] }))
    })
    expect(res.status).toBe(200)
    const data = (await res.json()) as SyncPayload
    expect(data.entries.map((e) => e.media.id)).toEqual(['s/1'])
    expect(data.tombstones.entries).toEqual([])
  })

  it('rejects sync when no token is configured', async () => {
    delete process.env.SYNC_TOKEN
    const res = await server.request('/api/sync/bob', { headers: { authorization: `Bearer ${TOKEN}` } })
    expect(res.status).toBe(401)
  })

  it('does not allow the user route to escape the data directory', async () => {
    const outsideName = `woyomi-sync-${Date.now()}`
    const user = `../${outsideName}`
    const res = await server.request(`/api/sync/${encodeURIComponent(user)}`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify(payload())
    })
    expect(res.status).toBe(200)
    expect(() => accessSync(join(process.env.DATA_DIR!, '..', `${outsideName}.json`))).toThrow()
  })

  it('answers 400 on malformed JSON bodies', async () => {
    const res = await server.request('/api/sync/bob', {
      method: 'PUT',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: '{oops'
    })
    expect(res.status).toBe(400)
  })

  it('rejects sync payloads with malformed rows', async () => {
    const res = await server.request('/api/sync/bob', {
      method: 'PUT',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ entries: [{ media: { id: 1 } }] })
    })
    expect(res.status).toBe(400)
  })

  it('serializes concurrent PUTs without losing updates', async () => {
    const put = (id: string) =>
      server.request('/api/sync/bob', {
        method: 'PUT',
        headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify(payload({ entries: [entry(id, 'reading', 5)] }))
      })
    await Promise.all([put('s/1'), put('s/2'), put('s/3')])
    const get = await server.request('/api/sync/bob', { headers: { authorization: `Bearer ${TOKEN}` } })
    const data = (await get.json()) as SyncPayload
    expect(data.entries.map((e) => e.media.id).sort()).toEqual(['s/1', 's/2', 's/3'])
  })

  it('quarantines corrupt stored state instead of overwriting it', async () => {
    const dir = process.env.DATA_DIR!
    const file = join(dir, `${encodeURIComponent('bob')}.json`)
    writeFileSync(file, '{not json')

    const get = await server.request('/api/sync/bob', { headers: { authorization: `Bearer ${TOKEN}` } })
    expect(get.status).toBe(200)
    expect(((await get.json()) as SyncPayload).entries).toEqual([])

    expect(() => accessSync(file)).toThrow()
    expect(readdirSync(dir).some((name) => name.startsWith('bob.json.corrupt-'))).toBe(true)
  })
})

describe('mergeLibraries', () => {
  it('keeps the newest progress snapshot across devices', () => {
    const prev = payload({ progress: [{ mediaId: 's/1', seenEpisodeIds: ['e1'], updatedAt: 1 }] })
    const inc = payload({ progress: [{ mediaId: 's/1', seenEpisodeIds: ['e2'], updatedAt: 2 }] })
    const merged = mergeLibraries(prev, inc)
    expect(merged.progress).toEqual([{ mediaId: 's/1', seenEpisodeIds: ['e2'], updatedAt: 2 }])
  })

  it('keeps the entry with the newer updatedAt', () => {
    const prev = payload({ entries: [entry('s/1', 'reading', 5)] })
    const inc = payload({ entries: [entry('s/1', 'completed', 10)] })
    const merged = mergeLibraries(prev, inc)
    expect(merged.entries[0]?.status).toBe('completed')
  })

  it('a newer tombstone beats an older live entry', () => {
    const prev = payload({ entries: [entry('s/1', 'reading', 5)] })
    const inc = payload({ tombstones: { entries: [{ id: 's/1', deletedAt: 10 }] } })
    const merged = mergeLibraries(prev, inc)
    expect(merged.entries).toEqual([])
    expect(merged.tombstones.entries).toEqual([{ id: 's/1', deletedAt: 10 }])
  })

  it('a newer re-add beats an older tombstone', () => {
    const prev = payload({ tombstones: { entries: [{ id: 's/1', deletedAt: 5 }] } })
    const inc = payload({ entries: [entry('s/1', 'reading', 10)] })
    const merged = mergeLibraries(prev, inc)
    expect(merged.entries.map((e) => e.media.id)).toEqual(['s/1'])
    expect(merged.tombstones.entries).toEqual([])
  })

  it('keeps history by max openedAt', () => {
    const prev = payload({ history: [{ media: { id: 's/1', mediaId: '1', sourceId: 's', title: 'T', type: 'manga' }, episode: { id: 'e/1', number: 1, mediaId: '1' }, openedAt: 5 }] })
    const inc = payload({ history: [{ media: { id: 's/1', mediaId: '1', sourceId: 's', title: 'T', type: 'manga' }, episode: { id: 'e/1', number: 1, mediaId: '1' }, openedAt: 10 }] })
    const merged = mergeLibraries(prev, inc)
    expect(merged.history[0]?.openedAt).toBe(10)
  })

  it('a history tombstone removes the row when newer than openedAt', () => {
    const prev = payload({ history: [{ media: { id: 's/1', mediaId: '1', sourceId: 's', title: 'T', type: 'manga' }, episode: { id: 'e/1', number: 1, mediaId: '1' }, openedAt: 5 }] })
    const inc = payload({ tombstones: { history: [{ id: 'e/1', deletedAt: 10 }] } })
    const merged = mergeLibraries(prev, inc)
    expect(merged.history).toEqual([])
  })

  it('keeps the entry from an empty stored state', () => {
    const merged = mergeLibraries(payload(), payload({ entries: [entry('s/1')] }))
    expect(merged.entries).toHaveLength(1)
  })

  it('a progress tombstone removes the row when newer than updatedAt', () => {
    const prev = payload({ progress: [{ mediaId: 's/1', seenEpisodeIds: ['e1'], updatedAt: 5 }] })
    const inc = payload({ tombstones: { progress: [{ id: 's/1', deletedAt: 10 }] } })
    const merged = mergeLibraries(prev, inc)
    expect(merged.progress).toEqual([])
  })
})

describe('scrape proxy guardrails', () => {
  const originalFetch = globalThis.fetch
  const originalScrapeEnabled = process.env.SCRAPE_ENABLED
  const originalScrapeToken = process.env.SCRAPE_TOKEN

  beforeEach(() => {
    setDnsResolver(async () => ['93.184.216.34'])
    globalThis.fetch = vi.fn(async () => new Response('Example Domain', { status: 200 }))
    process.env.SCRAPE_ENABLED = 'true'
    delete process.env.SCRAPE_TOKEN
  })
  afterEach(() => {
    setDnsResolver(undefined)
    globalThis.fetch = originalFetch
    process.env.SCRAPE_ENABLED = originalScrapeEnabled
    if (originalScrapeToken === undefined) delete process.env.SCRAPE_TOKEN
    else process.env.SCRAPE_TOKEN = originalScrapeToken
    vi.restoreAllMocks()
  })

  it('proxies an http(s) target when enabled and returns the body', async () => {
    const res = await server.request('/api/scrape', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/' })
    })
    expect(res.status).toBe(200)
    const data = (await res.json()) as { status: number; body: string }
    expect(data.status).toBe(200)
    expect(data.body).toContain('Example Domain')
  })

  it('requires the token when SCRAPE_TOKEN is set', async () => {
    process.env.SCRAPE_TOKEN = 'secret'
    const noAuth = await server.request('/api/scrape', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/' })
    })
    expect(noAuth.status).toBe(401)

    const ok = await server.request('/api/scrape', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer secret' },
      body: JSON.stringify({ url: 'https://example.com/' })
    })
    expect(ok.status).toBe(200)
  })

  it('rejects a response larger than the size cap', async () => {
    globalThis.fetch = vi.fn(async () => new Response('x'.repeat(6 * 1024 * 1024), { status: 200 }))
    const res = await server.request('/api/scrape', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/' })
    })
    expect(res.status).toBe(413)
  })

  it('rejects redirects to private targets', async () => {
    globalThis.fetch = vi.fn(async () => new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/' } }))
    const res = await server.request('/api/scrape', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/' })
    })
    expect(res.status).toBe(502)
    expect(globalThis.fetch).toHaveBeenCalledTimes(1)
  })

  it('rejects loopback and private targets before fetching', () => {
    expect(isPrivateTarget(new URL('http://localhost:8787/x'))).toBe(true)
    expect(isPrivateTarget(new URL('http://127.0.0.1/x'))).toBe(true)
    expect(isPrivateTarget(new URL('http://10.0.0.5/x'))).toBe(true)
    expect(isPrivateTarget(new URL('http://192.168.1.1/x'))).toBe(true)
    expect(isPrivateTarget(new URL('http://172.16.0.1/x'))).toBe(true)
    expect(isPrivateTarget(new URL('http://[::1]/x'))).toBe(true)
    expect(isPrivateTarget(new URL('http://169.254.169.254/x'))).toBe(true)
    expect(isPrivateTarget(new URL('https://example.com/'))).toBe(false)
  })

  it('blocks IPv4-mapped and NAT64 targets that embed a private IPv4', () => {
    expect(isPrivateTarget(new URL('http://[::ffff:127.0.0.1]/x'))).toBe(true)
    expect(isPrivateTarget(new URL('http://[::ffff:192.168.1.1]/x'))).toBe(true)
    expect(isPrivateTarget(new URL('http://[64:ff9b::7f00:1]/x'))).toBe(true)
    expect(isPrivateTarget(new URL('http://[64:ff9b::c0a8:101]/x'))).toBe(true)
    // mapped PUBLIC addresses are conservatively blocked too (safe direction)
    expect(isPrivateTarget(new URL('http://[::ffff:8.8.8.8]/x'))).toBe(true)
  })

  it('rejects non-http(s) targets', async () => {
    const res = await server.request('/api/scrape', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'ftp://example.com/x' })
    })
    expect(res.status).toBe(400)
  })

  it('rejects a private target through the endpoint', async () => {
    const res = await server.request('/api/scrape', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'http://127.0.0.1:8787/health' })
    })
    expect(res.status).toBe(400)
  })

  it('returns 403 when disabled', async () => {
    process.env.SCRAPE_ENABLED = 'false'
    const res = await server.request('/api/scrape', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/' })
    })
    expect(res.status).toBe(403)
  })

  it('passes through an upstream non-2xx status as {status}', async () => {
    globalThis.fetch = vi.fn(async () => new Response('not found', { status: 404 }))
    const res = await server.request('/api/scrape', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/missing' })
    })
    expect(res.status).toBe(200)
    const data = (await res.json()) as { status: number; body: string }
    expect(data.status).toBe(404)
    expect(data.body).toBe('not found')
  })

  it('strips content-length/host/authorization from forwarded headers', async () => {
    const fetchMock = vi.fn(async () => new Response('ok', { status: 200 }))
    globalThis.fetch = fetchMock
    await server.request('/api/scrape', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        url: 'https://example.com/',
        headers: { 'content-length': '999', host: 'evil.test', authorization: 'Bearer evil', 'x-plugin': '1' }
      })
    })
    const [, init] = fetchMock.mock.calls[0]! as unknown as [string, RequestInit]
    const sent = (init.headers ?? {}) as Record<string, string>
    expect(sent['content-length']).toBeUndefined()
    expect(sent.host).toBeUndefined()
    expect(sent.authorization).toBeUndefined()
    expect(sent['x-plugin']).toBe('1')
  })

  it('answers 400 on malformed scrape bodies', async () => {
    const res = await server.request('/api/scrape', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{oops'
    })
    expect(res.status).toBe(400)
  })

  it('does not echo set-cookie from upstream responses', async () => {
    globalThis.fetch = vi.fn(async () => new Response('ok', { headers: { 'set-cookie': 'session=abc', 'x-keep': '1' } }))
    const res = await server.request('/api/scrape', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/' })
    })
    const data = (await res.json()) as { headers: Record<string, string> }
    expect(data.headers['set-cookie']).toBeUndefined()
    expect(data.headers['x-keep']).toBe('1')
  })

  it('blocks extended SSRF hostnames, CGNAT, NAT64 short form, and DNS rebinding', async () => {
    expect(isPrivateTarget(new URL('http://localhost./x'))).toBe(true)
    expect(isPrivateTarget(new URL('http://sub.localhost/x'))).toBe(true)
    expect(isPrivateTarget(new URL('http://100.64.0.1/x'))).toBe(true)
    expect(isPrivateTarget(new URL('http://[fe90::1]/x'))).toBe(true)
    expect(isPrivateTarget(new URL('http://[64:ff9b::1]/x'))).toBe(true)

    setDnsResolver(async () => ['127.0.0.1'])
    const res = await server.request('/api/scrape', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://rebind.example/' })
    })
    expect(res.status).toBe(502)
    expect(globalThis.fetch).not.toHaveBeenCalled()
  })

  it('rejects GET with body and ignores query token on /api/scrape', async () => {
    process.env.SCRAPE_TOKEN = 'secret'
    const queryAuth = await server.request('/api/scrape?token=secret', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/' })
    })
    expect(queryAuth.status).toBe(401)

    const badGet = await server.request('/api/scrape', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer secret' },
      body: JSON.stringify({ url: 'https://example.com/', method: 'GET', body: 'nope' })
    })
    expect(badGet.status).toBe(400)
  })

  it('switches 302 POST redirect to GET and strips cookies across origins', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'https://other.example/next' } }))
      .mockResolvedValueOnce(new Response('ok', { status: 200 }))
    globalThis.fetch = fetchMock
    const res = await server.request('/api/scrape', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        url: 'https://example.com/start',
        method: 'POST',
        body: 'payload',
        headers: { cookie: 'sid=1', 'content-type': 'text/plain' }
      })
    })
    expect(res.status).toBe(200)
    const [, secondInit] = fetchMock.mock.calls[1]! as unknown as [string, RequestInit]
    expect(secondInit.method).toBe('GET')
    expect(secondInit.body).toBeUndefined()
    expect((secondInit.headers as Record<string, string>).cookie).toBeUndefined()
  })
})

describe('stream proxy (/api/stream)', () => {
  const originalFetch = globalThis.fetch
  const originalScrapeEnabled = process.env.SCRAPE_ENABLED
  const originalScrapeToken = process.env.SCRAPE_TOKEN

  beforeEach(() => {
    setDnsResolver(async () => ['93.184.216.34'])
    globalThis.fetch = vi.fn(async (url: string, init?: RequestInit) => {
      const h = new Headers(init?.headers)
      if (h.get('range') === 'bytes=0-0' && h.get('referer') === 'https://site/') {
        return new Response('x', { status: 206, headers: { 'content-range': 'bytes 0-0/5' } })
      }
      return new Response('body', { status: 200, headers: { 'content-type': 'video/mp4' } })
    })
    process.env.SCRAPE_ENABLED = 'true'
    delete process.env.SCRAPE_TOKEN
  })
  afterEach(() => {
    setDnsResolver(undefined)
    globalThis.fetch = originalFetch
    process.env.SCRAPE_ENABLED = originalScrapeEnabled
    if (originalScrapeToken === undefined) delete process.env.SCRAPE_TOKEN
    else process.env.SCRAPE_TOKEN = originalScrapeToken
    vi.restoreAllMocks()
  })

  it('returns 403 when scrape proxy is disabled', async () => {
    process.env.SCRAPE_ENABLED = 'false'
    const res = await server.request('/api/stream?url=https://v.example/e.m4v')
    expect(res.status).toBe(403)
  })

  it('returns 401 when a token is set but not supplied', async () => {
    process.env.SCRAPE_TOKEN = 'secret'
    const res = await server.request('/api/stream?url=https://v.example/e.m4v')
    expect(res.status).toBe(401)
  })

  it('requires the url param', async () => {
    const res = await server.request('/api/stream')
    expect(res.status).toBe(400)
  })

  it('rejects non-http targets', async () => {
    const res = await server.request('/api/stream?url=file:///etc/passwd')
    expect(res.status).toBe(400)
  })

  it('rejects private targets (SSRF)', async () => {
    const res = await server.request('/api/stream?url=http://127.0.0.1/x')
    expect(res.status).toBe(400)
  })

  it('rejects bad headers JSON', async () => {
    const res = await server.request('/api/stream?url=https://v.example/e.m4v&headers=%%bad')
    expect(res.status).toBe(400)
  })

  it('streams the upstream body with forwarded headers and Range', async () => {
    const headers = encodeURIComponent(JSON.stringify({ Referer: 'https://site/' }))
    const res = await server.request(
      `/api/stream?url=https://v.example/e.m4v&headers=${headers}`,
      { headers: { range: 'bytes=0-0' } }
    )
    expect(res.status).toBe(206)
    expect(res.headers.get('content-range')).toBe('bytes 0-0/5')
    expect(await res.text()).toBe('x')

    const [url, init] = (globalThis.fetch as Mock).mock.calls[0]! as unknown as [string, RequestInit]
    expect(url).toBe('https://v.example/e.m4v')
    const sent = new Headers(init.headers)
    expect(sent.get('referer')).toBe('https://site/')
    expect(sent.get('range')).toBe('bytes=0-0')
    expect(sent.get('authorization')).toBeNull()
    expect(sent.get('content-length')).toBeNull()
    expect(init.signal).toBeInstanceOf(AbortSignal)
    expect(init.signal?.aborted).toBe(false)
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(res.headers.get('content-security-policy')).toContain('sandbox')
  })

  it('sanitizes active content-types, strips content-encoding, and rewrites HLS playlists', async () => {
    ;(globalThis.fetch as Mock).mockResolvedValueOnce(
      new Response('<svg onload=alert(1)>', {
        status: 200,
        headers: { 'content-type': 'image/svg+xml', 'content-encoding': 'gzip', 'content-length': '99' }
      })
    )
    const svgRes = await server.request('/api/stream?url=https://v.example/bad.svg')
    expect(svgRes.headers.get('content-type')).toBe('application/octet-stream')
    expect(svgRes.headers.get('content-encoding')).toBeNull()
    expect(svgRes.headers.get('content-length')).toBeNull()

    const m3u8 = '#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\nseg1.ts\nhttps://cdn2.v.example/seg2.ts\nhttps://other-origin.test/seg3.ts\n'
    ;(globalThis.fetch as Mock).mockResolvedValueOnce(
      new Response(m3u8, { status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' } })
    )
    const hlsRes = await server.request('/api/stream?url=https://v.example/dir/master.m3u8&headers=%7B%22Referer%22%3A%22https%3A%2F%2Fsite%2F%22%7D')
    const rewritten = await hlsRes.text()
    expect(rewritten).toContain('/api/stream?url=https%3A%2F%2Fv.example%2Fdir%2Finit.mp4')
    expect(rewritten).toContain('/api/stream?url=https%3A%2F%2Fv.example%2Fdir%2Fseg1.ts')
    expect(rewritten).toContain('/api/stream?url=https%3A%2F%2Fcdn2.v.example%2Fseg2.ts')
    expect(rewritten).toContain('https://other-origin.test/seg3.ts')
    expect(rewritten).not.toContain('other-origin.test%2Fseg3.ts')

    // Redirected playlist resolves relative URIs against the final redirected URL
    const redirectedM3u8 = '#EXTM3U\nseg_redir.ts\n'
    const redirResponse = new Response(redirectedM3u8, {
      status: 200,
      headers: { 'content-type': 'application/octet-stream' }
    })
    Object.defineProperty(redirResponse, 'url', { value: 'https://cdn.v.example/sub/final.m3u8' })
    ;(globalThis.fetch as Mock).mockResolvedValueOnce(redirResponse)
    const redirRes = await server.request('/api/stream?url=https://v.example/playlist')
    expect(await redirRes.text()).toContain('/api/stream?url=https%3A%2F%2Fcdn.v.example%2Fsub%2Fseg_redir.ts')
  })

  it('passes the token via query', async () => {
    process.env.SCRAPE_TOKEN = 'secret'
    const res = await server.request('/api/stream?url=https://v.example/e.m4v&token=secret')
    expect(res.status).toBe(200)
    const res2 = await server.request('/api/stream?url=https://v.example/e.m4v&token=nope')
    expect(res2.status).toBe(401)
  })

  it('strips hop-by-hop response headers', async () => {
    ;(globalThis.fetch as Mock).mockResolvedValueOnce(new Response('x', { headers: { 'transfer-encoding': 'chunked' } }))
    const res = await server.request('/api/stream?url=https://v.example/e.m4v')
    expect(res.headers.get('transfer-encoding')).toBeNull()
  })

  it('strips forbidden request headers case-insensitively', async () => {
    const fetchMock = vi.fn(async () => new Response('ok'))
    globalThis.fetch = fetchMock
    const headers = encodeURIComponent(JSON.stringify({ Host: 'evil.test', 'Content-Length': '999', Authorization: 'Bearer evil', Referer: 'https://site/' }))
    const res = await server.request(`/api/stream?url=https://v.example/e.m4v&headers=${headers}`)
    expect(res.status).toBe(200)
    const [, init] = fetchMock.mock.calls[0]! as unknown as [string, RequestInit]
    const sent = new Headers(init.headers)
    expect(sent.get('host')).toBeNull()
    expect(sent.get('content-length')).toBeNull()
    expect(sent.get('authorization')).toBeNull()
    expect(sent.get('referer')).toBe('https://site/')
  })
})
