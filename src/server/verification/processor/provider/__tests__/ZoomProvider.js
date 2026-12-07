// @flow

import MockAdapter from 'axios-mock-adapter'
import { first, last, fromPairs, keys } from 'lodash'

import getZoomProvider from '../ZoomProvider'
import { ZoomAPIError, ZoomLicenseType } from '../../../utils/constants'
import createMockingHelper from '../../../api/__tests__/__util__'
import { levelConfigs } from '../../../../../imports/logger/options'
import GoodIDUtils from '../../../../goodid/utils'
import enrollmentLock, { DistributedEnrollmentLock, MongoLockStore } from '../../../../utils/enrollmentLock'

jest.mock('../../../../utils/enrollmentLock', () => {
  const actual = jest.requireActual('../../../../utils/enrollmentLock')

  return {
    __esModule: true,
    ...actual,
    default: {
      run: jest.fn((name, operation) => operation({ assertOwned: jest.fn().mockResolvedValue() }))
    }
  }
})

// make sure age test fails
GoodIDUtils.ageGenderCheck = jest.fn().mockResolvedValue({ age: { min: 15, max: 15 } })

const ZoomProvider = getZoomProvider()
let helper
let zoomServiceMock

const licenseKey = 'fake-license'
const licenseType = ZoomLicenseType.Browser
const sessionToken = 'fake-session-id'
const enrollmentIdentifier = 'fake-enrollment-identifier'
const enrollmentResultBlob = 'FaKEresULtBloB=='

const payload = {
  sessionId: sessionToken,
  faceScan: Buffer.alloc(32),
  auditTrailImage: 'data:image/png:FaKEimagE==',
  lowQualityAuditTrailImage: 'data:image/png:FaKEimagE=='
}

const createLoggerMock = () => fromPairs(['log', ...keys(levelConfigs.levels)].map(logFn => [logFn, jest.fn()]))

const testSuccessfullEnrollment = async (alreadyEnrolled = false, resultBlob = null) => {
  const onEnrollmentProcessing = jest.fn()
  const wrappedResponse = expect(ZoomProvider.enroll(enrollmentIdentifier, payload, onEnrollmentProcessing)).resolves

  await wrappedResponse.toHaveProperty('isVerified', true)
  await wrappedResponse.toHaveProperty('alreadyEnrolled', alreadyEnrolled)

  if (resultBlob) {
    await wrappedResponse.toHaveProperty('resultBlob', resultBlob)
  }

  expect(onEnrollmentProcessing).toHaveBeenNthCalledWith(1, { isLive: true, isNotMatch: false })
  expect(onEnrollmentProcessing).toHaveBeenNthCalledWith(2, { isDuplicate: false })
  expect(onEnrollmentProcessing).toHaveBeenNthCalledWith(3, { isEnrolled: true })
}

const testSuccessfullReEnrollment = async (alreadyEnrolled = false, resultBlob = null) => {
  const onEnrollmentProcessing = jest.fn()
  const wrappedResponse = expect(ZoomProvider.enroll(enrollmentIdentifier, payload, onEnrollmentProcessing)).resolves

  await wrappedResponse.toHaveProperty('isVerified', true)
  await wrappedResponse.toHaveProperty('alreadyEnrolled', alreadyEnrolled)

  if (resultBlob) {
    await wrappedResponse.toHaveProperty('resultBlob', resultBlob)
  }

  expect(onEnrollmentProcessing).toHaveBeenNthCalledWith(1, { isLive: true, isNotMatch: false })
  expect(onEnrollmentProcessing).toHaveBeenNthCalledWith(2, { isEnrolled: true })
}

const testEnrollmentError = async errorMessage => {
  const onProcessingMock = jest.fn()
  const wrappedResponse = expect(ZoomProvider.enroll(enrollmentIdentifier, payload, onProcessingMock)).rejects

  await wrappedResponse.toThrow(errorMessage)
  return { onProcessingMock, wrappedResponse }
}

