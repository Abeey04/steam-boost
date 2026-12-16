import { isIP } from 'node:net'
import type { NetworkInterfaceInfo } from '../../shared/network'
import { runCommand, type CommandRunner } from './commands'
import { isTether } from './names'
import { windowsAdapters, type WindowsAdapter } from './windowsAdapters'

// What each connection goes out through: its router, the DNS servers to ask over it, and whether
// it's metered. For when the networks change: it costs one PowerShell, the one that names the
// adapters (windowsAdapters.ts), and one `arp -a`.

export interface ConnectionDetails {
  /** The router its way out goes through (the phone itself, for a phone). */
  gateway: string | null
  /** That router's hardware address, as Node writes them ("a4:12:…"): what tells two routers at
   * 192.168.1.1 apart. */
  gatewayMac: string | null
  /** The DNS servers to ask over this connection, first choice first. Empty: ask the OS, because
   * there are none, or only ones on this computer (a DNS filter at 127.0.0.1). */
  dnsServers: string[]
  /** Counted against a data plan: true when the OS or the network says so, and for a phone or a
   * mobile modem whatever they say. Null: can't tell. */
  metered: boolean | null
}

/** Where every iPhone's hotspot is, over USB, Wi-Fi and Bluetooth alike. */
const IPHONE_HOTSPOT = '172.20.10.1'

/** `arp -a` on Windows: "Interface: 192.168.1.23 --- 0x4", then "192.168.1.1  a4-12-…  dynamic"
 * for each neighbour seen from there. By the adapter's own address, then the neighbour's. Only the
 * numbers are read, so it works in any language. */
export function parseArp(text: string): Map<string, Map<string, string>> {
  const tables = new Map<string, Map<string, string>>()
  let table = new Map<string, string>()
  for (const line of text.split(/\r?\n/)) {
    const from = /(\d{1,3}(?:\.\d{1,3}){3})\s+---\s+0x[0-9a-f]+/i.exec(line)
    if (from) tables.set(from[1], (table = new Map()))
    const entry = /^\s*(\d{1,3}(?:\.\d{1,3}){3})\s+([0-9a-f]{2}(?:-[0-9a-f]{2}){5})\b/i.exec(line)
    if (entry) table.set(entry[1], entry[2].replace(/-/g, ':').toLowerCase())
  }
  return tables
}

/** The DNS servers that can be asked over a connection of its own. Not this computer's own, which a
 * socket bound to an adapter can't reach; nor fec0:0:0:ffff::1 to ::3, which Windows lists when
 * there are none; nor link-local ones, which need the adapter spelled out. */
export function usableDnsServers(servers: readonly string[]): string[] {
  const usable = servers
    .map((server) => server.replace(/%.*$/, '').toLowerCase())
    .filter((server) => isIP(server) && !/^(127\.|0\.0\.0\.0$|::1?$|fec0:|fe80:)/.test(server))
  return [...new Set(usable)]
}

/** The router's address: IPv4 before IPv6. A VPN's "0.0.0.0" is no router. */
function firstGateway(gateways: readonly string[]): string | null {
  const plain = gateways
    .map((gateway) => gateway.replace(/%.*$/, ''))
    .filter((gateway) => isIP(gateway) && gateway !== '0.0.0.0' && gateway !== '::')
  return plain.find((gateway) => isIP(gateway) === 4) ?? plain[0] ?? null
}

/** Windows' word for it, or the network's own. Windows calls a phone on USB an ordinary Ethernet
 * network, so it counts as metered all the same. */
function isMetered(
  network: NetworkInterfaceInfo,
  gateway: string | null,
  adapter?: WindowsAdapter
): boolean | null {
  if (adapter?.dhcpMetered || (adapter?.cost ?? 0) >= 2) return true
  if (isTether(network) || gateway === IPHONE_HOTSPOT) return true
  return adapter?.cost === 1 ? false : null
}

async function windowsDetails(
  networks: readonly NetworkInterfaceInfo[],
  run: CommandRunner
): Promise<Map<string, ConnectionDetails>> {
  const [adapters, neighbours] = await Promise.all([
    windowsAdapters(networks, run),
    run('arp', ['-a']).then(parseArp, () => new Map<string, Map<string, string>>())
  ])
  return new Map(
    networks.map((network) => {
      const adapter = adapters.find((entry) => entry.name === network.id)
      const gateway = firstGateway(adapter?.gateways ?? [])
      const seen = network.addresses
        .map((own) => neighbours.get(own.address)?.get(gateway ?? ''))
        .find(Boolean)
      // Not among the neighbours yet: as noted when the address was handed out, but only when it's
      // the same router. The note can be an old one.
      const noted = adapter?.dhcpGateway
      return [
        network.id,
        {
          gateway,
          gatewayMac: seen ?? (gateway !== null && noted?.address === gateway ? noted.mac : null),
          dnsServers: usableDnsServers(adapter?.dnsServers ?? []),
          metered: isMetered(network, gateway, adapter)
        }
      ]
    })
  )
}

/** Each connection's details, by NetworkInterfaceInfo id. Never rejects: what can't be told is null,
 * or an empty list. */
export async function readConnectionDetails(
  networks: readonly NetworkInterfaceInfo[],
  run: CommandRunner = runCommand,
  platform: NodeJS.Platform = process.platform
): Promise<Map<string, ConnectionDetails>> {
  try {
    if (platform === 'win32') return await windowsDetails(networks, run)
  } catch {
    // Nothing to go by, then.
  }
  return new Map(
    networks.map((network) => [
      network.id,
      {
        gateway: null,
        gatewayMac: null,
        dnsServers: [],
        metered: isMetered(network, null)
      }
    ])
  )
}
