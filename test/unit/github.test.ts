import { afterEach, describe, expect, test, vi } from 'vitest'

import {
  decodeResults,
  fetchAllResults,
  getGitHubConfig,
  getResultsFilePath,
  serializeResults,
  submitResults,
} from '../../server/utils/github'
import type { QuizResult } from '../../shared/types'

const result: QuizResult = {
  answers: [],
  avgConfidence: 82.5,
  correct: 7,
  estimate: 6,
  percentage: 70,
  timestamp: '2026-06-05T15:17:50.272Z',
  total: 10,
}
const config = { owner: 'owner', repository: 'repository', token: 'token' }
const userId = 'V1StGXR8_Z5jdHi6B-myT'

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status })
}

function encode(results: QuizResult[]) {
  return Buffer.from(serializeResults(results)).toString('base64')
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('getGitHubConfig', () => {
  test('uses the defaults', () => {
    vi.stubEnv('PUBLIC_REPO_OWNER', '')
    vi.stubEnv('PUBLIC_REPO_NAME', '')
    vi.stubEnv('GITHUB_TOKEN', '')

    expect(getGitHubConfig()).toEqual({
      owner: 'trueberryless',
      repository: 'correlation-vs-causation-quiz',
      token: '',
    })
  })

  test('reads the environment', () => {
    vi.stubEnv('PUBLIC_REPO_OWNER', 'someone')
    vi.stubEnv('PUBLIC_REPO_NAME', 'repo')
    vi.stubEnv('GITHUB_TOKEN', 'secret')

    expect(getGitHubConfig()).toEqual({ owner: 'someone', repository: 'repo', token: 'secret' })
  })
})

describe('helpers', () => {
  test('puts results into the results folder', () => {
    expect(getResultsFilePath(userId)).toBe(`results/${userId}.json`)
  })

  test('round-trips results through base64', () => {
    expect(decodeResults(encode([result]))).toEqual([result])
  })
})

describe('fetchAllResults', () => {
  const listingUrl = '/git/trees/head-sha:results'
  const rawUrl = 'https://raw.githubusercontent.com/owner/repository/head-sha/results'

  function listing(...names: string[]) {
    return json({ tree: names.map((path) => ({ path, type: 'blob' })), truncated: false })
  }

  function stubGitHub(respond: (url: string) => Response) {
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) =>
      url.endsWith('/git/ref/heads/data') ? json({ object: { sha: 'head-sha' } }) : respond(url),
    )

    vi.stubGlobal('fetch', fetchMock)

    return fetchMock
  }

  test('returns nothing without a token', async () => {
    const fetchMock = vi.fn()

    vi.stubGlobal('fetch', fetchMock)

    expect(await fetchAllResults({ ...config, token: undefined })).toEqual([])
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test('collects the results of all json files', async () => {
    const fetchMock = stubGitHub((url) => {
      if (url.endsWith(listingUrl)) {
        return json({
          tree: [
            { path: 'a.json', type: 'blob' },
            { path: 'b.json', type: 'blob' },
            { path: 'readme.md', type: 'blob' },
            { path: 'dir.json', type: 'tree' },
          ],
          truncated: false,
        })
      }

      return url.endsWith('a.json')
        ? json([result])
        : json([
            { ...result, correct: 1 },
            { ...result, correct: 2 },
          ])
    })

    const results = await fetchAllResults(config)

    expect(results.map(({ correct }) => correct)).toEqual([7, 1, 2])
    expect(fetchMock.mock.calls.slice(2).map(([url]) => url)).toEqual([`${rawUrl}/a.json`, `${rawUrl}/b.json`])
  })

  test('reads more than 1,000 files', async () => {
    const names = Array.from({ length: 1001 }, (_, index) => `${index}.json`)

    stubGitHub((url) => (url.endsWith(listingUrl) ? listing(...names) : json([result])))

    expect(await fetchAllResults(config)).toHaveLength(1001)
  })

  test('reports a truncated listing', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    stubGitHub((url) =>
      url.endsWith(listingUrl) ? json({ tree: [{ path: 'a.json', type: 'blob' }], truncated: true }) : json([result]),
    )

    expect(await fetchAllResults(config)).toEqual([result])
    expect(consoleError).toHaveBeenCalledOnce()
  })

  test('sends the token to the GitHub API', async () => {
    const fetchMock = stubGitHub(() => listing())

    await fetchAllResults(config)

    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.github.com/repos/owner/repository/git/trees/head-sha:results',
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer token' }) }),
    )
  })

  test('returns nothing when the folder cannot be listed', async () => {
    stubGitHub(() => json({ message: 'Not Found' }, 404))

    expect(await fetchAllResults(config)).toEqual([])
  })

  test('skips files that cannot be downloaded', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    stubGitHub((url) => {
      if (url.endsWith(listingUrl)) {
        return listing('ok.json', 'broken.json', 'missing.json')
      }

      if (url.endsWith('broken.json')) {
        throw new Error('network')
      }

      return url.endsWith('ok.json') ? json([result]) : json({}, 404)
    })

    expect(await fetchAllResults(config)).toEqual([result])
  })

  test('returns nothing when GitHub cannot be reached', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Promise.reject(new Error('offline'))),
    )

    expect(await fetchAllResults(config)).toEqual([])
  })
})

