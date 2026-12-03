// @flow
import { get, once, omitBy, bindAll, values, isError } from 'lodash'

import initZoomAPI from '../../api/ZoomAPI'

import {
  ZoomAPIError,
  duplicateFoundMessage,
  successfullyEnrolledMessage,
  alreadyEnrolledMessage,
  ZoomLicenseType
} from '../../utils/constants'

import { faceSnapshotFields } from '../../utils/logger'
import logger from '../../../../imports/logger'
import ServerConfig from '../../../server.config'

import { type IEnrollmentProvider } from '../typings'
import { strcasecmp } from '../../../utils/string'
import GoodIDUtils from '../../../goodid/utils'

class ZoomProvider implements IEnrollmentProvider {
  api = null
  logger = null

  constructor(api, Config, logger) {
    const { skipFaceVerification, disableFaceVerification, minAgeGroup } = Config

    this.minAgeGroup = minAgeGroup
    this.api = api
    this.logger = logger
    this.storeRecords = !disableFaceVerification && !skipFaceVerification

    bindAll(this, ['_enrollmentOperation'])
  }

  isPayloadValid(payload: any): boolean {
    return !faceSnapshotFields.some(field => !payload[field])
  }

  isValidLicenseType(licenseType: string): boolean {
    return values(ZoomLicenseType).includes(licenseType)
  }

  async getLicenseKey(licenseType, customLogger = null): Promise<any> {
    const { api } = this
    const { key } = await api.getLicenseKey(licenseType, customLogger)

    return key
  }

  async issueToken(customLogger = null): Promise<string> {
    const { api } = this
    const { sessionToken } = await api.getSessionToken(customLogger)

    return sessionToken
  }

