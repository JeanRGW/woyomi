import { describe, expect, it } from 'vitest'
import { TTLCache } from '../src/cache.js'

describe('TTLCache', () => {
  it('caches within TTL', async () => {
    const cache = new TTLCache(1000)
    let calls = 0
    const fn = () => cache.withCache('k', 1000, async () => ++calls)
    await fn()
    await fn()
    expect(calls).toBe(1)
  })

  it('expires after TTL', async () => {
    const cache = new TTLCache(10)
    let calls = 0
    const fn = () => cache.withCache('k', 10, async () => ++calls)
    await fn()
    await new Promise((r) => setTimeout(r, 30))
    await fn()
    expect(calls).toBe(2)
  })

  it('survives rejections without poisoning the cache', async () => {
    const cache = new TTLCache(1000)
    let calls = 0
    await expect(
      cache.withCache('k', 1000, async () => {
        calls++
        throw new Error('boom')
      })
    ).rejects.toThrow('boom')
    await cache.withCache('k', 1000, async () => (calls++))
    expect(calls).toBe(2)
  })

  it('enforces maxEntries LRU bound, ignores NaN/non-positive TTL, and dedupes concurrent computes', async () => {
    const cache = new TTLCache(1000, 2)
    cache.set('a', 1)
    cache.set('b', 2)
    expect(cache.get('a')).toBe(1) // touch 'a' so 'b' becomes LRU
    cache.set('c', 3)
    expect(cache.get('b')).toBeUndefined()
    expect(cache.get('a')).toBe(1)
    expect(cache.get('c')).toBe(3)

    cache.set('bad', 1, Number.NaN)
    cache.set('zero', 1, 0)
    expect(cache.get('bad')).toBeUndefined()
    expect(cache.get('zero')).toBeUndefined()

    let runs = 0
    const [r1, r2] = await Promise.all([
      cache.withCache('stampede', 1000, async () => {
        runs += 1
        await new Promise((r) => setTimeout(r, 15))
        return 'ok'
      }),
      cache.withCache('stampede', 1000, async () => {
        runs += 1
        return 'ok'
      })
    ])
    expect(r1).toBe('ok')
    expect(r2).toBe('ok')
    expect(runs).toBe(1)
  })
})