describe('submitResults', () => {
  const submission = { results: [result], userId }
  const filePath = `results/${userId}.json`

  function createGitHub({
    concurrentWrites = [],
    conflictStatus = 422,
    existing = {},
    failAt,
  }: {
    concurrentWrites?: { path: string; results: QuizResult[] }[]
    conflictStatus?: number
    existing?: Record<string, QuizResult[]>
    failAt?: string
  } = {}) {
    const calls: string[] = []
    const pendingWrites = [...concurrentWrites]
    const commits = new Map([['commit-0', { files: existing, parent: '' }]])
    const trees = new Map<string, Record<string, QuizResult[]>>()
    const branch = { sha: 'commit-0' }

    function addCommit(files: Record<string, QuizResult[]>, parent: string) {
      const sha = `commit-${commits.size}`

      commits.set(sha, { files, parent })

      return sha
    }

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: { body?: string; method?: string } = {}) => {
        const path = url.replace('https://api.github.com/repos/owner/repository/', '')
        const call = `${init.method ?? 'GET'} ${path}`
        const body = init.body ? JSON.parse(init.body) : undefined

        calls.push(call)

        if (failAt && call.startsWith(failAt)) {
          return json({ message: 'failed' }, 500)
        }

        if (call === 'GET git/ref/heads/data') {
          return json({ object: { sha: branch.sha } })
        }

        if (call.startsWith('GET git/commits/')) {
          return json({ tree: { sha: `tree-of-${path.split('/').at(-1)}` } })
        }

        if (call.startsWith('GET contents/')) {
          const [file, ref] = path.replace('contents/', '').split('?ref=') as [string, string]
          const results = commits.get(ref)?.files[file]

          return results ? json({ content: encode(results) }) : json({}, 404)
        }

        if (call === 'POST git/trees') {
          const sha = `tree-${trees.size}`
          const [{ content, path: file }] = body.tree

          trees.set(sha, {
            ...commits.get(body.base_tree.replace('tree-of-', ''))?.files,
            [file]: JSON.parse(content),
          })

          return json({ sha }, 201)
        }

        if (call === 'POST git/commits') {
          return json({ sha: addCommit(trees.get(body.tree)!, body.parents[0]) }, 201)
        }

        const write = pendingWrites.shift()

        if (write) {
          const { files } = commits.get(branch.sha)!

          branch.sha = addCommit(
            { ...files, [write.path]: [...(files[write.path] ?? []), ...write.results] },
            branch.sha,
          )
        }

        if (commits.get(body.sha)?.parent !== branch.sha) {
          return json({ message: 'Update is not a fast forward' }, conflictStatus)
        }

        branch.sha = body.sha

        return json({})
      }),
    )

    return { calls, getFiles: () => commits.get(branch.sha)!.files }
  }

  function createConcurrentWrites(count: number, path = 'results/someone-else.json') {
    return Array.from({ length: count }, (_, index) => ({ path, results: [{ ...result, correct: index }] }))
  }

  test('commits to the data branch without a new branch or pull request', async () => {
    const { calls, getFiles } = createGitHub()

    await submitResults(config, submission)

    expect(calls).toEqual([
      'GET git/ref/heads/data',
      'GET git/commits/commit-0',
      `GET contents/${filePath}?ref=commit-0`,
      'POST git/trees',
      'POST git/commits',
      'PATCH git/refs/heads/data',
    ])
    expect(getFiles()).toEqual({ [filePath]: [result] })
  })

  test('appends to the results of the user and keeps the other files', async () => {
    const other = { 'results/someone-else.json': [result] }
    const { getFiles } = createGitHub({ existing: { ...other, [filePath]: [{ ...result, correct: 3 }] } })

    await submitResults(config, submission)

    expect(getFiles()).toEqual({ ...other, [filePath]: [{ ...result, correct: 3 }, result] })
  })

  test.each([409, 422])('retries from the new head after a %i conflict', async (conflictStatus) => {
    vi.useFakeTimers()
    const concurrentWrites = [...createConcurrentWrites(1), ...createConcurrentWrites(1, filePath)]
    const { getFiles } = createGitHub({ concurrentWrites, conflictStatus })

    await Promise.all([submitResults(config, submission), vi.runAllTimersAsync()])

    expect(getFiles()).toEqual({
      'results/someone-else.json': [{ ...result, correct: 0 }],
      [filePath]: [{ ...result, correct: 0 }, result],
    })
  })

  test('succeeds on the fifth attempt', async () => {
    vi.useFakeTimers()
    const { getFiles } = createGitHub({ concurrentWrites: createConcurrentWrites(4) })

    await Promise.all([submitResults(config, submission), vi.runAllTimersAsync()])

    expect(getFiles()[filePath]).toEqual([result])
  })

  test('gives up after five conflicts', async () => {
    vi.useFakeTimers()
    const { calls, getFiles } = createGitHub({ concurrentWrites: createConcurrentWrites(5) })

    await Promise.all([
      expect(submitResults(config, submission)).rejects.toThrow('after 5 attempts'),
      vi.runAllTimersAsync(),
    ])

    expect(calls.filter((call) => call.startsWith('PATCH'))).toHaveLength(5)
    expect(getFiles()).not.toHaveProperty([filePath])
  })

  test('waits with growing jitter between the attempts', async () => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')

    createGitHub({ concurrentWrites: createConcurrentWrites(4) })
    await Promise.all([submitResults(config, submission), vi.runAllTimersAsync()])

    expect(setTimeoutSpy.mock.calls.map(([, delay]) => delay)).toEqual([100, 200, 400, 800])
  })

  test.each([
    ['GET git/ref/heads/data', 'Failed to get the data branch'],
    ['GET git/commits/', 'Failed to get the latest commit'],
    ['GET contents/', 'Failed to get the existing results'],
    ['POST git/trees', 'Failed to create tree'],
    ['POST git/commits', 'Failed to create commit'],
    ['PATCH git/refs/heads/data', 'Failed to update the data branch'],
  ])('fails without a retry when %s fails', async (failAt, message) => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const { calls } = createGitHub({ failAt })

    await expect(submitResults(config, submission)).rejects.toThrow(message)
    expect(calls.filter((call) => call.startsWith(failAt))).toHaveLength(1)
  })
})