  async enroll(
    enrollmentIdentifier: string,
    payload: any,
    onEnrollmentProcessing: (payload: IEnrollmentEventPayload) => void | Promise<void>,
    skipAgeCheck = false,
    customLogger = null
  ): Promise<any> {
    const { api, logger, storeRecords } = this
    const log = customLogger || logger
    const { defaultMinimalMatchLevel, defaultSearchIndexName } = api
    const { LivenessCheckFailed, SecurityCheckFailed, FacemapDoesNotMatch } = ZoomAPIError

    // send event to onEnrollmentProcessing
    const notifyProcessor = async eventPayload => onEnrollmentProcessing(eventPayload)
    const isLargeTextField = field => ['Base64', 'Blob'].some(suffix => field.endsWith(suffix))
    const redactedFields = ['callData', 'additionalSessionData', 'serverInfo']

    let resultBlob
    let isLive = true
    let isNotMatch = false
    let isEnrolled = true

    // reads resultBLob from response
    const fetchResult = response => (resultBlob = get(response, 'scanResultBlob'))

    // throws custom exception related to the predefined verification cases
    // e.g. livenes wasn't passed, duplicate found etc
    const throwException = (errorOrMessage, customResponse, originalResponse = {}) => {
      let exception = errorOrMessage
      let { response } = exception || {}

      if (!isError(errorOrMessage)) {
        exception = new Error(errorOrMessage)
        response = originalResponse
      }

      // removing debug fields and all large data (e.g.
      // images, facemaps), keeping just 'scanResultBlob'
      const redactedResponse = omitBy(response, (_, field) => redactedFields.includes(field) || isLargeTextField(field))

      exception.response = {
        ...redactedResponse,
        ...customResponse,
        isVerified: false
      }

      throw exception
    }

    // 1. Determining which operation we need to perform
    // a) if face verification disabled we'll check liveness only
    let alreadyEnrolled = false
    let methodToInvoke
    let methodArgs = [payload, customLogger]

    // b) if face verification enabled, we're checking is facescan already uploaded & enrolled
    // if (storeRecords) { // we now always store enrollments even for dev env
    // refactored - using a separate method was added after initial implementation
    // instead of the direct API call
    alreadyEnrolled = await this.isEnrollmentExists(enrollmentIdentifier, customLogger)
    // if already enrolled, will call /match-3d
    // othwerise (if not enrolled/stored yet) - /enroll
    methodToInvoke = alreadyEnrolled ? 'updateEnrollment' : 'submitEnrollment'
    // match/enroll requires enromment identifier, pre-prepding it to the args list
    methodArgs.unshift(enrollmentIdentifier)
    // }

    // 2. performing liveness check and storing facescan / audit trail images (if need)
    try {
      const enrollResult = await api[methodToInvoke](...methodArgs)

      fetchResult(enrollResult)

      log.debug('liveness enrollment success:', {
        methodToInvoke,
        enrollmentIdentifier,
        alreadyEnrolled,
        enrollResult,
        skipAgeCheck
      })

      if (skipAgeCheck !== true && enrollResult.ageV2GroupEnumInt < this.minAgeGroup) {
        const { age } = await GoodIDUtils.ageGenderCheck(payload.auditTrailImage)
        if ((age.min + age.max) / 2 < 16) {
          log.debug('age check failed', { enrollmentIdentifier, ageGroup: enrollResult.ageV2GroupEnumInt, awsAge: age })
          const e = new Error('age check failed')
          e.name = 'AgeCheck'
          throw e
        } else {
          log.debug('age check recover:', {
            enrollmentIdentifier,
            ageGroup: enrollResult.ageV2GroupEnumInt,
            awsAge: age
          })
        }
      }
    } catch (exception) {
      const { name, message, response } = exception

      log.warn('enroll failed:', { enrollmentIdentifier, name, message })
      if ('AgeCheck' === name) {
        await notifyProcessor({ isUnderAge: true })
        throwException(message, { isUnderAge: true }, response)
      }
      // if facemap doesn't match we won't show retry screen
      if (FacemapDoesNotMatch === name) {
        isNotMatch = true

        await notifyProcessor({ isNotMatch })
        log.warn(message, { enrollmentIdentifier })

        // so we'll reject with isNotMatch: true instead
        // to show the error screen on app side immediately
        // notifying about liveness check failed
        throwException(message, { isNotMatch }, response)
      }

      // fetching resultBlob
      fetchResult(response)

      // if liveness / security issues were detected
      if ([LivenessCheckFailed, SecurityCheckFailed].includes(name)) {
        isLive = false

        // notifying about liveness check failed
        await notifyProcessor({ isLive })
        log.warn(message, { enrollmentIdentifier })
        throwException(message, { isLive, resultBlob }, response)
      }

      // if had response and blob - re-throw with scanResultBlob
      if (response && resultBlob) {
        throwException(exception, { resultBlob })
      }

      // otherwise just re-throwing exception and stopping processing
      throw exception
    }

    // notifying about liveness / match passed or not
    await notifyProcessor({ isLive, isNotMatch })

    // if wasn't already enrolled -  this means it wasn't also indexed
    let alreadyIndexed = false

    if (alreadyEnrolled) {
      // if already enrolled - need to check was it already indexed or not
      alreadyIndexed = await this.isEnrollmentIndexed(enrollmentIdentifier, customLogger)
    }

    // next steps are performed only if face verification enabled
    // if already enrolled and already indexed then passed match-3d, no need to facesearch
    log.debug('Preparing enrollment to uniqueness index:', { enrollmentIdentifier, alreadyEnrolled, alreadyIndexed })
    if (storeRecords && !alreadyIndexed) {
      const findDuplicate = async () => {
        const { results, ...faceSearchResponse } = await api.faceSearch(
          enrollmentIdentifier,
          defaultMinimalMatchLevel,
          defaultSearchIndexName,
          customLogger
        )

        log.debug('duplicate search result:', { enrollmentIdentifier, results, faceSearchResponse })
        // excluding own enrollmentIdentifier
        const duplicate = results.find(
          ({ identifier: matchId, matchLevel }) =>
            strcasecmp(matchId, enrollmentIdentifier) && Number(matchLevel) >= defaultMinimalMatchLevel
        )

        return { duplicate, faceSearchResponse }
      }

      const rejectDuplicate = async ({ duplicate, faceSearchResponse }) => {
        await notifyProcessor({ isDuplicate: true })
        log.warn(duplicateFoundMessage, { duplicate, enrollmentIdentifier })
        throwException(duplicateFoundMessage, { isDuplicate: true, duplicate }, faceSearchResponse)
      }

      // 3. early duplicates check, avoids indexing already known duplicates
      const preIndexSearch = await findDuplicate()

      if (preIndexSearch.duplicate) {
        await rejectDuplicate(preIndexSearch)
      }

      // 4. indexing uploaded & stored face scan to the 3D Database
      log.debug('Preparing enrollment to index:', { enrollmentIdentifier, alreadyEnrolled, alreadyIndexed })

      try {
        await api.indexEnrollment(enrollmentIdentifier, defaultSearchIndexName, customLogger)
        log.debug('New enrollment indexed:', { enrollmentIdentifier })
      } catch (exception) {
        const { response, message } = exception

        // without a response (e.g. timeout) the record may have been indexed anyway
        if (!response) {
          await this._removeUnverifiedFromIndex(enrollmentIdentifier, customLogger)
          throw exception
        }

        isEnrolled = false

        await notifyProcessor({ isEnrolled })
        throwException(message, { isEnrolled }, response)
      }

      // 5. concurrent enrollments of the same face (e.g. different wallets) could all pass the early check.
      // Each one indexes before searching again, so at least one of them sees the other, any match rejects.
      // An unverified record must not stay indexed, otherwise a retry would skip the uniqueness check.
      try {
        const postIndexSearch = await findDuplicate()

        if (postIndexSearch.duplicate) {
          await rejectDuplicate(postIndexSearch)
        }
      } catch (exception) {
        await this._removeUnverifiedFromIndex(enrollmentIdentifier, customLogger)
        throw exception
      }

      await notifyProcessor({ isDuplicate: false })
    }

    // preparing corresponding success message depinding of the alreadyEnrolled status
    const enrollmentStatus = alreadyEnrolled ? alreadyEnrolledMessage : successfullyEnrolledMessage

    // notifying about successfull enrollment
    await notifyProcessor({ isEnrolled })

    // returning successfull result
    return { isVerified: true, alreadyEnrolled, alreadyIndexed, resultBlob, message: enrollmentStatus }
  }

