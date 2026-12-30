import { createHmac } from 'node:crypto'

import { getStore } from '@netlify/blobs'

const MAX_WRITE_ATTEMPTS = 5
const STORE_NAME = 'rate-limits'

/** Counts a request and returns the seconds to wait, which is 0 when the request is allowed. */
export async function consumeRateLimit(key: string, { limit, secret, windowMs }: RateLimitOptions, now = Date.now()) {
  const store = getStore({ consistency: 'strong', name: STORE_NAME })
  const currentWindow = Math.floor(now / windowMs)
  const retryAfter = Math.ceil(((currentWindow + 1) * windowMs - now) / 1000)
  const blobKey = `${currentWindow}/${createHmac('sha256', secret).update(key).digest('hex')}`

  for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt++) {
    const entry = await store.getWithMetadata(blobKey, { type: 'json' })
    const count = (entry?.data as number | undefined) ?? 0

    if (count >= limit) {
      return retryAfter
    }

    const { modified } = await store.setJSON(
      blobKey,
      count + 1,
      entry?.etag ? { onlyIfMatch: entry.etag } : { onlyIfNew: true },
    )

    if (modified) {
      if (!entry) {
        await removePastWindows(store, currentWindow)
      }

      return 0
    }
  }

  return retryAfter
}

async function removePastWindows(store: ReturnType<typeof getStore>, currentWindow: number) {
  try {
    const { blobs } = await store.list()
    const pastBlobs = blobs.filter(({ key }) => Number.parseInt(key, 10) < currentWindow)

    await Promise.all(pastBlobs.map(({ key }) => store.delete(key)))
  } catch (error) {
    console.error('Failed to remove past rate limits:', error)
  }
}

interface RateLimitOptions {
  limit: number
  secret: string
  windowMs: number
}
