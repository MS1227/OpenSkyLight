import os from 'node:os'

/** Pure (interfaces injectable) so the ranking is unit-testable on fixtures. */

// Note: Tailscale is intentionally excluded from advertised "home LAN" addresses.
// It may be useful for remote access, but the companion QR is meant for phones on the same local network.
const VIRTUAL_NAME = /(vEthernet|WSL|Hyper-V|VirtualBox|VMware|vmnet|ZeroTier|Loopback|docker|veth)/i

function isRfc1918(ip: string): boolean {
  return (
    ip.startsWith('10.') ||
    ip.startsWith('192.168.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(ip)
  )
}

function isTailscaleName(name: string): boolean {
  return /tailscale/i.test(name)
}

function collectCandidates(
  ifaces: NodeJS.Dict<os.NetworkInterfaceInfo[]>,
  opts: { allowVirtualName: boolean }
): { ip: string; score: number }[] {
  const candidates: { ip: string; score: number }[] = []
  for (const [name, infos] of Object.entries(ifaces)) {
    if (isTailscaleName(name)) continue
    for (const info of infos ?? []) {
      if (info.family !== 'IPv4' || info.internal) continue
      if (info.address.startsWith('169.254.')) continue // link-local = no DHCP, useless
      const virtual = VIRTUAL_NAME.test(name)
      if (virtual && !opts.allowVirtualName) continue
      let score = 0
      if (isRfc1918(info.address)) score += 2
      if (!virtual) score += 1
      candidates.push({ ip: info.address, score })
    }
  }
  return candidates
}

/**
 * IPv4 addresses a phone on the home network could plausibly reach, best
 * guess first: real-NIC RFC1918 addresses, then virtual-adapter RFC1918
 * (Hyper-V etc — usually wrong but shown as alternates), then anything else.
 * Tailscale interfaces are never advertised (home-LAN pairing only).
 */
export function pickLanAddresses(
  ifaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces()
): string[] {
  const primary = collectCandidates(ifaces, { allowVirtualName: false })
  if (primary.length > 0) {
    primary.sort((a, b) => b.score - a.score)
    return [...new Set(primary.map((c) => c.ip))]
  }

  // Relaxed fallback: include virtual-named adapters (except Tailscale), still prefer RFC1918.
  const relaxed = collectCandidates(ifaces, { allowVirtualName: true })
  relaxed.sort((a, b) => b.score - a.score)
  return [...new Set(relaxed.map((c) => c.ip))]
}

export function resolveBestLanIp(
  ifaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces()
): string | null {
  const ips = pickLanAddresses(ifaces)
  return ips.length > 0 ? ips[0]! : null
}
