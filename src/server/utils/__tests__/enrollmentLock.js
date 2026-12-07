import { DistributedEnrollmentLock, MongoLockStore, RedisLockStore } from '../enrollmentLock'

jest.mock('../../db/mongo-db')

class InMemoryMongoModel {
  constructor() {
    this.documents = new Map()
  }

  async findOneAndUpdate(filter, update, options = {}) {
    const document = this.documents.get(filter._id)
    const matchesOwner = !('owner' in filter) || document?.owner === filter.owner
    const matchesExpiry =
      !filter.$or ||
      filter.$or.some(condition => {
        if ('owner' in condition) return !document || document.owner === condition.owner
        return !document || document.expiresAt <= condition.expiresAt.$lte
      })
    const matches = document && matchesOwner && matchesExpiry

    if (!matches && !options.upsert) return null
    if (document && !matches && options.upsert) {
      const error = new Error('duplicate key')
      error.code = 11000
      throw error
    }

    const next = {
      ...(document || { _id: filter._id }),
      ...update.$set
    }
    this.documents.set(filter._id, next)
    return next
  }
}

class InMemoryRedisClient {
  constructor() {
    this.entries = new Map()
  }

  _getValid(key) {
    const entry = this.entries.get(key)
    if (!entry) return null
    if (entry.expiresAt <= Date.now()) {
      this.entries.delete(key)
      return null
    }
    return entry
  }

  async set(key, value, pxFlag, leaseMs, nxFlag) {
    expect(pxFlag).toBe('PX')
    expect(nxFlag).toBe('NX')
    if (this._getValid(key)) {
      return null
    }
    this.entries.set(key, { value, expiresAt: Date.now() + Number(leaseMs) })
    return 'OK'
  }

  async eval(script, numKeys, key, owner, leaseMs) {
    expect(numKeys).toBe(1)
    const entry = this._getValid(key)
    if (!entry || entry.value !== owner) {
      return 0
    }
    if (script.includes('pexpire')) {
      entry.expiresAt = Date.now() + Number(leaseMs)
      return 1
    }
    if (script.includes('del')) {
      this.entries.delete(key)
      return 1
    }
    throw new Error('Unsupported script')
  }
}

