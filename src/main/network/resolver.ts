import { Resolver } from 'node:dns/promises'
import { isIP } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import type { NetworkAddress, NetworkInterfaceInfo } from '../../shared/network'
import type { RemoteAddress, ResolveHost } from './routes'

// Where a content server is, as seen from the connection that will fetch from it. The OS asks for a
// name over its default connection, and content networks answer whoever asks with servers near
// them: so a phone was sent to the home line's servers, even to a cache inside the home line's
// provider that nobody else can reach. Here each connection asks the DNS servers it was given
// itself (NetworkInterfaceInfo.dnsServers), over itself.
//
// - Who gets to know what: only those servers are asked, which the OS asks too, never a public one
//   of our choosing. And only for the names Steam asks for, which whoever runs the connection sees
//   anyway: the requests that follow go over it in plain HTTP.
// - It's never worse than the OS's lookup alone, which always runs alongside. Its addresses come
//   after the connection's own as spares, and alone when the connection's servers have nothing. A
//   connection whose servers say nothing at all costs OWN_GRACE_MS, once: after that they're left
//   alone for a while.
// - Answers are kept for as long as they say, within limits, and shared by every request that wants
//   them meanwhile: a download opens dozens of connections to one server at once.

/** How long the connection's own answer is waited for once the OS has given one. */
const OWN_GRACE_MS = 250
/** How long the OS's answer is waited for once the connection's own is in, to have spares. */
const SPARES_GRACE_MS = 50
/** Servers that didn't answer aren't asked again for this long. */
const SILENT_MS = 5 * 60_000
const ASK_TIMEOUT_MS = 1000
const ASK_TRIES = 2
const MAX_SERVERS = 2
const MIN_TTL_MS = 30_000
const MAX_TTL_MS = 5 * 60_000
/** The OS's lookup doesn't say how long its answer holds. */
const OS_TTL_MS = 60_000
/** Steam uses a few dozen content servers. */
const MAX_HOSTS = 256

interface Known {
  addresses: RemoteAddress[]
  until: number
}

interface OwnAnswer {
  addresses: RemoteAddress[]
  ttlMs: number
}

/** The connection's IPv4 DNS servers that can be asked from `local`, as "1.2.3.4" or "1.2.3.4:53". */
function usableServers(servers: readonly string[], local: NetworkAddress): string[] {
  const loopback = (address: string): boolean => address.startsWith('127.')
  return servers
    .filter((server) => {
      const address = server.replace(/:\d+$/, '')
      if (isIP(address) !== 4) return false
      // A DNS program on this computer can't be reached from an adapter's address; the OS asks it.
      if (loopback(address) || loopback(local.address)) {
        return loopback(address) && loopback(local.address)
      }
      // Linux sends by destination, whatever address the question comes from: only a server on the
      // connection's own network is sure to be asked over it.
      return process.platform !== 'linux' || sameNetwork(address, local)
    })
    .slice(0, MAX_SERVERS)
}

function sameNetwork(address: string, local: NetworkAddress): boolean {
  const bits = (text: string): number =>
    text.split('.').reduce((all, part) => (all << 8) | Number(part), 0)
  const mask = bits(local.netmask ?? '255.255.255.255')
  return (bits(address) & mask) === (bits(local.address) & mask)
}

/** Names as one connection resolves them. Follows the connection as it is now: a new address or
 * other DNS servers start it afresh. */
export class NetworkResolver {
  private asks = ''
  private own: Resolver | null = null
  private ownSilentUntil = 0
  private known = new Map<string, Known>()
  private asking = new Map<string, Promise<RemoteAddress[]>>()

  constructor(
    private readonly network: () => NetworkInterfaceInfo | undefined,
    private readonly osLookup: ResolveHost
  ) {}

  resolve(host: string): Promise<RemoteAddress[]> {
    this.follow()
    const known = this.known.get(host)
    if (known && known.until > performance.now()) return Promise.resolve(known.addresses)
    const { asking } = this
    const asked = asking.get(host)
    if (asked) return asked
    const answer = this.ask(host).finally(() => asking.delete(host))
    asking.set(host, answer)
    return answer
  }

