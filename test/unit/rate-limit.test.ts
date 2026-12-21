import { describe, expect, test } from 'vitest'

import { createRateLimiter } from '../../server/utils/rate-limit'

describe('createRateLimiter', () => {
  function createExhaustedLimiter() {
    const limiter = createRateLimiter({ limit: 5, windowMs: 60_000 })
    const waits = Array.from({ length: 5 }, () => limiter.consume('a', 0))

    expect(waits).toEqual([0, 0, 0, 0, 0])

    return limiter
  }

  test('blocks requests above the limit', () => {
    const limiter = createExhaustedLimiter()

    expect(limiter.consume('a', 0)).toBe(60)
  })

  test('returns the remaining seconds of the window', () => {
    const limiter = createExhaustedLimiter()

    expect(limiter.consume('a', 45_500)).toBe(15)
    expect(limiter.consume('a', 59_999)).toBe(1)
  })

  test('allows requests again after the window', () => {
    const limiter = createExhaustedLimiter()

    expect(limiter.consume('a', 60_000)).toBe(0)
  })

  test('does not extend the window with blocked requests', () => {
    const limiter = createExhaustedLimiter()

    limiter.consume('a', 30_000)

    expect(limiter.consume('a', 60_000)).toBe(0)
  })

  test('counts every key separately', () => {
    const limiter = createExhaustedLimiter()

    expect(limiter.consume('b', 0)).toBe(0)
  })

  test('keeps active windows when others expire', () => {
    const limiter = createRateLimiter({ limit: 1, windowMs: 60_000 })

    limiter.consume('a', 0)
    limiter.consume('b', 30_000)

    expect(limiter.consume('a', 60_000)).toBe(0)
    expect(limiter.consume('b', 60_000)).toBe(30)
  })
})
