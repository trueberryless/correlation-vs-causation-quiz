import { QUESTIONS_PER_QUIZ } from '#shared/constants'
import { questions } from '#shared/questions'
import { createQuizResult, scoreAnswers } from '#shared/quiz'

const RATE_LIMIT = { limit: 5, windowMs: 60_000 }

export default defineEventHandler(async (event) => {
  function rejectTooLarge() {
    setResponseStatus(event, 413)

    return { error: 'Request body too large', success: false }
  }

  function rejectRateLimited(retryAfter: number) {
    setResponseStatus(event, 429)
    setHeader(event, 'Retry-After', retryAfter)

    return { error: 'Too many requests', success: false }
  }

  const config = getGitHubConfig()

  if (!config.token) {
    setResponseStatus(event, 500)

    return { error: 'GitHub token not configured', success: false }
  }

  const rateLimit = { ...RATE_LIMIT, secret: config.token }
  const ip = getRequestHeader(event, 'x-nf-client-connection-ip') ?? getRequestIP(event) ?? 'unknown'
  const ipRetryAfter = await consumeRateLimit(`ip:${ip}`, rateLimit)

  if (ipRetryAfter > 0) {
    return rejectRateLimited(ipRetryAfter)
  }

  if (Number(getRequestHeader(event, 'content-length')) > MAX_BODY_BYTES) {
    return rejectTooLarge()
  }

  const rawBody = await readRawBody(event, false).catch(() => undefined)

  if (rawBody && rawBody.byteLength > MAX_BODY_BYTES) {
    return rejectTooLarge()
  }

  const parsed = submitResultsSchema.safeParse(await readBody(event).catch(() => undefined))

  if (!parsed.success) {
    setResponseStatus(event, 400)

    return { error: 'Invalid request body', success: false }
  }

  const userRetryAfter = await consumeRateLimit(`user:${parsed.data.userId}`, rateLimit)

  if (userRetryAfter > 0) {
    return rejectRateLimited(userRetryAfter)
  }

  const { answers, estimate, userId } = parsed.data
  const result = createQuizResult(scoreAnswers(questions, answers), QUESTIONS_PER_QUIZ, estimate)

  try {
    await submitResults(config, { results: [result], userId })

    return { message: 'Results submitted successfully', success: true }
  } catch (error) {
    console.error('GitHub operation error:', error)
    setResponseStatus(event, 500)

    return {
      details: error instanceof Error ? error.message : 'Unknown error',
      error: 'Failed to submit to GitHub',
      success: false,
    }
  }
})
