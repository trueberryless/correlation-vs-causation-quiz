interface RateLimiterOptions {
  limit: number
  windowMs: number
}

export function createRateLimiter({ limit, windowMs }: RateLimiterOptions) {
  const windows = new Map<string, { count: number; resetAt: number }>()

  function removeExpired(now: number) {
    for (const [key, { resetAt }] of windows) {
      if (resetAt > now) {
        return
      }

      windows.delete(key)
    }
  }

  return {
    /** Counts a request and returns the seconds to wait, which is 0 when the request is allowed. */
    consume(key: string, now = Date.now()) {
      removeExpired(now)

      const current = windows.get(key)

      if (!current) {
        windows.set(key, { count: 1, resetAt: now + windowMs })

        return 0
      }

      if (current.count >= limit) {
        return Math.ceil((current.resetAt - now) / 1000)
      }

      current.count++

      return 0
    },
  }
}
