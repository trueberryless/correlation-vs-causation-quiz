export default defineEventHandler(async (event) => {
  const results = await getCachedResults()

  if (results.length > 0) {
    setHeader(event, 'Cache-Control', 'public, max-age=60')
  }

  return results
})
