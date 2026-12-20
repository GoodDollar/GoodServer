if (process.env.__MONGO_MEMORY_SERVER__ === 'true' && process.env.MONGO_DB_URI) {
  const workerId = process.env.JEST_WORKER_ID || '1'
  const url = new URL(process.env.MONGO_DB_URI)
  url.pathname = `/goodserver_test_${workerId}`
  process.env.MONGO_DB_URI = url.toString()
}