  /** None of `host`'s addresses could be connected to: the next connection asks again. */
  forget(host: string): void {
    this.known.delete(host)
  }

  /** Forgets every answer, and that its servers didn't give one. */
  clear(): void {
    this.own?.cancel()
    this.own = null
    this.asks = ''
    this.ownSilentUntil = 0
    // New ones, so an answer still on its way isn't kept.
    this.known = new Map()
    this.asking = new Map()
  }

  private follow(): void {
    const info = this.network()
    const local = info?.addresses.find((entry) => entry.family === 4)
    const servers = local ? usableServers(info?.dnsServers ?? [], local) : []
    const asks = `${local?.address} ${servers.join()}`
    if (asks === this.asks) return
    this.clear()
    this.asks = asks
    if (!local || servers.length === 0) return
    this.own = new Resolver({ timeout: ASK_TIMEOUT_MS, tries: ASK_TRIES })
    this.own.setServers(servers)
    this.own.setLocalAddress(local.address)
  }

  private async ask(host: string): Promise<RemoteAddress[]> {
    const { known } = this
    const keep = (addresses: RemoteAddress[], ttlMs: number): RemoteAddress[] => {
      known.delete(host)
      known.set(host, { addresses, until: performance.now() + ttlMs })
      if (known.size > MAX_HOSTS) known.delete(known.keys().next().value ?? '')
      return addresses
    }
    const fromOs = this.osLookup(host)
    if (!this.own || performance.now() < this.ownSilentUntil) return keep(await fromOs, OS_TTL_MS)

    let osAddresses: RemoteAddress[] = []
    const osDone = fromOs.then(
      (addresses) => void (osAddresses = addresses),
      () => undefined
    )
    const both = (own: OwnAnswer): RemoteAddress[] => {
      const mine = new Set(own.addresses.map((entry) => entry.address))
      const spares = osAddresses.filter((entry) => !mine.has(entry.address))
      return keep([...own.addresses, ...spares], own.ttlMs)
    }
    const fromOwn = this.askOwn(this.own, host)
    const own = await Promise.race([
      fromOwn,
      osDone.then(() => sleep(OWN_GRACE_MS, 'late' as const))
    ])
    if (own === 'late' && osAddresses.length > 0) {
      // Too late for this connection, not for the next ones.
      void fromOwn.then((answer) => answer && both(answer))
      return keep(osAddresses, OS_TTL_MS)
    }
    const answer = own === 'late' ? await fromOwn : own
    if (!answer) return keep(await fromOs, OS_TTL_MS)
    await Promise.race([osDone, sleep(SPARES_GRACE_MS)])
    return both(answer)
  }

  /** What the connection's own servers say; null when they have nothing to say. */
  private async askOwn(own: Resolver, host: string): Promise<OwnAnswer | null> {
    const has6 = this.network()?.addresses.some((entry) => entry.family === 6)
    const [six, four] = await Promise.allSettled([
      has6 ? own.resolve6(host, { ttl: true }) : Promise.resolve([]),
      own.resolve4(host, { ttl: true })
    ])
    const found = [
      ...(six.status === 'fulfilled' ? six.value.map((entry) => ({ ...entry, family: 6 })) : []),
      ...(four.status === 'fulfilled' ? four.value.map((entry) => ({ ...entry, family: 4 })) : [])
    ]
    if (found.length > 0) {
      const ttlMs = Math.min(...found.map((entry) => entry.ttl)) * 1000
      return {
        addresses: found.map(({ address, family }) => ({ address, family }) as RemoteAddress),
        ttlMs: Math.min(Math.max(ttlMs, MIN_TTL_MS), MAX_TTL_MS)
      }
    }
    // "No such name" is an answer; no answer is a reason not to ask again for a while.
    const code = four.status === 'rejected' ? (four.reason as NodeJS.ErrnoException).code : ''
    const silent = code !== 'ENOTFOUND' && code !== 'ENODATA' && code !== 'ECANCELLED'
    if (silent && own === this.own) this.ownSilentUntil = performance.now() + SILENT_MS
    return null
  }
}
