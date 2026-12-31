import { DATA_BRANCH, RESULTS_FOLDER } from '../../shared/constants'
import type { QuizResult } from '../../shared/types'

interface GitHubConfig {
  owner: string
  repository: string
  token: string | undefined
}

interface GitHubCommit {
  tree: { sha: string }
}

interface ResultsSubmission {
  results: QuizResult[]
  userId: string
}

interface GitHubObject {
  sha: string
}

interface GitHubTree {
  tree: { path: string; type: string }[]
  truncated: boolean
}

type GitHubClient = ReturnType<typeof createClient>

const MAX_WRITE_ATTEMPTS = 5
const RETRY_BASE_DELAY_MS = 100

export function getGitHubConfig(): GitHubConfig {
  return {
    owner: process.env['PUBLIC_REPO_OWNER'] || 'trueberryless',
    repository: process.env['PUBLIC_REPO_NAME'] || 'correlation-vs-causation-quiz',
    token: process.env['GITHUB_TOKEN'],
  }
}

export function getResultsFilePath(userId: string) {
  return `${RESULTS_FOLDER}/${userId}.json`
}

export function serializeResults(results: readonly QuizResult[]) {
  return JSON.stringify(results, undefined, 2)
}

export function decodeResults(content: string) {
  return JSON.parse(Buffer.from(content, 'base64').toString('utf8')) as QuizResult[]
}

function createClient({ owner, repository, token }: GitHubConfig) {
  const baseUrl = `https://api.github.com/repos/${owner}/${repository}`
  const headers = {
    Accept: 'application/vnd.github.v3+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
  }

  return {
    get: (path: string) => fetch(`${baseUrl}/${path}`, { headers }),
    send: (path: string, method: 'PATCH' | 'POST', body: unknown) =>
      fetch(`${baseUrl}/${path}`, {
        body: JSON.stringify(body),
        headers: { ...headers, 'Content-Type': 'application/json' },
        method,
      }),
  }
}

export async function fetchAllResults(config: GitHubConfig) {
  if (!config.token) {
    return []
  }

  try {
    const client = createClient(config)
    // Downloads from a branch URL are cached by GitHub, downloads from a commit URL are always current.
    const headSha = await getDataBranchSha(client)
    // The contents API stops at 1,000 files per folder, the trees API does not.
    const response = await client.get(`git/trees/${headSha}:${RESULTS_FOLDER}`)

    if (!response.ok) {
      return []
    }

    const { tree, truncated } = (await response.json()) as GitHubTree

    if (truncated) {
      console.error(`GitHub truncated the listing of the \`${RESULTS_FOLDER}\` folder.`)
    }

    const folderUrl = `https://raw.githubusercontent.com/${config.owner}/${config.repository}/${headSha}/${RESULTS_FOLDER}`
    const files = tree.filter(({ path, type }) => type === 'blob' && path.endsWith('.json'))
    const resultsPerFile = await Promise.all(
      files.map(async ({ path }) => {
        try {
          const fileResponse = await fetch(`${folderUrl}/${path}`)

          return fileResponse.ok ? ((await fileResponse.json()) as QuizResult[]) : []
        } catch (error) {
          console.error(`Error fetching ${path}:`, error)

          return []
        }
      }),
    )

    return resultsPerFile.flat()
  } catch (error) {
    console.error('GitHub fetch error:', error)

    return []
  }
}

export async function submitResults(config: GitHubConfig, submission: ResultsSubmission) {
  const client = createClient(config)

  for (let attempt = 1; attempt <= MAX_WRITE_ATTEMPTS; attempt++) {
    if (await commitResults(client, submission)) {
      return
    }

    if (attempt < MAX_WRITE_ATTEMPTS) {
      await waitWithJitter(RETRY_BASE_DELAY_MS * 2 ** attempt)
    }
  }

  throw new Error(`Failed to update the ${DATA_BRANCH} branch after ${MAX_WRITE_ATTEMPTS} attempts`)
}

async function commitResults(client: GitHubClient, { results, userId }: ResultsSubmission) {
  const filePath = getResultsFilePath(userId)
  const headSha = await getDataBranchSha(client)
  const [commitResponse, existingResults] = await Promise.all([
    client.get(`git/commits/${headSha}`),
    getExistingResults(client, filePath, headSha),
  ])
  const { tree } = await parseResponse<GitHubCommit>(commitResponse, 'Failed to get the latest commit')

  const newTree = await parseResponse<GitHubObject>(
    await client.send('git/trees', 'POST', {
      base_tree: tree.sha,
      tree: [
        {
          content: serializeResults([...existingResults, ...results]),
          mode: '100644',
          path: filePath,
          type: 'blob',
        },
      ],
    }),
    'Failed to create tree',
  )
  const newCommit = await parseResponse<GitHubObject>(
    await client.send('git/commits', 'POST', {
      message: `Add quiz results for user ${userId.slice(0, 8)}`,
      parents: [headSha],
      tree: newTree.sha,
    }),
    'Failed to create commit',
  )

  const updateResponse = await client.send(`git/refs/heads/${DATA_BRANCH}`, 'PATCH', {
    force: false,
    sha: newCommit.sha,
  })

  // GitHub rejects an update that is not a fast-forward with 422, and a concurrent one with 409.
  if (updateResponse.status === 409 || updateResponse.status === 422) {
    return false
  }

  await parseResponse(updateResponse, `Failed to update the ${DATA_BRANCH} branch`)

  return true
}

async function getDataBranchSha(client: GitHubClient) {
  const { object } = await parseResponse<{ object: GitHubObject }>(
    await client.get(`git/ref/heads/${DATA_BRANCH}`),
    `Failed to get the ${DATA_BRANCH} branch`,
  )

  return object.sha
}

async function getExistingResults(client: GitHubClient, filePath: string, ref: string) {
  const response = await client.get(`contents/${filePath}?ref=${ref}`)

  if (response.status === 404) {
    return []
  }

  const { content } = await parseResponse<{ content: string }>(response, 'Failed to get the existing results')

  return decodeResults(content)
}

async function parseResponse<T>(response: Response, errorMessage: string) {
  if (!response.ok) {
    console.error('GitHub API Error:', response.status, await response.text())

    throw new Error(errorMessage)
  }

  return (await response.json()) as T
}

function waitWithJitter(maxDelay: number) {
  return new Promise((resolve) => {
    setTimeout(resolve, Math.random() * maxDelay)
  })
}
