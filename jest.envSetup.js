const fs = require('fs')
const path = require('path')
const dotenv = require('dotenv')

const envTestLocalPath = path.resolve(__dirname, '.env.test.local')
const envTestPath = path.resolve(__dirname, '.env.test')
const dotenvPath = fs.existsSync(envTestLocalPath) ? envTestLocalPath : envTestPath
if (fs.existsSync(dotenvPath)) {
  dotenv.config({ path: dotenvPath })
}

if (process.env.__MONGO_MEMORY_SERVER__ === 'true' && process.env.MONGO_DB_URI) {
  const workerId = process.env.JEST_WORKER_ID || '1'
  const url = new URL(process.env.MONGO_DB_URI)
  url.pathname = `/goodserver_test_${workerId}`
  process.env.MONGO_DB_URI = url.toString()
}
