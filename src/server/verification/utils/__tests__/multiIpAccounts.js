import { findMultiIpAccounts } from '../multiIpAccounts'

const account = '0xABC'
const log = { debug: jest.fn() }
const makeCache = accounts => ({ updateAndGet: jest.fn().mockResolvedValue({ accounts }) })

describe('shared-IP enforcement', () => {
  test.each(['', 'invalid', '::ffff:127.0.0.1', '10.0.0.1', '::1', 'fd00::1', '203.0.113.10'])(
    'does not read or populate the cache for ineligible address %s',
    async ip => {
      const cache = makeCache([])
      await expect(findMultiIpAccounts(cache, account, { ip }, '203.0.113.10', log)).resolves.toBeUndefined()
      expect(cache.updateAndGet).not.toHaveBeenCalled()
    }
  )

  test('skips an incomplete forwarding chain instead of counting the proxy', async () => {
    const cache = makeCache([])
    const req = { ip: '198.51.100.3', ips: ['198.51.100.3'], app: { get: () => 2 } }
    await expect(findMultiIpAccounts(cache, account, req, '', log)).resolves.toBeUndefined()
    expect(cache.updateAndGet).not.toHaveBeenCalled()
  })

  test('uses only the resolved IP and does not carry a ban to a new bucket', async () => {
    const sharedAccounts = ['0xabc', '0x1', '0x2', '0x3', '0x4']
    const cache = makeCache(sharedAccounts)
    const req = { ip: '::ffff:198.51.100.2', headers: { 'x-forwarded-for': '203.0.113.100' } }

    await expect(findMultiIpAccounts(cache, account, req, '', log)).resolves.toEqual(sharedAccounts)
    expect(cache.updateAndGet).toHaveBeenCalledWith('198.51.100.2', '0xabc')

    cache.updateAndGet.mockResolvedValueOnce({ accounts: ['0xabc', '0x5'] })
    await expect(findMultiIpAccounts(cache, account, { ip: '198.51.100.4' }, '', log)).resolves.toBeUndefined()
  })
})
