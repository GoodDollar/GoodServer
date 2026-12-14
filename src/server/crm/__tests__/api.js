// @flow

import { create as createAxios } from 'axios'
import MockAdapter from 'axios-mock-adapter'
import { first, last, mapValues, omit, toPairs } from 'lodash'

import Config from '../../server.config'
import OnGage, { OnGage as OnGageClient } from '../ongage'
import createMockingHelper from './__util__'
import { levelConfigs } from '../../../imports/logger/options'

let helper
let mock

const contactId = 'fake-contact-id'
const contactEmail = 'fake@email.contact.com'

const contactFields = {
  email: contactEmail,
  whitelisted: false,
  fullname: 'Fake User'
}

const userRecord = {
  email: contactEmail,
  fullName: contactFields.fullname,
  firstName: 'Fake',
  lastName: 'User',
  regMethod: 'torus',
  torusProvider: 'google'
}

const createLoggerMock = () => mapValues(levelConfigs.levels, () => jest.fn())

describe('OnGage', () => {
  beforeAll(() => {
    mock = new MockAdapter(OnGage.http)
    helper = createMockingHelper(mock)
  })

  afterEach(() => mock.reset())

  afterAll(() => {
    mock.restore()
    mock = null
    helper = null
  })

  test('should authorize', async () => {
    helper.mockSuccessGetContact(contactId)
    await OnGage.getContactById(contactId)

    const getRequest = first(mock.history.get)

    if (Config.ongageApiKey || (Config.ongageKey && !Config.ongageSecret)) {
      expect(getRequest.baseURL).toBe('https://api.ongage.com/api')
      expect(getRequest.headers).toHaveProperty('x-api-key', Config.ongageApiKey || Config.ongageKey)
      expect(getRequest.headers).not.toHaveProperty('X_USERNAME')
      expect(getRequest.headers).not.toHaveProperty('X_PASSWORD')
      expect(getRequest.headers).not.toHaveProperty('X_ACCOUNT_CODE')
    } else {
      expect(getRequest.headers).toHaveProperty('X_USERNAME', Config.ongageKey)
      expect(getRequest.headers).toHaveProperty('X_PASSWORD', Config.ongageSecret)
      expect(getRequest.headers).toHaveProperty('X_ACCOUNT_CODE', Config.ongageAccount)
    }
  })

  test('should authorize with API key and api.ongage.com endpoint', async () => {
    const loggerMock = createLoggerMock()
    const apiKey = 'fake-ongage-api-key'
    const client = new OnGageClient(
      {
        ...Config,
        ongageUrl: 'https://api.ongage.com/api',
        ongageApiKey: apiKey
      },
      createAxios,
      loggerMock
    )
    const clientMock = new MockAdapter(client.http)
    const clientHelper = createMockingHelper(clientMock)

    try {
      clientHelper.mockSuccessGetContact(contactId)
      await client.getContactById(contactId)

      const getRequest = first(clientMock.history.get)

      expect(getRequest.baseURL).toBe('https://api.ongage.com/api')
      expect(getRequest.headers).toHaveProperty('x-api-key', apiKey)
      expect(getRequest.headers).not.toHaveProperty('X_USERNAME')
      expect(getRequest.headers).not.toHaveProperty('X_PASSWORD')
      expect(getRequest.headers).not.toHaveProperty('X_ACCOUNT_CODE')
    } finally {
      clientMock.restore()
    }
  })

  test('should switch legacy api.ongage.net URL to api.ongage.com when using API key', () => {
    const loggerMock = createLoggerMock()
    const apiKey = 'fake-ongage-api-key'
    const client = new OnGageClient(
      {
        ...Config,
        ongageUrl: 'https://api.ongage.net/1234/api',
        ongageApiKey: apiKey
      },
      createAxios,
      loggerMock
    )

    expect(client.http.defaults.baseURL).toBe('https://api.ongage.com/1234/api')
    expect(client.http.defaults.headers['x-api-key']).toBe(apiKey)
    expect(loggerMock.debug).toHaveBeenCalledWith('Initialized OnGage client with the options:', {
      baseURL: 'https://api.ongage.com/1234/api',
      timeout: Config.ongageTimeout,
      authMethod: 'api-key'
    })
  })

  test('should use ongageKey as API key when ongageSecret is empty', () => {
    const loggerMock = createLoggerMock()
    const client = new OnGageClient(
      {
        ...Config,
        ongageApiKey: '',
        ongageKey: Config.ongageKey,
        ongageSecret: ''
      },
      createAxios,
      loggerMock
    )

    expect(client.http.defaults.baseURL).toBe('https://api.ongage.com/api')
    expect(client.http.defaults.headers['x-api-key']).toBe(Config.ongageKey)
    expect(client.http.defaults.headers.X_USERNAME).toBeUndefined()
    expect(client.http.defaults.headers.X_PASSWORD).toBeUndefined()
  })

  test('should fall back to legacy auth headers when API key is not configured', () => {
    const loggerMock = createLoggerMock()
    const client = new OnGageClient(
      {
        ...Config,
        ongageUrl: 'https://api.ongage.net/api',
        ongageApiKey: ''
      },
      createAxios,
      loggerMock
    )

    expect(client.http.defaults.baseURL).toBe('https://api.ongage.net/api')
    expect(client.http.defaults.headers['x-api-key']).toBeUndefined()
    expect(client.http.defaults.headers.X_USERNAME).toBe(Config.ongageKey)
    expect(client.http.defaults.headers.X_PASSWORD).toBe(Config.ongageSecret)
    expect(client.http.defaults.headers.X_ACCOUNT_CODE).toBe(Config.ongageAccount)
    expect(loggerMock.debug).toHaveBeenCalledWith('Initialized OnGage client with the options:', {
      baseURL: 'https://api.ongage.net/api',
      timeout: Config.ongageTimeout,
      authMethod: 'legacy'
    })
  })

  test('should substitute params to url', async () => {
    helper.mockSuccessGetContact(contactId)
    await OnGage.getContactById(contactId)

    const getRequest = first(mock.history.get)

    expect(getRequest).not.toBeUndefined()
    expect(getRequest).toHaveProperty('url', helper.contactUrl(contactId))
  })

  test('should use custom logger', async () => {
    const loggerMock = createLoggerMock()

    helper.mockSuccessGetContact(contactId)
    await OnGage.getContactById(contactId, loggerMock)

    expect(loggerMock.debug).toHaveBeenCalled()
  })

  test('should throw on server error', async () => {
    const loggerMock = createLoggerMock()

    helper.mockFailedGetContact(contactId)

    await expect(OnGage.getContactById(contactId, loggerMock)).rejects.toThrow()
    expect(loggerMock.warn).toHaveBeenCalled()
    expect(loggerMock.warn.mock.calls[0][0]).toBe('OnGage error:')
  })

  test('should report warnings', async () => {
    const loggerMock = createLoggerMock()

    helper.mockSuccessGetContact(contactId, { warnings: {} })
    await OnGage.getContactById(contactId, loggerMock)

    expect(loggerMock.error).toHaveBeenCalled()
    expect(loggerMock.error.mock.calls[0][0]).toBe('OnGage request warnings:')
  })

  test('should retry on timeout', async () => {
    helper.mockGetContactTimeoutOnce(contactId)
    helper.mockSuccessGetContactOnce(contactId, { email: contactEmail })

    await expect(OnGage.getContactById(contactId)).resolves.toEqual({
      payload: {
        id: contactId,
        email: contactEmail
      },
      metadata: {
        error: false
      }
    })
  })

  test('should add to contact to DNC / remove from', async () => {
    const map = {
      addContactToDNC: 'unsubscribe',
      deleteContactFromDNC: 'resubscribe'
    }

    helper.mockSuccessChangeStatus()

    await toPairs(map).reduce(
      (promise, [method, operation]) =>
        promise.then(async () => {
          await expect(OnGage[method](contactEmail)).toResolve()

          const postRequest = last(mock.history.post)
          const jsonPayload = JSON.parse(postRequest.data)

          expect(jsonPayload).toEqual({
            change_to: operation,
            emails: [contactEmail]
          })
        }),
      Promise.resolve()
    )
  })

  test('should delete contact', async () => {
    helper.mockSuccessDeleteContact()

    await expect(OnGage.deleteContact(contactId)).toResolve()

    const postRequest = first(mock.history.post)
    const jsonPayload = JSON.parse(postRequest.data)

    expect(jsonPayload).toEqual({
      contact_id: contactId
    })
  })

  test('upsert: should add contact', async () => {
    helper.mockSuccessCreateContact(contactEmail, contactId)

    await expect(OnGage.updateContact(contactEmail, null, contactFields)).resolves.toBe(contactId)

    const postRequest = first(mock.history.post)
    const jsonPayload = JSON.parse(postRequest.data)

    expect(jsonPayload).toEqual({
      email: contactEmail,
      overwrite: true,
      fields: contactFields
    })
  })

  test('upsert: should not add contact without email', async () => {
    const fields = omit(contactFields, 'email')

    await expect(OnGage.updateContact(null, null, fields)).rejects.toThrow('Cannot add contact with empty email!')
  })

  test('upsert: should update contact', async () => {
    helper.mockSuccessUpdateContact(contactEmail, contactId)

    await expect(OnGage.updateContact(contactEmail, contactId, contactFields)).resolves.toBe(contactId)

    const putRequest = first(mock.history.put)
    const jsonPayload = JSON.parse(putRequest.data)

    expect(jsonPayload).toEqual({
      email: contactEmail,
      overwrite: true,
      fields: contactFields
    })
  })

  test('upsert: should not set empty email on update', async () => {
    const fields = omit(contactFields, 'email')
    const emptyEmails = [null, undefined, '']

    helper.mockSuccessUpdateContact(contactEmail, contactId)

    await emptyEmails.reduce(
      async (promise, email) =>
        promise.then(async () => {
          await expect(OnGage.updateContact(email, contactId, { ...fields, email })).resolves.toBe(contactId)

          const putRequest = last(mock.history.put)
          const jsonPayload = JSON.parse(putRequest.data)

          expect(jsonPayload).toEqual({
            id: contactId,
            overwrite: true,
            fields
          })
        }),
      Promise.resolve()
    )
  })

  test('should set whitelisted', async () => {
    helper.mockSuccessUpdateContact(contactEmail, contactId)

    await expect(OnGage.setWhitelisted(contactId)).resolves.toBe(contactId)

    const putRequest = first(mock.history.put)
    const jsonPayload = JSON.parse(putRequest.data)

    expect(jsonPayload).toEqual({
      id: contactId,
      overwrite: true,
      fields: { whitelisted: 'true' }
    })
  })

  test('should update email', async () => {
    const newEmail = 'new@fake-email.com'

    helper.mockSuccessGetContact(contactId, { email: contactEmail })
    helper.mockSuccessUpdateEmail(contactEmail, contactId)
    helper.mockFailedGetByEmail(newEmail)

    await expect(OnGage.updateContactEmail(contactId, newEmail)).resolves.toStrictEqual({ id: contactId })

    const putRequest = first(mock.history.put)
    const jsonPayload = JSON.parse(putRequest.data)

    expect(jsonPayload).toEqual({
      email: contactEmail,
      new_email: newEmail
    })
  })

  test('should skip update email if no new email or new email matches the old one', async () => {
    const newEmails = [null, contactEmail]

    helper.mockSuccessGetContact(contactId, { email: contactEmail })

    await Promise.all(
      newEmails.map(async newEmail => {
        await expect(OnGage.updateContactEmail(contactId, newEmail)).resolves.toStrictEqual({ id: contactId })

        expect(mock.history.put.length).toBe(0)
      })
    )
  })

  test('should delete contact and return duplicate id if contact with the new email exists', async () => {
    const newEmail = 'new@fake-email.com'
    const existingId = 'fake-existing-contact-id'

    helper.mockSuccessDeleteContact()
    helper.mockSuccessUpdateEmail(contactEmail, contactId)
    helper.mockSuccessGetContact(contactId, { email: contactEmail })
    helper.mockSuccessGetByEmail(existingId, newEmail, { email: newEmail })

    await expect(OnGage.updateContactEmail(contactId, newEmail)).resolves.toStrictEqual({
      id: contactId,
      duplicateId: existingId
    })

    const putRequest = first(mock.history.put)
    const putPayload = JSON.parse(putRequest.data)

    const postRequest = first(mock.history.post)
    const postPayload = JSON.parse(postRequest.data)

    expect(postPayload).toEqual({
      contact_id: existingId
    })

    expect(putPayload).toEqual({
      email: contactEmail,
      new_email: newEmail
    })
  })

  test('should convert user record, add defaults and create contact', async () => {
    helper.mockSuccessCreateContact(contactEmail, contactId)
    helper.mockSuccessChangeStatus()

    await expect(OnGage.createContact(userRecord)).resolves.toBe(contactId)

    const postRequest = first(mock.history.post)
    const jsonPayload = JSON.parse(postRequest.data)

    expect(jsonPayload).toEqual({
      email: contactEmail,
      overwrite: true,
      fields: {
        ...OnGage.contactDefaults,
        email: contactEmail,
        fullname: contactFields.fullname,
        first_name: 'Fake',
        last_name: 'User',
        regmethod: 'torus',
        torusprovider: 'google'
      }
    })
  })

  test('createContact: should remove from DNC after create', async () => {
    helper.mockSuccessCreateContact(contactEmail, contactId)
    helper.mockSuccessChangeStatus()

    await expect(OnGage.createContact(userRecord)).toResolve()

    const postRequest = last(mock.history.post)
    const jsonPayload = JSON.parse(postRequest.data)

    expect(postRequest).toHaveProperty('url', 'v2/contacts/change_status')
    expect(jsonPayload).toHaveProperty('change_to', 'resubscribe')
  })

  test('createContact: throws on empty email', async () => {
    const record = omit(userRecord, 'email')

    await expect(OnGage.createContact(record)).rejects.toThrow('OnGage: failed creating contact - no email.')
  })
})
