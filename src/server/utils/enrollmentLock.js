import { randomUUID } from 'crypto'
import * as Redis from 'ioredis'

import config from '../server.config'
import mongoose from '../db/mongo-db'
import EnrollmentLockModel from '../db/mongo/models/enrollment-lock'
import logger from '../../imports/logger'

const log = logger.child({ from: 'enrollmentLock' })
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const isDuplicateKeyError = error => Boolean(error && error.code === 11000)

const REDIS_RENEW_SCRIPT = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("pexpire", KEYS[1], ARGV[2])
else
  return 0
end
`

const REDIS_RELEASE_SCRIPT = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
`

export class RedisLockStore {
  constructor(client) {
    this.client = client
  }

  async tryAcquire(name, owner, leaseMs) {
    const result = await this.client.set(`lock:${name}`, owner, 'PX', leaseMs, 'NX')
    return result === 'OK'
  }

  async renew(name, owner, leaseMs) {
    const result = await this.client.eval(REDIS_RENEW_SCRIPT, 1, `lock:${name}`, owner, String(leaseMs))
    return Number(result) === 1
  }

  async release(name, owner) {
    const result = await this.client.eval(REDIS_RELEASE_SCRIPT, 1, `lock:${name}`, owner)
    return Number(result) === 1
  }
}

export class MemoryLockStore {
  constructor() {
    this.entries = new Map()
  }

  _getValid(name) {
    const entry = this.entries.get(name)
    if (!entry) return null
    if (entry.expiresAt <= Date.now()) {
      this.entries.delete(name)
      return null
    }
    return entry
  }

  async tryAcquire(name, owner, leaseMs) {
    if (this._getValid(name)) {
      return false
    }
    this.entries.set(name, { owner, expiresAt: Date.now() + leaseMs })
    return true
  }

  async renew(name, owner, leaseMs) {
    const entry = this._getValid(name)
    if (!entry || entry.owner !== owner) {
      return false
    }
    entry.expiresAt = Date.now() + leaseMs
    return true
  }

  async release(name, owner) {
    const entry = this._getValid(name)
    if (!entry || entry.owner !== owner) {
      return false
    }
    this.entries.delete(name)
    return true
  }
}

export class MongoLockStore {
  constructor(model = EnrollmentLockModel) {
    this.model = model
  }

  async tryAcquire(name, owner, leaseMs) {
    const now = new Date()

    try {
      const lock = await this.model.findOneAndUpdate(
        {
          _id: name,
          $or: [{ owner: null }, { expiresAt: { $lte: now } }]
        },
        {
          $set: {
            owner,
            expiresAt: new Date(now.getTime() + leaseMs)
          }
        },
        {
          new: true,
          upsert: true,
          setDefaultsOnInsert: true
        }
      )

      return Boolean(lock && lock.owner === owner)
    } catch (error) {
      if (isDuplicateKeyError(error)) {
        return false
      }

      throw error
    }
  }

  async renew(name, owner, leaseMs) {
    const lock = await this.model.findOneAndUpdate(
      { _id: name, owner },
      { $set: { expiresAt: new Date(Date.now() + leaseMs) } },
      { new: true }
    )

    return Boolean(lock)
  }

  async release(name, owner) {
    const lock = await this.model.findOneAndUpdate(
      { _id: name, owner },
      { $set: { owner: null, expiresAt: new Date(0) } },
      { new: true }
    )

    return Boolean(lock)
  }
}

export class DistributedEnrollmentLock {
  constructor(store) {
    this.store = store
  }

  async acquire(name, { leaseMs = 30000, timeoutMs = 30000, retryMs = 100 } = {}) {
    const owner = randomUUID()
    const deadline = Date.now() + timeoutMs

    while (Date.now() < deadline) {
      const acquired = await this.store.tryAcquire(name, owner, leaseMs)

      if (acquired) {
        return this._createLease(name, owner, leaseMs)
      }

      const remainingMs = deadline - Date.now()

      if (remainingMs <= 0) {
        break
      }

      await sleep(Math.min(retryMs, remainingMs))
    }

    throw new Error(`Timed out acquiring distributed lock: ${name}`)
  }

  async run(name, operation, options) {
    const lease = await this.acquire(name, options)

    try {
      const result = await operation(lease)
      await lease.assertOwned()
      return result
    } finally {
      try {
        await lease.release()
      } catch (releaseError) {
        log.error('Failed to release distributed lock', releaseError.message, releaseError, { name })
      }
    }
  }

  _createLease(name, owner, leaseMs) {
    const { store } = this
    const state = {
      lost: false,
      released: false,
      renewal: null
    }

    const renew = async () => {
      if (state.released || state.lost) return
      if (state.renewal) {
        await state.renewal
        return
      }

      state.renewal = (async () => {
        try {
          const ok = await store.renew(name, owner, leaseMs)

          if (!ok && !state.released) {
            state.lost = true
            log.error('Lost ownership of distributed lock', { name })
          }
        } catch (error) {
          state.lost = true
          log.error('Failed to renew distributed lock', error.message, error, { name })
        } finally {
          state.renewal = null
        }
      })()

      await state.renewal
    }

    const interval = setInterval(renew, Math.max(100, Math.floor(leaseMs / 3)))
    if (typeof interval.unref === 'function') {
      interval.unref()
    }

    return {
      async assertOwned() {
        await renew()
        if (state.lost) {
          throw new Error(`Lost ownership of distributed lock: ${name}`)
        }
      },
      async release() {
        if (state.released) return

        state.released = true
        clearInterval(interval)

        if (state.renewal) {
          await state.renewal
        }

        const released = await store.release(name, owner)

        if (!released) {
          state.lost = true
        }
      }
    }
  }
}

const createDefaultStore = () => {
  const { redisUrl } = config

  if (redisUrl) {
    try {
      const RedisClient = Redis.default || Redis
      const client = new RedisClient(redisUrl, {
        keepAlive: true,
        commandTimeout: 2000,
        retryStrategy: times => {
          if (times > 200) {
            log.error('unable to reconnect to redis for enrollment lock')
            return
          }
          return Math.min(times * 50, 2000)
        }
      })

      client.on('error', e => log.error('enrollment lock redis error', e.message, e))
      return new RedisLockStore(client)
    } catch (error) {
      log.error('enrollment lock redis init failed, falling back to MongoDB', error.message, error)
    }
  }

  if (config.env === 'test') {
    const fallbackStore = new MemoryLockStore()
    const mongoStore = new MongoLockStore()
    const owners = new Map()
    const pickStore = () => (mongoose.connection && mongoose.connection.readyState === 1 ? mongoStore : fallbackStore)

    return {
      async tryAcquire(name, owner, leaseMs) {
        const store = pickStore()
        const acquired = await store.tryAcquire(name, owner, leaseMs)
        if (acquired) {
          owners.set(`${name}:${owner}`, store)
        }
        return acquired
      },
      renew(name, owner, leaseMs) {
        const store = owners.get(`${name}:${owner}`) || pickStore()
        return store.renew(name, owner, leaseMs)
      },
      async release(name, owner) {
        const key = `${name}:${owner}`
        const store = owners.get(key) || pickStore()
        owners.delete(key)
        return store.release(name, owner)
      }
    }
  }

  return new MongoLockStore()
}

export default new DistributedEnrollmentLock(createDefaultStore())