const testEnrollmentServiceError = async errorMessage => {
  const { onProcessingMock, wrappedResponse } = await testEnrollmentError(errorMessage)

  await wrappedResponse.not.toHaveProperty('response')
  expect(onProcessingMock).not.toHaveBeenCalled()
}

const testSuccessfullEnrollmentDispose = async (enrollmentIdentifier, withCustomServer = false, loggerMock = null) => {
  const _ = withCustomServer
  const mockFn = `mock${_ ? 'Success' : ''}RemoveEnrollment${_ ? '' : 'NotSupported'}`

  helper[mockFn](enrollmentIdentifier)
  await expect(ZoomProvider.dispose(enrollmentIdentifier, loggerMock)).resolves.toBeUndefined()
}

describe('ZoomProvider', () => {
  beforeAll(() => {
    zoomServiceMock = new MockAdapter(ZoomProvider.api.http)
    helper = createMockingHelper(zoomServiceMock)
  })

  afterEach(() => {
    zoomServiceMock.reset()
    enrollmentLock.run.mockReset()
    enrollmentLock.run.mockImplementation((name, operation) =>
      operation({ assertOwned: jest.fn().mockResolvedValue() })
    )
  })

  afterAll(() => {
    zoomServiceMock.restore()
    zoomServiceMock = null
    helper = null
  })

  test('isValidLicenseType() validates license type', () => {
    const { Browser, Mobile } = ZoomLicenseType

    ;[Browser, Mobile].forEach(type => expect(ZoomProvider.isValidLicenseType(type)).toBeTruthy())

    expect(ZoomProvider.isValidLicenseType('unknown')).toBeFalsy()
  })

  test('getLicenseKey() should return license key', async () => {
    helper.mockSuccessLicenseKey(licenseType, licenseKey)

    await expect(ZoomProvider.getLicenseKey(licenseType)).resolves.toEqual(licenseKey)
  })

  test('issueToken() should return session token', async () => {
    helper.mockSuccessSessionToken(sessionToken)

    await expect(ZoomProvider.issueToken()).resolves.toEqual(sessionToken)
  })

  test('isValid() validates payload if facemap and images are present', () => {
    expect(ZoomProvider.isPayloadValid(payload)).toBeTruthy()
    expect(ZoomProvider.isPayloadValid({})).toBeFalsy()
  })

  test('enroll() returns successfull response if liveness passed, no duplicates found and enrollment was successfull', async () => {
    helper.mockEnrollmentNotFound(enrollmentIdentifier)
    helper.mockSuccessEnrollment(enrollmentIdentifier)
    helper.mockEmptyResultsFaceSearch(enrollmentIdentifier)
    helper.mock3dDatabaseEnrollmentSuccess(enrollmentIdentifier)

    // should return alreadyEnrolled = false
    await testSuccessfullEnrollment(false)
  })

  test('enroll() accepts age estimates whose midpoint meets the minimum age', async () => {
    GoodIDUtils.ageGenderCheck.mockResolvedValueOnce({ age: { min: 15, max: 17 } })
    helper.mockEnrollmentNotFound(enrollmentIdentifier)
    helper.mockSuccessEnrollmentUnderAge(enrollmentIdentifier)
    helper.mockEmptyResultsFaceSearch(enrollmentIdentifier)
    helper.mock3dDatabaseEnrollmentSuccess(enrollmentIdentifier)

    await testSuccessfullEnrollment(false)
  })

  test('enroll() returns resultBlob on successfull response', async () => {
    helper.mockEnrollmentNotFound(enrollmentIdentifier)
    helper.mockSuccessEnrollment(enrollmentIdentifier, enrollmentResultBlob)
    helper.mockEmptyResultsFaceSearch(enrollmentIdentifier)
    helper.mock3dDatabaseEnrollmentSuccess(enrollmentIdentifier)

    // should return alreadyEnrolled = false
    await testSuccessfullEnrollment(false, enrollmentResultBlob)
  })

  test('enroll() calls match 3d if already enrolled', async () => {
    helper.mockEnrollmentFound(enrollmentIdentifier)
    helper.mockSuccessReadEnrollmentIndex(enrollmentIdentifier)
    helper.mockSuccessUpdateEnrollment(enrollmentIdentifier)
    helper.mockEmptyResultsFaceSearch(enrollmentIdentifier)

    // should return alreadyEnrolled = true
    await testSuccessfullReEnrollment(true)

    const { post: postHistory } = zoomServiceMock.history
    const postRequest = first(postHistory)

    // 1nd post should be POST /match-3d-3d (match & update facemap)
    expect(postRequest).not.toBeUndefined()
    expect(postRequest).toHaveProperty('data')
    expect(postRequest).toHaveProperty('url', '/match-3d-3d')
    expect(JSON.parse(postRequest.data)).toHaveProperty('externalDatabaseRefID', enrollmentIdentifier)
  })

  test('enroll() calls indexing if already enrolled but not indexed', async () => {
    helper.mockEnrollmentFound(enrollmentIdentifier)
    helper.mockEnrollmentNotExistsDuringReadIndex(enrollmentIdentifier)
    helper.mockSuccessUpdateEnrollment(enrollmentIdentifier)
    helper.mockEmptyResultsFaceSearch(enrollmentIdentifier)
    helper.mock3dDatabaseEnrollmentSuccess(enrollmentIdentifier)

    // should return alreadyEnrolled = true
    await testSuccessfullEnrollment(true)

    const { post: postHistory } = zoomServiceMock.history
    const postRequest = last(postHistory)

    // last post should be POST /3d-db/enroll (facemap indexing)
    expect(postRequest).not.toBeUndefined()
    expect(postRequest).toHaveProperty('data')
    expect(postRequest).toHaveProperty('url', '/3d-db/enroll')
    expect(JSON.parse(postRequest.data)).toHaveProperty('externalDatabaseRefID', enrollmentIdentifier)
  })

  test('enroll() skips indexing if already enrolled and indexed', async () => {
    helper.mockEnrollmentFound(enrollmentIdentifier)
    helper.mockSuccessReadEnrollmentIndex(enrollmentIdentifier)
    helper.mockSuccessUpdateEnrollment(enrollmentIdentifier)
    helper.mockEmptyResultsFaceSearch(enrollmentIdentifier)

    // should return alreadyEnrolled = true
    await testSuccessfullReEnrollment(true)

    const { post: postHistory } = zoomServiceMock.history

    // no indexing requests should be in the calls history
    postHistory.forEach(({ url }) => expect(url).not.toEqual('/3d-db/enroll'))
  })

  test('enroll() throws if liveness check fails', async () => {
    helper.mockEnrollmentNotFound(enrollmentIdentifier)
    helper.mockFailedEnrollment(enrollmentIdentifier)

    const onEnrollmentProcessing = jest.fn()
    const wrappedResponse = expect(ZoomProvider.enroll(enrollmentIdentifier, payload, onEnrollmentProcessing)).rejects

    await wrappedResponse.toThrow(helper.failedLivenessMessage)
    await wrappedResponse.toHaveProperty('response')
    await wrappedResponse.toHaveProperty('response.isLive', false)
    await wrappedResponse.toHaveProperty('response.isVerified', false)

    expect(onEnrollmentProcessing).toHaveBeenNthCalledWith(1, { isLive: false })
  })

  test('enroll() throws with resultBlob if enrollment fails', async () => {
    helper.mockEnrollmentNotFound(enrollmentIdentifier)
    helper.mockFailedEnrollment(enrollmentIdentifier, enrollmentResultBlob)

    const onEnrollmentProcessing = jest.fn()
    const wrappedResponse = expect(ZoomProvider.enroll(enrollmentIdentifier, payload, onEnrollmentProcessing)).rejects

    await wrappedResponse.toHaveProperty('response.resultBlob', enrollmentResultBlob)
  })

  test('enroll() throws if already enrolled and facemap not match', async () => {
    helper.mockEnrollmentFound(enrollmentIdentifier)
    helper.mockFailedUpdateEnrollment(enrollmentIdentifier, true)

    const onEnrollmentProcessing = jest.fn()
    const wrappedResponse = expect(ZoomProvider.enroll(enrollmentIdentifier, payload, onEnrollmentProcessing)).rejects

    await wrappedResponse.toThrow(helper.failedMatchMessage)
    await wrappedResponse.toHaveProperty('response')
    await wrappedResponse.toHaveProperty('response.isNotMatch', true)
    await wrappedResponse.toHaveProperty('response.isVerified', false)

    expect(onEnrollmentProcessing).toHaveBeenNthCalledWith(1, { isNotMatch: true })
  })

  test('enroll() throws if duplicates found', async () => {
    helper.mockEnrollmentNotFound(enrollmentIdentifier)
    helper.mockSuccessEnrollment(enrollmentIdentifier)
    helper.mockDuplicateFound(enrollmentIdentifier)

    const onEnrollmentProcessing = jest.fn()
    const wrappedResponse = expect(ZoomProvider.enroll(enrollmentIdentifier, payload, onEnrollmentProcessing)).rejects

    await wrappedResponse.toThrow(helper.duplicateFoundMessage)
    await wrappedResponse.toHaveProperty('response')
    await wrappedResponse.toHaveProperty('response.isDuplicate', true)
    await wrappedResponse.toHaveProperty('response.isVerified', false)

    expect(onEnrollmentProcessing).toHaveBeenNthCalledWith(1, { isLive: true, isNotMatch: false })
    expect(onEnrollmentProcessing).toHaveBeenNthCalledWith(2, { isDuplicate: true })
  })

  describe('concurrent enrollments', () => {
    const indexedIdentifiers = new Set()
    let spies = []

    class InMemoryLockModel {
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

    const useRealLock = () => {
      const realLock = new DistributedEnrollmentLock(new MongoLockStore(new InMemoryLockModel()))

      enrollmentLock.run.mockImplementation((name, operation) =>
        realLock.run(name, operation, { leaseMs: 5000, timeoutMs: 5000, retryMs: 5 })
      )
    }

    afterEach(() => {
      spies.forEach(spy => spy.mockRestore())
      spies = []
      indexedIdentifiers.clear()
    })

    test('enroll() serializes duplicate search and indexing across different identifiers', async () => {
      const identifiers = ['first-enrollment-identifier', 'second-enrollment-identifier']
      let activeCriticalSection = 0
      let maxConcurrentCriticalSection = 0

      useRealLock()

      const { api } = ZoomProvider

      spies = [
        jest.spyOn(api, 'readEnrollment').mockRejectedValue({ name: ZoomAPIError.FacemapNotFound }),
        jest.spyOn(api, 'readEnrollmentIndex').mockImplementation(async identifier => {
          if (!indexedIdentifiers.has(identifier)) {
            const err = new Error('not indexed')
            err.name = ZoomAPIError.FacemapNotFound
            throw err
          }
          return { ok: true }
        }),
        jest.spyOn(api, 'submitEnrollment').mockResolvedValue({ ageV2GroupEnumInt: 3 }),
        jest.spyOn(api, 'faceSearch').mockImplementation(async () => {
          activeCriticalSection++
          maxConcurrentCriticalSection = Math.max(maxConcurrentCriticalSection, activeCriticalSection)
          await new Promise(resolve => setTimeout(resolve, 15))
          return {
            results: [...indexedIdentifiers].map(id => ({ identifier: id, matchLevel: 10 }))
          }
        }),
        jest.spyOn(api, 'indexEnrollment').mockImplementation(async identifier => {
          indexedIdentifiers.add(identifier)
          activeCriticalSection--
        })
      ]

      const results = await Promise.allSettled(
        identifiers.map(identifier => ZoomProvider.enroll(identifier, payload, jest.fn(), true))
      )

      const accepted = results.filter(({ status }) => status === 'fulfilled')
      const rejected = results.filter(({ status }) => status === 'rejected')

      expect(accepted).toHaveLength(1)
      expect(rejected).toHaveLength(1)
      expect(rejected[0].reason).toHaveProperty('response.isDuplicate', true)
      expect(maxConcurrentCriticalSection).toBe(1)
      expect(indexedIdentifiers).toEqual(new Set(['first-enrollment-identifier']))
      expect(enrollmentLock.run).toHaveBeenCalledWith(
        `facetec-uniqueness:${ZoomProvider.api.defaultSearchIndexName}`,
        expect.any(Function),
        expect.any(Object)
      )
    })

    test('enroll() skips duplicate indexing when a concurrent request for the same identifier already indexed it', async () => {
      useRealLock()

      const { api } = ZoomProvider
      let enrolledInDb = false

      spies = [
        jest.spyOn(api, 'readEnrollment').mockImplementation(async () => {
          if (!enrolledInDb) {
            const err = new Error('not enrolled')
            err.name = ZoomAPIError.FacemapNotFound
            throw err
          }
          return { ok: true }
        }),
        jest.spyOn(api, 'readEnrollmentIndex').mockImplementation(async identifier => {
          if (!indexedIdentifiers.has(identifier)) {
            const err = new Error('not indexed')
            err.name = ZoomAPIError.FacemapNotFound
            throw err
          }
          return { ok: true }
        }),
        jest.spyOn(api, 'submitEnrollment').mockImplementation(async () => {
          enrolledInDb = true
          return { ageV2GroupEnumInt: 3 }
        }),
        jest.spyOn(api, 'updateEnrollment').mockResolvedValue({ ageV2GroupEnumInt: 3 }),
        jest.spyOn(api, 'faceSearch').mockImplementation(async () => {
          await new Promise(resolve => setTimeout(resolve, 25))
          return { results: [] }
        }),
        jest.spyOn(api, 'indexEnrollment').mockImplementation(async identifier => {
          indexedIdentifiers.add(identifier)
        })
      ]

      const firstPromise = ZoomProvider.enroll(enrollmentIdentifier, payload, jest.fn(), true)
      await new Promise(resolve => setTimeout(resolve, 5))
      const secondPromise = ZoomProvider.enroll(enrollmentIdentifier, payload, jest.fn(), true)

      const results = await Promise.all([firstPromise, secondPromise])

      expect(results[0]).toHaveProperty('isVerified', true)
      expect(results[1]).toHaveProperty('isVerified', true)
      expect(api.faceSearch).toHaveBeenCalledTimes(1)
      expect(api.indexEnrollment).toHaveBeenCalledTimes(1)
    })

    test('enroll() aborts stalled FaceTec search when maxHoldMs expires and releases the lock', async () => {
      const realLock = new DistributedEnrollmentLock(new MongoLockStore(new InMemoryLockModel()))

      enrollmentLock.run.mockImplementation((name, operation) =>
        realLock.run(name, operation, { leaseMs: 100, timeoutMs: 100, maxHoldMs: 40, retryMs: 5 })
      )

      const { api } = ZoomProvider
      let capturedSignal = null

      spies = [
        jest.spyOn(api, 'readEnrollment').mockRejectedValue({ name: ZoomAPIError.FacemapNotFound }),
        jest.spyOn(api, 'submitEnrollment').mockResolvedValue({ ageV2GroupEnumInt: 3 }),
        jest.spyOn(api, 'faceSearch').mockImplementation(
          (_identifier, _matchLevel, _indexName, _logger, requestOptions) =>
            new Promise((_resolve, reject) => {
              capturedSignal = requestOptions && requestOptions.signal
              if (capturedSignal) {
                capturedSignal.addEventListener('abort', () => reject(new Error('aborted')))
              }
            })
        )
      ]

      await expect(ZoomProvider.enroll(enrollmentIdentifier, payload, jest.fn(), true)).rejects.toThrow(
        'Distributed lock hold time exceeded'
      )
      expect(capturedSignal).not.toBeNull()
      expect(capturedSignal.aborted).toBe(true)
    })
  })

  test('enroll() throws if enroll to 3D Database fails', async () => {
    helper.mockEnrollmentNotFound(enrollmentIdentifier)
    helper.mockSuccessEnrollment(enrollmentIdentifier)
    helper.mockEmptyResultsFaceSearch(enrollmentIdentifier)
    helper.mock3dDatabaseEnrollmentFailed(enrollmentIdentifier)

    const onEnrollmentProcessing = jest.fn()
    const wrappedResponse = expect(ZoomProvider.enroll(enrollmentIdentifier, payload, onEnrollmentProcessing)).rejects

    await wrappedResponse.toThrow(helper.failedEnrollmentMessage)
    await wrappedResponse.toHaveProperty('response')
    await wrappedResponse.toHaveProperty('response.isEnrolled', false)
    await wrappedResponse.toHaveProperty('response.isVerified', false)

    expect(onEnrollmentProcessing).toHaveBeenNthCalledWith(1, { isLive: true, isNotMatch: false })
    expect(onEnrollmentProcessing).toHaveBeenNthCalledWith(2, { isDuplicate: false })
    expect(onEnrollmentProcessing).toHaveBeenNthCalledWith(3, { isEnrolled: false })
  })

  test('enroll() throws on any Zoom service error and terminates without returning any response or calling callback', async () => {
    const uri = helper.enrollmentUri(enrollmentIdentifier)
    const unexpectedError = 'Unexpected error during search'

    zoomServiceMock.onGet(uri).replyOnce(500).onGet(uri).networkErrorOnce()

    await testEnrollmentServiceError(helper.serviceErrorMessage)
    await testEnrollmentServiceError('Network Error')

    zoomServiceMock.reset()

    helper.mockEnrollmentNotFound(enrollmentIdentifier)
    helper.mockSuccessEnrollment(enrollmentIdentifier)
    helper.mockFailedSearch(enrollmentIdentifier, unexpectedError)

    await testEnrollmentError(unexpectedError)
  })

  test('isEnrollmentIndexed() checks enrollment existence', async () => {
    helper.mockSuccessReadEnrollmentIndex(enrollmentIdentifier)
    await expect(ZoomProvider.isEnrollmentIndexed(enrollmentIdentifier)).resolves.toBe(true)
    zoomServiceMock.reset()

    helper.mockEnrollmentNotExistsDuringReadIndex(enrollmentIdentifier)
    await expect(ZoomProvider.isEnrollmentIndexed(enrollmentIdentifier)).resolves.toBe(false)
  })

  test("dispose() removes existing enrollment, doesn't throws for unexisting", async () => {
    helper.mockSuccessRemoveEnrollmentFromIndex(enrollmentIdentifier)
    await testSuccessfullEnrollmentDispose(enrollmentIdentifier)

    zoomServiceMock.reset()
    helper.mockEnrollmentNotExistsDuringRemoveFromIndex(enrollmentIdentifier)
    await testSuccessfullEnrollmentDispose(enrollmentIdentifier)
  })

  test("dispose() logs if ZoOm server doesn't support remove enrollment", async () => {
    const loggerMock = createLoggerMock()

    helper.mockSuccessRemoveEnrollmentFromIndex(enrollmentIdentifier)
    await testSuccessfullEnrollmentDispose(enrollmentIdentifier, false, loggerMock)

    expect(loggerMock.warn).toBeCalledWith("ZoOm server doesn't supports removing enrollments", {
      enrollmentIdentifier
    })
  })

  test('dispose() removes existing enrollment from the external DB on the custom server', async () => {
    const loggerMock = createLoggerMock()

    helper.mockSuccessRemoveEnrollmentFromIndex(enrollmentIdentifier)
    await testSuccessfullEnrollmentDispose(enrollmentIdentifier, true, loggerMock)

    const deleteRequest = first(zoomServiceMock.history.delete)

    expect(deleteRequest).not.toBeUndefined()
    expect(deleteRequest).toHaveProperty('url', helper.enrollmentUri(enrollmentIdentifier))
    expect(loggerMock.warn).not.toBeCalledWith("ZoOm server doesn't supports removing enrollments")
  })

  test('dispose() throws on Zoom service error', async () => {
    helper.mockServiceErrorDuringRemoveFromIndex(enrollmentIdentifier)

    await expect(ZoomProvider.dispose(enrollmentIdentifier)).rejects.toThrow(helper.serviceErrorMessage)
  })
})
