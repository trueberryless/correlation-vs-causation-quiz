import { z } from 'zod'

import { MAX_CONFIDENCE, MIN_CONFIDENCE, QUESTIONS_PER_QUIZ, QUESTIONS_PER_TYPE } from '../../shared/constants'
import { questions } from '../../shared/questions'

export const MAX_BODY_BYTES = 4096

const CAUSALITY_BY_QUESTION_ID = new Map(questions.map(({ id, is_causal }) => [id, is_causal]))

const answerSchema = z.object({
  confidence: z.number().min(MIN_CONFIDENCE).max(MAX_CONFIDENCE),
  isCausal: z.boolean(),
  questionId: z.number().int().positive(),
})

export const submitResultsSchema = z.object({
  answers: z.array(answerSchema).length(QUESTIONS_PER_QUIZ).refine(isQuizSelection),
  estimate: z.number().int().min(0).max(QUESTIONS_PER_QUIZ),
  userId: z.string().regex(/^[\w-]{10,40}$/),
})

function isQuizSelection(answers: readonly z.infer<typeof answerSchema>[]) {
  const ids = new Set(answers.map(({ questionId }) => questionId))
  const types = [...ids].map((id) => CAUSALITY_BY_QUESTION_ID.get(id))

  return [true, false].every((isCausal) => types.filter((type) => type === isCausal).length === QUESTIONS_PER_TYPE)
}
