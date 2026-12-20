const { MongoMemoryReplSet } = require('mongodb-memory-server')

module.exports = async () => {
  if (process.env.USE_REAL_MONGO === 'true' && process.env.MONGO_DB_URI) {
    return
  }

  const mongoServer = await MongoMemoryReplSet.create({ replSet: { count: 1 } })
  globalThis.__MONGO_SERVER__ = mongoServer
  process.env.MONGO_DB_URI = mongoServer.getUri()
  process.env.__MONGO_MEMORY_SERVER__ = 'true'
}
