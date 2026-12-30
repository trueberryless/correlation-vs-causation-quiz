import { describe, expect, test } from 'vitest'

import { MAX_BODY_BYTES, submitResultsSchema } from '../../server/utils/validation'
import { questions } from '../../shared/questions'

const causal = questions.filter(({ is_causal }) => is_causal)
const correlation = questions.filter(({ is_causal }) => !is_causal)
const answers = [...causal.slice(0, 5), ...correlation.slice(0, 5)].map(({ id }) => ({
  confidence: 80,
  isCausal: true,
  questionId: id,
}))
const body = { answers, estimate: 6, userId: 'V1StGXR8_Z5jdHi6B-myT' }

function replaceFirstAnswer(answer: object) {
  return { ...body, answers: [{ ...answers[0]!, ...answer }, ...answers.slice(1)] }
}

describe('MAX_BODY_BYTES', () => {
  test('leaves room for a complete quiz', () => {
    const longest = answers.map((answer) => ({ ...answer, confidence: 100, isCausal: false }))
    const submission = { ...body, answers: longest, userId: 'x'.repeat(40) }

    expect(submitResultsSchema.safeParse(submission).success).toBe(true)
    expect(Buffer.byteLength(JSON.stringify(submission))).toBeLessThan(MAX_BODY_BYTES / 2)
  })
})

describe('submitResultsSchema', () => {
  test('accepts a valid submission', () => {
    expect(submitResultsSchema.safeParse(body).success).toBe(true)
  })

  test('drops scores sent by the browser', () => {
    const parsed = submitResultsSchema.parse({ ...replaceFirstAnswer({ correct: true }), correct: 10 })

    expect(parsed).toEqual(body)
  })

  test('accepts uuids as user ids', () => {
    expect(submitResultsSchema.safeParse({ ...body, userId: crypto.randomUUID() }).success).toBe(true)
  })

  test.each([
    '',
    'short',
    '../../src/pages/index',
    'a/b/c/d/e/f/g/h',
    'with space in it',
    'x'.repeat(41),
    'results/abcdefghijk',
  ])('rejects the user id %j', (userId) => {
    expect(submitResultsSchema.safeParse({ ...body, userId }).success).toBe(false)
  })

  test.each([
    ['no answers', { ...body, answers: [] }],
    ['too few answers', { ...body, answers: answers.slice(1) }],
    ['too many answers', { ...body, answers: [...answers, answers[0]] }],
    ['a repeated question', replaceFirstAnswer({ questionId: answers[1]!.questionId })],
    ['an unknown question', replaceFirstAnswer({ questionId: 100_000 })],
    ['an unbalanced selection', replaceFirstAnswer({ questionId: correlation[5]!.id })],
    ['a confidence below 50', replaceFirstAnswer({ confidence: 10 })],
    ['a confidence above 100', replaceFirstAnswer({ confidence: 101 })],
    ['a non-boolean choice', replaceFirstAnswer({ isCausal: 'yes' })],
    ['an estimate above the number of questions', { ...body, estimate: 11 }],
    ['a negative estimate', { ...body, estimate: -1 }],
    ['a missing user id', { answers, estimate: 6 }],
    ['no body', undefined],
  ])('rejects %s', (_name, input) => {
    expect(submitResultsSchema.safeParse(input).success).toBe(false)
  })
})
