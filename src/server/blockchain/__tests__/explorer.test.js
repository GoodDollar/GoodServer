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

  test('default XDC_EXPLORERS includes api.xdcscan.io fallback', () => {
    delete process.env.XDC_EXPLORERS
    const getNetworks = require('../../networks').default
    expect(getNetworks()[50].explorer).toBe('https://api.etherscan.io/v2/api,https://api.xdcscan.io/api')
  })
})
