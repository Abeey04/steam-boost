import { readFile } from 'node:fs/promises'
import { isIP } from 'node:net'
import type { NetworkInterfaceInfo } from '../../shared/network'
import { runCommand, type CommandRunner } from '../network/commands'

// Which networks reach the internet on their own: the ones with a default route. Steam boost
// suggests those, and leaves out adapters that only reach a VM, a container or a VPN's far side.
// And which of them the OS prefers, so that everything else on this computer uses it: a VPN that's
// on, or a phone that has only just been plugged in. Each OS is asked its own way, with a small
// program that starts quickly, since this runs every half a minute for as long as the app does;
// when it can't be told, null (every network is a candidate).

/** An address of Valve's, for the internet at large. Only ever looked up in a table. */
const SOMEWHERE = '155.133.248.1'

/** /proc/net/route: a destination of 00000000 is a default route; its first column the device.
 * The one Linux prefers, with the lowest metric, comes first. */
export function parseProcNetRoute(text: string): string[] {
  const ways: Array<{ device: string; metric: number }> = []
  for (const line of text.split('\n').slice(1)) {
    const [device, destination, , , , , metric, mask] = line.trim().split(/\s+/)
    if (device && destination === '00000000' && (mask === undefined || mask === '00000000')) {
      ways.push({ device, metric: Number(metric) || 0 })
    }
  }
  ways.sort((one, two) => one.metric - two.metric)
  return [...new Set(ways.map((way) => way.device))]
}

/** `netstat -rn -f inet` on macOS: "default  192.168.1.1  UGScg  en0", the device last. The one
 * macOS prefers comes first: the others are kept for what asks for them, and flagged I. */
export function parseNetstatDefaults(text: string): string[] {
  const ways = text
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .filter((columns) => columns[0] === 'default' && columns.length >= 4)
  const preferred = ways.filter((columns) => !columns[2].includes('I'))
  return [...new Set([...preferred, ...ways].map((columns) => columns[columns.length - 1]))]
}

/** A row of Windows' route table. */
export interface Route {
  destination: string
  mask: string
  /** Null when there's none to go through: a VPN's route goes straight out of its adapter. */
  gateway: string | null
  /** The adapter it leaves by, by the adapter's own address. */
  address: string
  metric: number
}

/** `route print -4` on Windows, its Active Routes: "0.0.0.0  0.0.0.0  192.168.1.1  192.168.1.23
 * 35" is a default route, its router, the address of the adapter it leaves by, and its metric. One
 * with no router says so in Windows' language ("On-link", "Auf Verbindung"); the rest is numbers.
 * (Persistent routes have no adapter.) */
export function parseRoutes(text: string): Route[] {
  const ip = '(\\d{1,3}(?:\\.\\d{1,3}){3})'
  const row = new RegExp(`^\\s*${ip}\\s+${ip}\\s+(\\S.*?)\\s+${ip}\\s+(\\d+)\\s*$`)
  return text.split(/\r?\n/).flatMap((line) => {
    const match = row.exec(line)
    if (!match) return []
    const [, destination, mask, gateway, address, metric] = match
    return {
      destination,
      mask,
      gateway: isIP(gateway) ? gateway : null,
      address,
      metric: Number(metric)
    }
  })
}

export const isDefaultRoute = (route: Route): boolean =>
  route.destination === '0.0.0.0' && route.mask === '0.0.0.0'

/** The addresses of the adapters Windows has a default route by. */
export function parseRoutePrint(text: string): string[] {
  return [
    ...new Set(
      parseRoutes(text)
        .filter(isDefaultRoute)
        .map((route) => route.address)
    )
  ]
}

const toNumber = (address: string): number =>
  address.split('.').reduce((number, part) => number * 256 + Number(part), 0)

/** The route Windows takes to `target`: the narrowest it's in, then the one with the lowest metric.
 * Going by the metric of the default routes alone would miss most VPNs. They leave those be, and
 * put narrower ones in front: the internet in two halves, or in dozens of pieces. */
export function routeTo(target: string, routes: readonly Route[]): Route | null {
  const to = toNumber(target)
  let best: Route | null = null
  for (const route of routes) {
    const mask = toNumber(route.mask)
    if ((to & mask) !== (toNumber(route.destination) & mask)) continue
    const width = best && toNumber(best.mask)
    if (!best || width === null || mask > width || (mask === width && route.metric < best.metric))
      best = route
  }
  return best
}

export interface DefaultRoutes {
  /** The networks with a default route, by id (Node's interface names). */
  routed: Set<string>
  /** The one the OS prefers: everything on this computer goes out by it, unless it chooses its own
   * way as Steam Boost does. Null when that's none of the networks asked about. */
  main: string | null
}

/** The default routes, or null when they can't be told. Windows names the way out by address, so
 * `networks` is what an address is matched to. */
export async function readDefaultRoutes(
  networks: readonly NetworkInterfaceInfo[] | null,
  run: CommandRunner = runCommand,
  platform: NodeJS.Platform = process.platform
): Promise<DefaultRoutes | null> {
  try {
    if (platform === 'win32') {
      if (!networks) return null
      const routes = parseRoutes(await run('route', ['print', '-4']))
      const by = (address: string | undefined): string[] =>
        networks
          .filter((iface) => iface.addresses.some((entry) => entry.address === address))
          .map((iface) => iface.id)
      return {
        routed: new Set(routes.filter(isDefaultRoute).flatMap((route) => by(route.address))),
        main: by(routeTo(SOMEWHERE, routes)?.address)[0] ?? null
      }
    }
    if (platform === 'linux' || platform === 'darwin') {
      const ways =
        platform === 'linux'
          ? parseProcNetRoute(await readFile('/proc/net/route', 'utf8'))
          : parseNetstatDefaults(await run('netstat', ['-rn', '-f', 'inet']))
      return { routed: new Set(ways), main: ways[0] ?? null }
    }
  } catch {
    // Can't tell: every network is a candidate.
  }
  return null
}

/** Just the networks with a default route, by id; null when it can't be told. */
export async function defaultRouteInterfaces(
  networks: readonly NetworkInterfaceInfo[] | null
): Promise<Set<string> | null> {
  return (await readDefaultRoutes(networks))?.routed ?? null
}

/** The VPN (or other virtual adapter) that everything on this computer goes out through, if one
 * does. Steam Boost's downloads go around it, unless it blocks what does. */
export function vpnInCharge(
  networks: readonly NetworkInterfaceInfo[],
  routes: DefaultRoutes | null
): NetworkInterfaceInfo | null {
  return networks.find((network) => network.virtual && network.id === routes?.main) ?? null
}
