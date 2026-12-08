// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { navigate, parseHash } from './App'
import { goBackOrLibrary } from './hooks'
import { hasInAppHistory } from './router-history'

describe('parseHash', () => {
  it('maps hashes to routes', () => {
    expect(parseHash('#/library')).toEqual({ name: 'library' })
    expect(parseHash('')).toEqual({ name: 'library' })
    expect(parseHash('#/bogus')).toEqual({ name: 'library' })
    expect(parseHash('#/browse')).toEqual({ name: 'browse' })
    expect(parseHash('#/downloads')).toEqual({ name: 'downloads' })
    expect(parseHash('#/settings')).toEqual({ name: 'settings' })
    expect(parseHash('#/settings/plugins')).toEqual({ name: 'plugin-settings' })
  })

  it('keeps ids with slashes intact', () => {
    expect(parseHash('#/media/src/1/2')).toEqual({ name: 'media', sourceId: 'src', mediaId: '1/2' })
    expect(parseHash('#/reader/src/med/ep/1')).toEqual({ name: 'reader', sourceId: 'src', mediaId: 'med', episodeId: 'ep/1' })
    expect(parseHash('#/player/src/med/ep')).toEqual({ name: 'player', sourceId: 'src', mediaId: 'med', episodeId: 'ep' })
  })

  it('round-trips encoded ids containing slashes, hashes, and query characters', () => {
    const readerRoute = { name: 'reader' as const, sourceId: 'src/1', mediaId: 'series/42?a=1#top', episodeId: 'ch/10%20final' }
    navigate(readerRoute, { replace: true })
    expect(parseHash(window.location.hash)).toEqual(readerRoute)

    const playerRoute = { name: 'player' as const, sourceId: 'anime', mediaId: 'show/2025', episodeId: 'ep/1#dub' }
    navigate(playerRoute, { replace: true })
    expect(parseHash(window.location.hash)).toEqual(playerRoute)
  })
})

describe('goBackOrLibrary', () => {
  it('falls back to the library when there is no in-app history', () => {
    history.replaceState(null, '', '#/media/src/1')
    expect(hasInAppHistory()).toBe(false)
    goBackOrLibrary()
    expect(window.location.hash).toBe('#/library')
  })

  it('tracks in-app depth via history.state so browser back resets it', () => {
    history.replaceState(null, '', '#/media/src/1')
    expect(hasInAppHistory()).toBe(false)
    navigate({ name: 'downloads' })
    expect(hasInAppHistory()).toBe(true)
    const backSpy = vi.spyOn(window.history, 'back').mockImplementation(() => {
      history.replaceState(null, '', '#/media/src/1')
    })
    try {
      goBackOrLibrary()
      expect(backSpy).toHaveBeenCalled()
      expect(hasInAppHistory()).toBe(false)
    } finally {
      backSpy.mockRestore()
    }
  })
})

describe('navigate', () => {
  it('pushes the route hash', () => {
    navigate({ name: 'downloads' })
    expect(window.location.hash).toBe('#/downloads')
  })

  it('replaces the hash and dispatches hashchange for the router', () => {
    const seen = vi.fn()
    window.addEventListener('hashchange', seen)
    try {
      navigate({ name: 'library' }, { replace: true })
      expect(window.location.hash).toBe('#/library')
      expect(seen).toHaveBeenCalled()
    } finally {
      window.removeEventListener('hashchange', seen)
    }
  })
})
