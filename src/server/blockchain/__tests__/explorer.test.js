jest.mock('axios')

const mockWarn = jest.fn()
jest.mock('../../../imports/logger', () => ({
  __esModule: true,
  default: {
    child: () => ({
      warn: mockWarn,
      error: jest.fn(),
      debug: jest.fn(),
      info: jest.fn()
    })
  }
}))

describe('explorer', () => {
  const originalXdcExplorers = process.env.XDC_EXPLORERS

  beforeEach(() => {
    jest.resetModules()
    mockWarn.mockClear()
    process.env.XDC_EXPLORERS = 'https://api.etherscan.io/v2/api?apikey=secret123,https://api.xdcscan.io/api'
  })

  afterAll(() => {
    if (originalXdcExplorers === undefined) {
      delete process.env.XDC_EXPLORERS
    } else {
      process.env.XDC_EXPLORERS = originalXdcExplorers
    }
  })

  test('falls back on NOTOK, logs sanitized URL without apikey, and normalizes xdc prefixes', async () => {
    const axios = require('axios')
    const address = '0xcdf277f1c5b5fdae3927fdbb809e020350a71cc3'
    const nowSec = Math.floor(Date.now() / 1000)

    axios.get
      .mockResolvedValueOnce({
        data: { status: '0', message: 'NOTOK', result: 'Community Free API Limit reached' }
      })
      .mockResolvedValueOnce({
        data: {
          status: '1',
          message: 'OK',
          result: [
            {
              hash: 'xdc1234567890abcdef',
              from: 'xdccdf277f1c5b5fdae3927fdbb809e020350a71cc3',
              to: 'xdc22867567e2d80f2049200e25c6f31cb6ec2f0faf',
              value: '1000000000000000000',
              timeStamp: nowSec
            }
          ]
        }
      })

    const { findFaucetAbuse } = require('../explorer')
    const abuse = await findFaucetAbuse(address, 50)

    expect(abuse).toMatchObject({
      hash: '0x1234567890abcdef',
      from: address,
      to: '0x22867567e2d80f2049200e25c6f31cb6ec2f0faf'
    })
    expect(axios.get).toHaveBeenCalledTimes(2)
    expect(axios.get.mock.calls.map(([, options]) => options.baseURL)).toEqual([
      'https://api.etherscan.io/v2/api?apikey=secret123&chainid=50',
      'https://api.xdcscan.io/api'
    ])
    expect(axios.get.mock.calls[1][1].params).toMatchObject({ chainId: 50, chain_id: 50 })
    expect(mockWarn).toHaveBeenCalledWith(
      'explorer request failed',
      expect.objectContaining({
        explorer: 'https://api.etherscan.io/v2/api',
        chainId: 50,
        address,
        error: 'NOTOK Community Free API Limit reached'
      })
    )
    expect(JSON.stringify(mockWarn.mock.calls)).not.toContain('secret123')
  })

  test('sets exactly one lowercase V2 chainid and preserves a configured API key', async () => {
    process.env.XDC_EXPLORERS = 'https://api.etherscan.io/v2/api?chainid=1&chainId=1&chain_id=1&apikey=secret123'
    const axios = require('axios')
    axios.get.mockResolvedValueOnce({ data: { status: '1', message: 'OK', result: [] } })

    const { getExplorerTxs } = require('../explorer')
    const address = '0xcdf277f1c5b5fdae3927fdbb809e020350a71cc3'
    await expect(getExplorerTxs(address, 50, { action: 'txlist' }, undefined, false)).resolves.toEqual([])

    expect(axios.get).toHaveBeenCalledTimes(1)
    const [, options] = axios.get.mock.calls[0]
    const requestUrl = new URL(jest.requireActual('axios').getUri(options))
    expect(requestUrl.searchParams.getAll('chainid')).toEqual(['50'])
    expect(requestUrl.searchParams.has('chainId')).toBe(false)
    expect(requestUrl.searchParams.has('chain_id')).toBe(false)
    expect(requestUrl.searchParams.get('apikey')).toBe('secret123')
    expect(requestUrl.searchParams.get('address')).toBe(address)
    expect(requestUrl.searchParams.get('action')).toBe('txlist')
    expect(mockWarn).not.toHaveBeenCalled()
  })

  test('default XDC_EXPLORERS includes api.xdcscan.io fallback', () => {
    delete process.env.XDC_EXPLORERS
    const getNetworks = require('../../networks').default
    expect(getNetworks()[50].explorer).toBe('https://api.etherscan.io/v2/api,https://api.xdcscan.io/api')
  })

  describe('createCachedFindFaucetAbuse', () => {
    test('evicts rejected promise so subsequent call retries', async () => {
      const { createCachedFindFaucetAbuse } = require('../explorer')
      const fn = jest.fn().mockRejectedValueOnce(new Error('404')).mockResolvedValueOnce(undefined)
      const cached = createCachedFindFaucetAbuse(fn)

      await expect(cached('0xAbC', 50)).rejects.toThrow('404')
      expect(cached.cache.has('0xabc:50')).toBe(false)

      await expect(cached('0xabc', 50)).resolves.toBeUndefined()
      expect(fn).toHaveBeenCalledTimes(2)
      expect(cached.cache.has('0xabc:50')).toBe(true)
    })

    test('does not delete a newer cached promise when a stale pre-clear lookup rejects', async () => {
      const { createCachedFindFaucetAbuse } = require('../explorer')
      let rejectFirst
      let resolveSecond
      const fn = jest
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise((_, reject) => {
              rejectFirst = reject
            })
        )
        .mockImplementationOnce(
          () =>
            new Promise(resolve => {
              resolveSecond = resolve
            })
        )
      const cached = createCachedFindFaucetAbuse(fn)

      const firstPromise = cached('0xAbC', 50)
      cached.cache.clear()

      const secondPromise = cached('0xAbC', 50)
      expect(cached.cache.get('0xabc:50')).toBe(secondPromise)

      rejectFirst(new Error('stale failure'))
      await expect(firstPromise).rejects.toThrow('stale failure')

      // Newer replacement promise must remain cached and be reused by subsequent callers
      expect(cached.cache.get('0xabc:50')).toBe(secondPromise)
      expect(cached('0xabc', 50)).toBe(secondPromise)
      expect(fn).toHaveBeenCalledTimes(2)

      resolveSecond({ hash: '0x123' })
      await expect(secondPromise).resolves.toEqual({ hash: '0x123' })
    })
  })
})
