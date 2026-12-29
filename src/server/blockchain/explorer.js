import axios from 'axios'
import { isArray, memoize } from 'lodash'
import logger from '../../imports/logger'
import { retry as retryAttempt, fallback } from '../utils/async'
import { default as getNetworks } from '../networks'

const log = logger.child({ from: 'explorer' })
const NETWORKS = getNetworks()

const sanitizeExplorerUrl = rawUrl => {
  try {
    const { origin, pathname } = new URL(rawUrl.trim())
    return `${origin}${pathname}`
  } catch {
    return rawUrl
  }
}

// Etherscan V2 requires exactly one lowercase chainid parameter. Legacy
// spellings can conflict with it, so keep those only for other explorers.
const getExplorerOptions = (rawUrl, params, chainId) => {
  try {
    const url = new URL(rawUrl)
    if (url.hostname === 'api.etherscan.io' && url.pathname.replace(/\/$/, '') === '/v2/api') {
      url.searchParams.delete('chainId')
      url.searchParams.delete('chain_id')
      url.searchParams.set('chainid', String(chainId))
      const v2Params = { ...params }
      delete v2Params.chainId
      delete v2Params.chain_id
      delete v2Params.chainid
      return { baseURL: url.toString(), params: v2Params }
    }
  } catch {
    // Leave malformed/legacy URLs to the existing request and fallback handling.
  }
  return { baseURL: rawUrl, params }
}

const normalizeHex = value => (typeof value === 'string' ? value.replace(/^xdc/i, '0x') : value)

const normalizeTx = tx => ({
  ...tx,
  ...(tx.from ? { from: normalizeHex(tx.from) } : {}),
  ...(tx.to ? { to: normalizeHex(tx.to) } : {}),
  ...(tx.hash ? { hash: normalizeHex(tx.hash) } : {})
})

export const getExplorerTxs = async (address, chainId, query, from = null, allPages = true) => {
  const txs = []
  const url = ''

  const networkExplorerUrls = NETWORKS[Number(chainId)].explorer

  const params = { module: 'account', address, sort: 'asc', page: 1, ...query, chainId, chain_id: chainId }

  if (from) {
    params.start_block = from
    params.startblock = from //etherscan
  }

  for (;;) {
    const calls = networkExplorerUrls
      .split(',')
      .map(u => u.trim())
      .filter(Boolean)
      .map(networkExplorerUrl => {
        const options = getExplorerOptions(networkExplorerUrl, params, chainId)
        return () =>
          axios
            .get(url, options)
            .then(result => {
              if (isArray(result.data.result)) {
                return result
              }
              throw new Error(`NOTOK ${result.data.result}`)
            })
            .catch(err => {
              log.warn('explorer request failed', {
                explorer: sanitizeExplorerUrl(networkExplorerUrl),
                chainId,
                address,
                error: err.message,
                status: err.response?.status
              })
              throw err
            })
      })

    const {
      data: { result = [] }
    } = await retryAttempt(() => fallback(calls), 3, 1500)

    const chunk = result.filter(({ value }) => value !== '0').map(normalizeTx)
    params.page += 1
    txs.push(...chunk)

    if (allPages === false || result.length < params.offset) {
      // default page size by explorer.fuse.io
      break
    }
  }

  return txs
}

export const findFaucetAbuse = async (address, chainId) => {
  const lastTxs = await getExplorerTxs(
    address,
    chainId,
    //blockscout has a bug with offset that causes timeout, temporarily remove 19/2/2025
    // { action: 'txlist', sort: 'desc', offset: 200 },
    { action: 'txlist', sort: 'desc' },
    undefined,
    false
  )
  const daysAgo = 3
  const normalizedAddress = normalizeHex(address).toLowerCase()
  // const maxFaucetValue = 0.0075
  const foundAbuse = lastTxs.find(
    _ =>
      normalizeHex(_.from).toLowerCase() === normalizedAddress &&
      Number(_.value) / 1e18 > 0 &&
      Date.now() / 1000 - Number(_.timeStamp) <= 60 * 60 * 24 * daysAgo
  )

  return foundAbuse
}

export const createCachedFindFaucetAbuse = (fn = findFaucetAbuse) => {
  const cacheKey = (address, chainId) => `${String(address || '').toLowerCase()}:${chainId}`
  const cached = memoize((address, chainId) => {
    const key = cacheKey(address, chainId)
    const promise = fn(address, chainId).catch(e => {
      if (cached.cache.get(key) === promise) {
        cached.cache.delete(key)
      }
      throw e
    })
    return promise
  }, cacheKey)
  return cached
}

export const findGDTx = async (address, chainId, gdAddress) => {
  const lastTxs = await getExplorerTxs(
    address,
    chainId,
    { action: 'tokentx', sort: 'desc', offset: 10, contractaddress: gdAddress },
    undefined,
    false
  )
  const daysAgo = 3
  const foundTx = lastTxs.find(_ => Date.now() / 1000 - Number(_.timeStamp) <= 60 * 60 * 24 * daysAgo)

  return foundTx
}