describe('DistributedEnrollmentLock', () => {
  describe.each([
    ['MongoLockStore', () => new MongoLockStore(new InMemoryMongoModel())],
    ['RedisLockStore', () => new RedisLockStore(new InMemoryRedisClient())]
  ])('%s', (label, createStore) => {
    test('serializes concurrent operations sharing the same lock key', async () => {
      const lock = new DistributedEnrollmentLock(createStore())
      const events = []
      let releaseFirst
      const firstGate = new Promise(resolve => {
        releaseFirst = resolve
      })

      const first = lock.run(
        'global-uniqueness',
        async () => {
          events.push('first-start')
          await firstGate
          events.push('first-end')
        },
        { leaseMs: 1000, timeoutMs: 1000, retryMs: 5 }
      )

      const second = lock.run(
        'global-uniqueness',
        async () => {
          events.push('second-start')
        },
        { leaseMs: 1000, timeoutMs: 1000, retryMs: 5 }
      )

      await new Promise(resolve => setTimeout(resolve, 25))
      expect(events).toEqual(['first-start'])

      releaseFirst()
      await Promise.all([first, second])

      expect(events).toEqual(['first-start', 'first-end', 'second-start'])
    })

    test('times out when lock remains held past timeoutMs', async () => {
      const lock = new DistributedEnrollmentLock(createStore())
      const lease = await lock.acquire('global-uniqueness', { leaseMs: 5000, timeoutMs: 100, retryMs: 5 })

      try {
        await expect(lock.acquire('global-uniqueness', { leaseMs: 5000, timeoutMs: 30, retryMs: 5 })).rejects.toThrow(
          'Timed out acquiring distributed lock'
        )
      } finally {
        await lease.release()
      }
    })
  })

  test('prevents a stale owner from renewing or releasing a re-acquired MongoDB lease', async () => {
    const model = new InMemoryMongoModel()
    const lock = new DistributedEnrollmentLock(new MongoLockStore(model))
    const lease = await lock.acquire('global-uniqueness', { leaseMs: 50, timeoutMs: 100, retryMs: 5 })

    model.documents.set('global-uniqueness', {
      _id: 'global-uniqueness',
      owner: 'new-owner',
      expiresAt: new Date(Date.now() + 5000)
    })

    await expect(lease.assertOwned()).rejects.toThrow('Lost ownership')
    await lease.release()
    expect(model.documents.get('global-uniqueness')).toHaveProperty('owner', 'new-owner')
  })

  test('prevents a stale owner from renewing or releasing a re-acquired Redis lease', async () => {
    const redis = new InMemoryRedisClient()
    const lock = new DistributedEnrollmentLock(new RedisLockStore(redis))
    const lease = await lock.acquire('global-uniqueness', { leaseMs: 50, timeoutMs: 100, retryMs: 5 })

    redis.entries.set('lock:global-uniqueness', {
      value: 'new-owner',
      expiresAt: Date.now() + 5000
    })

    await expect(lease.assertOwned()).rejects.toThrow('Lost ownership')
    await lease.release()
    expect(redis.entries.get('lock:global-uniqueness')).toHaveProperty('value', 'new-owner')
  })

  test('bounds a slow store tryAcquire by timeoutMs and releases late acquisitions', async () => {
    let releasedArgs = null
    let resolveRelease
    const releaseDone = new Promise(resolve => {
      resolveRelease = resolve
    })

    const slowStore = {
      async tryAcquire(name, owner, leaseMs, maxWaitMs) {
        expect(maxWaitMs).toBeGreaterThan(0)
        expect(maxWaitMs).toBeLessThanOrEqual(25)
        await new Promise(resolve => setTimeout(resolve, 60))
        return true
      },
      async renew() {
        return true
      },
      async release(name, owner) {
        releasedArgs = { name, owner }
        resolveRelease()
        return true
      }
    }

    const lock = new DistributedEnrollmentLock(slowStore)

    await expect(lock.acquire('global-uniqueness', { leaseMs: 1000, timeoutMs: 25, retryMs: 5 })).rejects.toThrow(
      'Timed out acquiring distributed lock'
    )

    await releaseDone
    expect(releasedArgs).toMatchObject({ name: 'global-uniqueness', owner: expect.any(String) })
  })

  test('releases the lock when a stalled callback exceeds maxHoldMs so subsequent callers succeed', async () => {
    const lock = new DistributedEnrollmentLock(new MongoLockStore(new InMemoryMongoModel()))

    await expect(
      lock.run('global-uniqueness', () => new Promise(() => {}), {
        leaseMs: 100,
        timeoutMs: 100,
        maxHoldMs: 40
      })
    ).rejects.toThrow('Distributed lock hold time exceeded')

    await expect(
      lock.run('global-uniqueness', async () => 'recovered', {
        leaseMs: 100,
        timeoutMs: 100,
        maxHoldMs: 100
      })
    ).resolves.toBe('recovered')
  })

  test('assertOwned() rejects after lease is released', async () => {
    const lock = new DistributedEnrollmentLock(new MongoLockStore(new InMemoryMongoModel()))
    const lease = await lock.acquire('global-uniqueness', { leaseMs: 1000, timeoutMs: 100, retryMs: 5 })

    await lease.release()
    await expect(lease.assertOwned()).rejects.toThrow('Lost ownership')
  })

  test('aborts lease.signal immediately before awaiting a stalled store release and bounds cleanup', async () => {
    let signalAbortedBeforeReleaseResolved = false

    const stalledReleaseStore = {
      async tryAcquire() {
        return true
      },
      async renew() {
        return true
      },
      async release() {
        return new Promise(() => {})
      }
    }

    const lock = new DistributedEnrollmentLock(stalledReleaseStore)
    let capturedSignal = null

    await expect(
      lock.run(
        'global-uniqueness',
        lease =>
          new Promise(() => {
            capturedSignal = lease.signal
            capturedSignal.addEventListener('abort', () => {
              signalAbortedBeforeReleaseResolved = true
            })
          }),
        { leaseMs: 60, timeoutMs: 100, maxHoldMs: 30 }
      )
    ).rejects.toThrow('Distributed lock hold time exceeded')

    expect(signalAbortedBeforeReleaseResolved).toBe(true)
    expect(capturedSignal.aborted).toBe(true)
  })
})
