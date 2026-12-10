import { BlockList, isIP, SocketAddress } from 'net'
import { getClientIp } from '../../utils/clientIp'

const nonClientAddresses = new BlockList()
nonClientAddresses.addSubnet('0.0.0.0', 8)
nonClientAddresses.addSubnet('10.0.0.0', 8)
nonClientAddresses.addSubnet('100.64.0.0', 10)
nonClientAddresses.addSubnet('127.0.0.0', 8)
nonClientAddresses.addSubnet('169.254.0.0', 16)
nonClientAddresses.addSubnet('172.16.0.0', 12)
// Documentation, benchmarking, protocol, multicast and reserved space do not identify users.
nonClientAddresses.addSubnet('192.0.0.0', 24)
nonClientAddresses.addSubnet('192.0.2.0', 24)
nonClientAddresses.addSubnet('192.168.0.0', 16)
nonClientAddresses.addSubnet('198.18.0.0', 15)
nonClientAddresses.addSubnet('198.51.100.0', 24)
nonClientAddresses.addSubnet('203.0.113.0', 24)
nonClientAddresses.addSubnet('224.0.0.0', 4)
nonClientAddresses.addSubnet('240.0.0.0', 4)
nonClientAddresses.addAddress('::', 'ipv6')
nonClientAddresses.addAddress('::1', 'ipv6')
nonClientAddresses.addSubnet('100::', 63, 'ipv6')
nonClientAddresses.addSubnet('2001:2::', 48, 'ipv6')
nonClientAddresses.addSubnet('2001:db8::', 32, 'ipv6')
nonClientAddresses.addSubnet('3fff::', 20, 'ipv6')
nonClientAddresses.addSubnet('fc00::', 7, 'ipv6')
nonClientAddresses.addSubnet('fe80::', 10, 'ipv6')
nonClientAddresses.addSubnet('ff00::', 8, 'ipv6')

const family = ip => (isIP(ip) === 4 ? 'ipv4' : 'ipv6')

// Normalize before grouping so equivalent IPv6 spellings share a key.
const canonicalClientIp = req => {
  const raw = String(req.ip || '')
  if (isIP(raw) !== 6) return getClientIp(req)
  const { address } = new SocketAddress({ address: raw, family: 'ipv6' })
  return getClientIp({ ip: address })
}

export async function findMultiIpAccounts(cache, account, req, excludedIps, log) {
  const ip = canonicalClientIp(req)
  const proxyHops = req.app?.get('trust proxy')
  const excluded = new BlockList()
  for (const entry of excludedIps.split(',')) {
    const address = canonicalClientIp({ ip: entry.trim() })
    if (isIP(address)) excluded.addAddress(address, family(address))
  }

  // The configured ingress must establish the trust boundary. This detects
  // missing hops only; the length is not evidence that the chain is trusted.
  if (
    !isIP(ip) ||
    nonClientAddresses.check(ip, family(ip)) ||
    excluded.check(ip, family(ip)) ||
    (typeof proxyHops === 'number' && proxyHops > (req.ips?.length || 0))
  ) {
    log.debug('shared-IP check skipped: no eligible client IP', { clientIp: ip })
    return undefined
  }

  const { accounts } = await cache.updateAndGet(ip, account.toLowerCase())
  // Only the current eligible IP bucket can trigger enforcement.
  if (accounts.length >= 5) return accounts
  return undefined
}
