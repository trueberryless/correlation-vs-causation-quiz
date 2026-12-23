const CACHE_MAX_AGE_SECONDS = 5 * 60

export const getCachedResults = defineCachedFunction(() => fetchAllResults(getGitHubConfig()), {
  getKey: () => 'all',
  maxAge: CACHE_MAX_AGE_SECONDS,
  name: 'results',
  swr: false,
  validate: ({ value }) => Boolean(value?.length),
})
