import { describe, expect, it } from 'vitest'
import {
  ChapterContentSchema,
  MediaSchema,
  PluginManifestSchema,
  SourcePrefSchema,
  StreamSourceSchema,
  SyncPayloadSchema
} from './protocol'

describe('ChapterContentSchema', () => {
  it('accepts pages with image request headers', () => {
    const parsed = ChapterContentSchema.parse({
      type: 'pages',
      images: ['https://cdn.test/1.jpg'],
      headers: { Referer: 'https://source.test/' }
    })
    expect(parsed).toEqual({
      type: 'pages',
      images: ['https://cdn.test/1.jpg'],
      headers: { Referer: 'https://source.test/' }
    })
  })

  it('keeps pages without headers and text content as before', () => {
    expect(ChapterContentSchema.parse({ type: 'pages', images: [] })).toEqual({ type: 'pages', images: [] })
    expect(ChapterContentSchema.parse({ type: 'text', html: '<p>hi</p>' })).toEqual({ type: 'text', html: '<p>hi</p>' })
  })
})

describe('StreamSourceSchema', () => {
  it('accepts dash manifests alongside hls and mp4', () => {
    expect(StreamSourceSchema.parse({ url: 'https://cdn.test/m.mpd', kind: 'dash' })).toEqual({
      url: 'https://cdn.test/m.mpd',
      kind: 'dash'
    })
    expect(StreamSourceSchema.parse({ url: 'https://cdn.test/m.m3u8', kind: 'hls' }).kind).toBe('hls')
    expect(StreamSourceSchema.parse({ url: 'https://cdn.test/v.mp4', kind: 'mp4' }).kind).toBe('mp4')
  })

  it('accepts an optional audio label for per-audio streams', () => {
    const parsed = StreamSourceSchema.parse({
      url: 'https://cdn.test/m.m3u8',
      kind: 'hls',
      quality: '1080p',
      audio: 'Dublado'
    })
    expect(parsed).toEqual({
      url: 'https://cdn.test/m.m3u8',
      kind: 'hls',
      quality: '1080p',
      audio: 'Dublado'
    })
    expect(StreamSourceSchema.parse({ url: 'https://cdn.test/m.m3u8', kind: 'hls' }).audio).toBeUndefined()
  })

  it('rejects non-http(s) URLs across media/stream schemas and allows safe raster data images', () => {
    expect(() => StreamSourceSchema.parse({ url: 'javascript:alert(1)', kind: 'mp4' })).toThrow()
    expect(() => ChapterContentSchema.parse({ type: 'pages', images: ['file:///etc/passwd'] })).toThrow()
    expect(() =>
      ChapterContentSchema.parse({ type: 'pages', images: ['data:image/svg+xml;base64,PHN2Zz4='] })
    ).toThrow()
    expect(
      ChapterContentSchema.parse({ type: 'pages', images: ['data:image/png;base64,iVBORw0KGgo='] })
    ).toEqual({ type: 'pages', images: ['data:image/png;base64,iVBORw0KGgo='] })
    expect(() =>
      MediaSchema.parse({ id: 's/1', title: 'T', type: 'manga', mediaId: '1', sourceId: 's', coverUrl: 'javascript:x' })
    ).toThrow()
    expect(() =>
      MediaSchema.parse({
        id: 's/1',
        title: 'T',
        type: 'manga',
        mediaId: '1',
        sourceId: 's',
        coverUrl: 'data:image/svg+xml;base64,PHN2Zz4='
      })
    ).toThrow()
    expect(
      MediaSchema.parse({
        id: 's/1',
        title: 'T',
        type: 'manga',
        mediaId: '1',
        sourceId: 's',
        coverUrl: 'data:image/webp;base64,UklGRg=='
      }).coverUrl
    ).toBe('data:image/webp;base64,UklGRg==')
    expect(
      MediaSchema.parse({ id: 's/1', title: 'T', type: 'manga', mediaId: '1', sourceId: 's', coverUrl: '' }).coverUrl
    ).toBeUndefined()
  })
})

describe('manifest, pref, and sync schema hardening', () => {
  it('blocks path traversal in manifest.entry', () => {
    const base = { id: 'ok', name: 'Ok', version: '1.0.0', apiVersion: 1, mediaTypes: ['manga'], sourceIds: ['ok'] }
    expect(PluginManifestSchema.safeParse({ ...base, entry: 'ok.plugin.js' }).success).toBe(true)
    expect(PluginManifestSchema.safeParse({ ...base, entry: '../secret.js' }).success).toBe(false)
    expect(PluginManifestSchema.safeParse({ ...base, entry: 'a/b.js' }).success).toBe(false)
  })

  it('validates boolean vs string preference defaults and sync version', () => {
    expect(SourcePrefSchema.safeParse({ key: 'k', label: 'L', type: 'boolean', defaultValue: 'yes' }).success).toBe(false)
    expect(SourcePrefSchema.safeParse({ key: 'k', label: 'L', type: 'string', defaultValue: true }).success).toBe(false)
    expect(SyncPayloadSchema.safeParse({ version: 2 }).success).toBe(false)
  })
})