  // eslint-disable-next-line require-await
  async isEnrollmentExists(enrollmentIdentifier: string, customLogger = null): Promise<boolean> {
    return this._enrollmentOperation('Error checking enrollment', enrollmentIdentifier, customLogger, async () =>
      this.api.readEnrollment(enrollmentIdentifier, customLogger)
    )
  }

  async getEnrollment(enrollmentIdentifier: string, customLogger = null): Promise<any> {
    return this.api.readEnrollment(enrollmentIdentifier, customLogger)
  }

  // eslint-disable-next-line require-await
  async isEnrollmentIndexed(enrollmentIdentifier: string, customLogger = null): Promise<boolean> {
    const { api } = this

    return this._enrollmentOperation('Error checking enrollment', enrollmentIdentifier, customLogger, async () =>
      api.readEnrollmentIndex(enrollmentIdentifier, api.defaultSearchIndexName, customLogger)
    )
  }

  async dispose(enrollmentIdentifier: string, customLogger = null): Promise<void> {
    const { api, _enrollmentOperation, logger } = this
    const { defaultSearchIndexName } = api
    const log = customLogger || logger
    const logLabel = 'Error disposing enrollment'

    // eslint-disable-next-line require-await
    await _enrollmentOperation(logLabel, enrollmentIdentifier, customLogger, async () => {
      await api.removeEnrollmentFromIndex(enrollmentIdentifier, defaultSearchIndexName, customLogger)
      log.debug('Enrollment removed from the search index', { enrollmentIdentifier })
    })

    // trying to remove also facemap from the DB
    try {
      // eslint-disable-next-line require-await
      await _enrollmentOperation(logLabel, enrollmentIdentifier, customLogger, async () => {
        await api.disposeEnrollment(enrollmentIdentifier, customLogger)
        log.debug('Enrollment removed physically from the DB', { enrollmentIdentifier })
      })
    } catch (exception) {
      const { message: errMessage } = exception

      // if delete enrollment isn't supported by the server it will try to enroll
      // it check is enrollment already exists then validates input payload
      // so one of 'already exists' or 'facescan not valid' will be thrown
      if (/(enrollment\s+already\s+exists|faceScan\s+.+?not\s+valid)/i.test(errMessage)) {
        log.warn("ZoOm server doesn't supports removing enrollments", { enrollmentIdentifier })
      }
    }
  }

  async _removeUnverifiedFromIndex(enrollmentIdentifier: string, customLogger = null): Promise<void> {
    const { api, logger } = this
    const log = customLogger || logger

    try {
      await api.removeEnrollmentFromIndex(enrollmentIdentifier, api.defaultSearchIndexName, customLogger)
      log.debug('Unverified enrollment removed from the search index', { enrollmentIdentifier })
    } catch (exception) {
      const { message } = exception

      log.error('Failed to remove unverified enrollment from the search index', message, exception, {
        enrollmentIdentifier
      })
    }
  }

  async _enrollmentOperation(logLabel, enrollmentIdentifier, customLogger = null, operation): Promise<boolean> {
    const log = customLogger || this.logger

    try {
      await operation()
      return true
    } catch (exception) {
      const { message: errMessage } = exception

      if (ZoomAPIError.FacemapNotFound === exception.name) {
        return false
      }

      log.warn(logLabel, { e: exception, errMessage, enrollmentIdentifier })
      throw exception
    }
  }
}

export default once(() => new ZoomProvider(initZoomAPI(), ServerConfig, logger.child({ from: 'ZoomProvider' })))
