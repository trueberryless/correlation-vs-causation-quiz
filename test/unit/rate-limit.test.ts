import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import { consumeRateLimit } from '../../server/utils/rate-limit'

const blobs = new Map<string, { data: unknown; etag: string }>()
let writes = 0
let hasCompetingWrite = false

const store = {
  delete: vi.fn(async (key: string) => void blobs.delete(key)),
  getWithMetadata: vi.fn(async (key: string) => blobs.get(key) ?? null),
  list: vi.fn(async () => ({ blobs: [...blobs.keys()].map((key) => ({ key })) })),
  setJSON: vi.fn(async (key: string, data: unknown, condition: { onlyIfMatch?: string; onlyIfNew?: boolean }) => {
    const current = blobs.get(key)
    const modified = !hasCompetingWrite && (condition.onlyIfNew ? !current : current?.etag === condition.onlyIfMatch)

    if (modified) {
      blobs.set(key, { data, etag: String(++writes) })
    }

    return { modified }
  }),
}

vi.mock('@netlify/blobs', () => ({ getStore: () => store }))

const options = { limit: 5, secret: 'secret', windowMs: 60_000 }

async function consume(times: number, key = 'a', now = 0) {
  const waits: number[] = []

  for (let index = 0; index < times; index++) {
    waits.push(await consumeRateLimit(key, options, now))
  }

  return waits
}

describe('consumeRateLimit', () => {
  beforeEach(() => {
    blobs.clear()
    hasCompetingWrite = false
  })

  afterEach(() => {
    vi.clearAllMocks()
    vi.restoreAllMocks()
  })

  test('blocks requests above the limit', async () => {
    expect(await consume(6)).toEqual([0, 0, 0, 0, 0, 60])
  })

  test('returns the remaining seconds of the window', async () => {
    await consume(5)

    expect(await consume(1, 'a', 45_500)).toEqual([15])
    expect(await consume(1, 'a', 59_999)).toEqual([1])
  })

  test('allows requests again in the next window', async () => {
    await consume(5)

    expect(await consume(1, 'a', 60_000)).toEqual([0])
  })

  test('counts every key separately', async () => {
    await consume(5)

    expect(await consume(1, 'b')).toEqual([0])
  })

  test('does not store the key in plain text', async () => {
    await consume(1, 'ip:203.0.113.7')

    expect([...blobs.keys()].join()).not.toContain('203.0.113.7')
  })

  test('removes the entries of past windows', async () => {
    await consume(1, 'a')
    await consume(1, 'b', 60_000)

    expect(blobs.size).toBe(1)
  })

  test('allows the request when past entries cannot be removed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    store.list.mockRejectedValueOnce(new Error('offline'))

    expect(await consume(1)).toEqual([0])
  })

  test('blocks requests that keep losing against concurrent writes', async () => {
    hasCompetingWrite = true

    expect(await consume(1)).toEqual([60])
  })
})
