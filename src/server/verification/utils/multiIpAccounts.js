import { BlockList, isIP } from 'net'
import { getClientIp } from '../../utils/clientIp'

const nonClientAddresses = new BlockList()
nonClientAddresses.addSubnet('0.0.0.0', 8)
nonClientAddresses.addSubnet('10.0.0.0', 8)
nonClientAddresses.addSubnet('100.64.0.0', 10)
nonClientAddresses.addSubnet('127.0.0.0', 8)
nonClientAddresses.addSubnet('169.254.0.0', 16)
nonClientAddresses.addSubnet('172.16.0.0', 12)
nonClientAddresses.addSubnet('192.168.0.0', 16)
nonClientAddresses.addAddress('::', 'ipv6')
nonClientAddresses.addAddress('::1', 'ipv6')
nonClientAddresses.addSubnet('fc00::', 7, 'ipv6')
nonClientAddresses.addSubnet('fe80::', 10, 'ipv6')

const family = ip => (isIP(ip) === 4 ? 'ipv4' : 'ipv6')

export async function findMultiIpAccounts(cache, account, req, excludedIps, log) {
  const ip = getClientIp(req).toLowerCase()
  const proxyHops = req.app?.get('trust proxy')
  const excluded = new BlockList()
  for (const entry of excludedIps.split(',')) {
    const address = getClientIp({ ip: entry.trim() })
    if (isIP(address)) excluded.addAddress(address, family(address))
  }

  // A shorter chain than configured does not establish an end-user address.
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
