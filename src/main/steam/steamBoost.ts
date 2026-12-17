import {
  createServer,
  type ClientRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type Server,
  type ServerResponse
} from 'node:http'
import {
  createServer as createTcpServer,
  isIP,
  type Server as TcpServer,
  type Socket
} from 'node:net'
import { networkInterfaces } from 'node:os'
import type { NetworkInterfaceInfo } from '../../shared/network'
import type { SteamBoostNetworkStatus } from '../../shared/boost'
import { Meter } from './meter'
import { deviceBindingSupported } from '../network/deviceBinding'
import { StreamConnection, type RemoteAddress } from '../network/routes'
import {
  DEFAULT_POLICY,
  Dispatcher,
  type AttemptOutcome,
  type DispatcherPolicy,
  type StartAction
} from './dispatcher'
import {
  fromBrowser,
  isSteamHost,
  judgeRequest,
  parseHostHeader,
  rangeLength,
  type Target,
  TRIGGER_HOST
} from './steamHosts'
import { Hold } from './hold'
import { readServerName } from './tlsSni'

// Steam Boost's engine: Steam's own downloads, over every network. Nothing can fetch for Steam —
// Steam fetches its games itself, over HTTPS, from content servers it picks — but Steam will hand its
// requests to a LAN cache when it finds one (see steamHosts.ts). This is one: Steam sends it each
// request for a chunk of a game (about a megabyte, named by its SHA-1), and it fetches the chunk
// from the content server the request names, over whichever network the dispatcher picks, and
// hands it back.
//
// - Answers are held whole before Steam gets them (up to bufferLimitBytes; chunks are far
//   smaller), so one that fails or stalls halfway is fetched again over another network without
//   Steam seeing anything, and a slow one can be raced. Bigger ones are passed on as they arrive.
// - Nothing is changed or decrypted on the way: chunks are encrypted with the depot's key and
//   Steam checks each against its checksum, so a bad one can only be rejected, never installed.
// - Steam falls back to its content servers by itself when the cache can't be reached or keeps
//   failing, so a boost that stops, or was never started, costs a Steam download nothing.
// - A Steam that talks HTTPS to its cache (seen on Linux and the Steam Deck) is passed through
//   on port 443, each connection over one network, as lancache does: it can't be split per
//   request, but its connections still spread over the networks.

/** Marks a request this boost forwarded, so one that comes back (a DNS loop) is refused. */
export const LOOP_HEADER = 'x-steam-boost'

/** What lancache answers its heartbeat with; prefill tools look for it (lancache-prefill-common). */
const HEARTBEAT_HEADER = 'X-LanCache-Processed-By'

/** Its own status, as JSON (SteamBoostStats), for programs on this computer only, which ask for it by
 * address: http://127.0.0.1/steam-boost/status (see askedByAddress). */
export const STATUS_PATH = '/steam-boost/status'

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade'
])

/** About a request's body, which isn't sent on: a GET has none to speak of. A server told of one
 * would wait for it, and take the next request on the connection for it. */
const ABOUT_A_BODY = new Set(['content-length', 'expect'])

const TICK_MS = 250
const REOPEN_MS = 1000
const REFRESH_EVERY_TICKS = 4
const LOCAL_ADDRESSES_MS = 5000
/** A tick this late says the computer slept: nothing else keeps a timer waiting so long. */
const SLEPT_MS = 10_000
/** How long without any network before Steam is told, so that one that's only reconnecting isn't
 * given up on. */
const ALONE_MS = 15_000
/** The app and the late tick can both say the computer woke: once is enough. */
const WAKE_ONCE_MS = 1000
const HELLO_TIMEOUT_MS = 10_000
/** How long a network that couldn't connect an HTTPS connection, when another could, gets none. */
const TUNNEL_REST_MS = 30_000
const TUNNEL_KEEPALIVE_MS = 30_000
/** How long Steam may take to read more of an HTTPS answer whose server has hung up. */
const TUNNEL_LINGER_MS = 30_000
/** How much of a server's error page is kept, to pass on if no network does better. */
const ERROR_BODY_BYTES = 64 * 1024

export interface SteamBoostOptions {
  /** Where Steam reaches it: what the hosts file points lancache.steamcontent.com at. */
  address: string
  /** Steam only ever uses 80; others are for tests. */
  httpPort?: number
  /** For a Steam that talks HTTPS to its cache; null: not listened on. */
  tlsPort?: number | null
  /** The networks to spread Steam's requests over, as they are now. Asked again every second. */
  networks: () => NetworkInterfaceInfo[]
  /** Told of every byte received over a network; answers how many ms to stop reading for (the
   * app counts each network's daily usage here, see main/usage.ts). A request it keeps waiting
   * isn't taken for a stalled one, nor raced on another network: it's as fast as it may be. */
  take?: (networkId: string, bytes: number) => number
  /** Takes requests from other computers too, as a LAN cache for them. Off: this computer only. */
  allowLan?: boolean
  /** Forwards to any host, not only Steam's content servers. */
  anyHost?: boolean
  extraHosts?: readonly string[]
  policy?: Partial<DispatcherPolicy>
  /** The largest answer held whole before Steam gets it. */
  bufferLimitBytes?: number
  /** A response that sends nothing for this long is given up on and fetched again. */
  stallTimeoutMs?: number
  /** How long a request may take to get its response headers, connecting included. */
  responseTimeoutMs?: number
  connectTimeoutMs?: number
  /** Test seams: where content servers listen, and what the OS's lookup says their addresses are
   * (a network's own dnsServers are asked as well, see network/resolver.ts). */
  upstreamHttpPort?: number
  upstreamTlsPort?: number
  resolveHost?: (host: string) => Promise<RemoteAddress[]>
  /** Test seam: the clock that rates, rests and sleeps are measured on, in ms. */
  now?: () => number
  onLog?: (line: string) => void
}

export interface SteamBoostStats {
  /** Where it listens: "127.0.0.1:80", or null for a port it isn't listening on. */
  listening: { http: string | null; tls: string | null }
  /** When Steam last sent a request this boost forwarded (or a Steam HTTPS connection it passed
   * through); null: never. */
  lastRequestAt: number | null
  requests: { active: number; waiting: number; done: number; failed: number; rejected: number }
  speedBytesPerSec: number
  bytesTotal: number
  networks: SteamBoostNetworkStatus[]
  /** The content servers Steam asked for most recently, newest first. */
  recentHosts: string[]
}

interface Lane {
  info: NetworkInterfaceInfo
  connection: StreamConnection
  /** What it carried before it last started over (see startOver). */
  bytesBefore: number
  /** Steam's HTTPS connections on it, those being made included. */
  tunnels: number
  /** What closes each one that's made: they don't outlive the network. */
  openTunnels: Set<() => void>
  tunnelRestUntil: number
  tunnelBytes: number
  tunnelMeter: Meter
  tunnelSpeed: number
}

interface Run {
  attemptId: number
  networkId: string
  abort: AbortController
  upstream: ClientRequest | null
  stall: NodeJS.Timeout | null
  /** Running while a speed limit keeps it from being read (SteamBoostOptions.take). */
  wait: NodeJS.Timeout | null
  done: boolean
}

interface Answer {
  status: number
  headers: OutgoingHttpHeaders
  /** Null: it has none (a HEAD's, a 304), and its headers are passed on as they came. */
  body: Buffer | null
}

interface Exchange {
  jobId: number
  res: ServerResponse
  method: 'GET' | 'HEAD'
  url: URL
  headers: Record<string, string>
  runs: Map<number, Run>
  /** Steam has its answer, has gone away, or has been told it failed. */
  settled: boolean
  /** The run already streaming to Steam, which no other can replace. */
  committed: number | null
  /** The last answer that wasn't the content, passed on if nothing better comes. */
  lastError: Answer | null
}

const abortError = (): DOMException => new DOMException('Aborted', 'AbortError')

function isAbort(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

/** The request headers to send on: Steam's own, less those for this hop only. */
export function forwardHeaders(headers: IncomingHttpHeaders): Record<string, string> {
  const named = new Set(
    String(headers.connection ?? '')
      .split(',')
      .map((name) => name.trim().toLowerCase())
      .filter(Boolean)
  )
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || HOP_BY_HOP.has(name) || ABOUT_A_BODY.has(name)) continue
    if (named.has(name) || name === LOOP_HEADER) continue
    out[name] = Array.isArray(value) ? value.join(', ') : value
  }
  out[LOOP_HEADER] = '1'
  return out
}

/** The response headers to pass back, less those for the hop they came over. */
export function responseHeaders(headers: IncomingHttpHeaders): OutgoingHttpHeaders {
  const named = new Set(
    String(headers.connection ?? '')
      .split(',')
      .map((name) => name.trim().toLowerCase())
      .filter(Boolean)
  )
  const out: OutgoingHttpHeaders = {}
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || HOP_BY_HOP.has(name) || named.has(name)) continue
    out[name] = value
  }
  return out
}

function finish(run: Run): void {
  run.done = true
  if (run.stall) clearTimeout(run.stall)
  if (run.wait) clearTimeout(run.wait)
  run.stall = run.wait = null
}

function reply(res: ServerResponse, status: number, message = ''): void {
  if (res.headersSent) {
    res.destroy()
    return
  }
  const body = Buffer.from(message ? `${message}\n` : '')
  res.writeHead(status, { 'content-type': 'text/plain', 'content-length': body.length })
  res.end(body)
}

/** Whether an answer is what was asked for, or something a connection says instead. A provider's
 * own cache turns other providers' customers away (403), and a phone out of data, or Wi-Fi with a
 * sign-in page, answers every plain-HTTP request itself: with a redirect, or with the page. */
function isContent(status: number, headers: IncomingHttpHeaders, path: string): boolean {
  if (status >= 300 && status !== 304) return false
  const page = /^\s*text\/html\b/i.test(headers['content-type'] ?? '')
  return !(page && path.startsWith('/depot/'))
}

/** Hands Steam an answer held whole. */
function send(res: ServerResponse, answer: Answer, extra: OutgoingHttpHeaders = {}): void {
  const { status, headers, body } = answer
  const length = body ? { 'content-length': body.length } : {}
  res.writeHead(status, { ...headers, ...length, ...extra })
  res.end(body ?? undefined)
}

/** A socket's address, an IPv4 one as IPv4 even when it came in over IPv6. */
function plainAddress(address = ''): string {
  return address.replace(/^::ffff:/i, '').toLowerCase()
}

/** Which network carried an answer, for its LOOP_HEADER. Windows names adapters in its own language
 * ("以太网 3", "Беспроводная сеть"), and Node throws at a header outside Latin-1. */
function carriedBy(networkId: string): string {
  return encodeURIComponent(networkId)
}

export class SteamBoost {
  private readonly dispatcher: Dispatcher
  private readonly lanes = new Map<string, Lane>()
  private readonly exchanges = new Map<number, Exchange>()
  /** Which exchange each running attempt belongs to. */
  private readonly runIndex = new Map<number, Exchange>()
  private http: Server | null = null
  private tls: TcpServer | null = null
  /** Pass-through connections from Steam, closed with the boost. */
  private readonly tunnelClients = new Set<Socket>()
  private timer: NodeJS.Timeout | null = null
  private ticks = 0
  /** When the last tick came, by the steady clock and by the computer's (see onTick). */
  private tickedAt = { steady: 0, wall: 0 }
  private wokeAt = Number.NEGATIVE_INFINITY
  /** Since when there has been no network to use; null: there is one. */
  private aloneSince: number | null = null
  private localAddresses: { at: number; set: Set<string> } | null = null
  private lastRequestAt: number | null = null
  private done = 0
  private failed = 0
  private rejected = 0
  private recentHosts: string[] = []
  private readonly bufferLimit: number
  private readonly stallMs: number
  /** Not Date.now(): setting the computer's clock back an hour would rest a network for an hour. */
  private readonly now: () => number

  constructor(private readonly options: SteamBoostOptions) {
    this.dispatcher = new Dispatcher({ ...DEFAULT_POLICY, ...options.policy })
    this.bufferLimit = options.bufferLimitBytes ?? 4 * 1024 * 1024
    this.stallMs = options.stallTimeoutMs ?? 8000
    this.now = options.now ?? (() => performance.now())
  }

  /** Opens its ports. Rejects, with nothing left open, when one can't be listened on. */
  async start(): Promise<void> {
    if (this.http) return
    // Loads what Linux needs to pin a socket to its network (network/deviceBinding.ts).
    await deviceBindingSupported()
    this.refreshNetworks()

    const http = createServer((req, res) => this.onRequest(req, res))
    http.keepAliveTimeout = 60_000
    http.headersTimeout = 65_000
    http.on('clientError', (_error, socket) => socket.destroy())
    await listen(http, this.options.httpPort ?? 80, this.options.address)
    this.http = http
    this.keepOpen(http)
    // Only a Steam that talks HTTPS to its cache needs this, so a port 443 that's taken costs
    // the rest nothing.
    if (this.options.tlsPort !== null) {
      const tls = createTcpServer((socket) => this.onTlsConnection(socket))
      try {
        await listen(tls, this.options.tlsPort ?? 443, this.options.address)
        this.tls = tls
        this.keepOpen(tls)
      } catch (error) {
        this.log(`HTTPS pass-through is off: ${error instanceof Error ? error.message : error}`)
      }
    }
    this.tickedAt = { steady: this.now(), wall: Date.now() }
    this.timer = setInterval(() => this.onTick(), TICK_MS)
    this.timer.unref?.()
    this.log(`listening on ${this.listening().http ?? '?'}`)
  }

  /** A port can fail long after it was opened: Windows stops listening on one that can't take a
   * connection (out of sockets for a moment, say), and Node throws the error when nobody handles
   * it, which would end the whole app. The port is opened again instead. */
  private keepOpen(server: Server | TcpServer): void {
    const { port, address } = server.address() as { port: number; address: string }
    let timer: NodeJS.Timeout | null = null
    server.on('error', (error) => {
      if (timer) return
      this.log(`port ${port} failed, opening it again: ${error.message}`)
      timer = setTimeout(() => {
        timer = null
        if (server !== this.http && server !== this.tls) return
        server.close()
        server.listen(port, address)
      }, REOPEN_MS)
    })
  }

  /** Closes its ports and stops everything it was fetching. */
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    for (const exchange of [...this.exchanges.values()]) {
      this.abandon(exchange)
      if (!exchange.res.writableEnded) exchange.res.destroy()
    }
    for (const socket of this.tunnelClients) socket.destroy()
    this.tunnelClients.clear()
    const closing = [this.http, this.tls].map(
      (server) =>
        new Promise<void>((resolve) => {
          if (!server) return resolve()
          server.close(() => resolve())
          if ('closeAllConnections' in server) server.closeAllConnections()
        })
    )
    this.http = null
    this.tls = null
    for (const lane of this.lanes.values()) lane.connection.close()
    this.lanes.clear()
    await Promise.all(closing)
  }

  listening(): SteamBoostStats['listening'] {
    const where = (server: Server | TcpServer | null): string | null => {
      const address = server?.address()
      if (!address || typeof address === 'string') return null
      return address.family === 'IPv6'
        ? `[${address.address}]:${address.port}`
        : `${address.address}:${address.port}`
    }
    return { http: where(this.http), tls: where(this.tls) }
  }

  /** What it's doing now. (The time the app passes isn't used: rests are kept on `now`'s clock.) */
  stats(_at?: number): SteamBoostStats {
    const snapshots = new Map(
      this.dispatcher.snapshot(this.now()).map((network) => [network.id, network])
    )
    const networks: SteamBoostNetworkStatus[] = [...this.lanes.values()].map((lane) => {
      const snapshot = snapshots.get(lane.info.id)
      return {
        id: lane.info.id,
        label: lane.info.displayName,
        speedBytesPerSec: (snapshot?.speedBytesPerSec ?? 0) + lane.tunnelSpeed,
        bytesTotal: lane.bytesBefore + (snapshot?.bytesTotal ?? 0) + lane.tunnelBytes,
        inflight: snapshot?.inflight ?? 0,
        tunnels: lane.tunnels,
        resting: snapshot?.resting ?? false
      }
    })
    return {
      listening: this.listening(),
      lastRequestAt: this.lastRequestAt,
      requests: {
        active: this.exchanges.size,
        waiting: this.dispatcher.waiting,
        done: this.done,
        failed: this.failed,
        rejected: this.rejected
      },
      speedBytesPerSec: networks.reduce((sum, network) => sum + network.speedBytesPerSec, 0),
      bytesTotal: networks.reduce((sum, network) => sum + network.bytesTotal, 0),
      networks,
      recentHosts: [...this.recentHosts]
    }
  }

  /**
   * Call this when the computer wakes (Electron: powerMonitor's 'resume'). Every connection from
   * before it slept is dead, but nothing says so: requests wait on them until their timeouts run
   * out, and all those failures at once then rest the networks. So every connection is dropped,
   * what was in flight starts again on new ones, and the rates and rests from before are forgotten.
   * Safe to call at any time, more than once too. A late tick calls it by itself (see onTick), so
   * a boost that nobody tells still notices.
   */
  wake(): void {
    const now = this.now()
    this.tickedAt = { steady: now, wall: Date.now() }
    if (!this.http || now - this.wokeAt < WAKE_ONCE_MS) return
    this.wokeAt = now
    this.log('the computer woke up: connecting again')
    this.startOver(new Set(this.lanes.keys()))
    this.refreshNetworks()
  }

  /** Takes networks back to when they joined, for when their sockets are known to be dead: drops
   * those, hands back the requests on them to be fetched again, which counts against nobody, and
   * forgets their rates and rests. refreshNetworks has to follow, to put them to work again. */
  private startOver(ids: ReadonlySet<string>): void {
    const now = this.now()
    for (const network of this.dispatcher.snapshot(now)) {
      const lane = this.lanes.get(network.id)
      if (lane && ids.has(network.id)) lane.bytesBefore += network.bytesTotal
    }
    // The dispatcher hands back what a network was fetching when it leaves: these leave for a moment.
    const staying = this.dispatcher.networkIds().filter((id) => !ids.has(id))
    for (const attemptId of this.dispatcher.setNetworks(staying)) this.stopRun(attemptId)
    // Told the time while they're gone, so hours asleep aren't taken for hours of moving nothing.
    this.dispatcher.tick(now)
    for (const id of ids) {
      const lane = this.lanes.get(id)
      if (!lane) continue
      lane.connection.reconnect()
      for (const close of lane.openTunnels) close()
      lane.tunnelRestUntil = Number.NEGATIVE_INFINITY
      lane.tunnelMeter = new Meter()
    }
  }

  /** Takes up the networks as they are now: new ones join, gone ones leave (what they were
   * fetching goes to the others), and one that lost an address starts over. */
  refreshNetworks(): void {
    const list = this.options.networks()
    const moved = new Set<string>()
    for (const info of list) {
      const lane = this.lanes.get(info.id)
      if (!lane) {
        this.lanes.set(info.id, this.newLane(info))
        this.log(`network ${info.displayName} (${info.id}) joined`)
      } else {
        // Sockets are bound to an address, and die with it. One that's only new (Windows gives
        // IPv6 another temporary address every day) is nothing to them.
        const has = new Set(info.addresses.map((entry) => entry.address))
        if (lane.info.addresses.some((entry) => !has.has(entry.address))) moved.add(info.id)
        lane.info = info
      }
    }
    for (const [id, lane] of this.lanes) {
      if (list.some((info) => info.id === id)) continue
      this.lanes.delete(id)
      lane.connection.close()
      // One switched off, or at its cap, would go on paying for these otherwise.
      for (const close of lane.openTunnels) close()
      this.log(`network ${lane.info.displayName} (${id}) left`)
    }
    if (moved.size > 0) this.startOver(moved)
    for (const attemptId of this.dispatcher.setNetworks(list.map((info) => info.id))) {
      this.stopRun(attemptId)
    }
    this.pump()
  }

  private newLane(info: NetworkInterfaceInfo): Lane {
    const id = info.id
    return {
      info,
      connection: new StreamConnection(() => this.lanes.get(id)?.info, {
        timeoutMs: this.options.responseTimeoutMs ?? 15_000,
        connectTimeoutMs: this.options.connectTimeoutMs ?? 8000,
        resolveHost: this.options.resolveHost
      }),
      bytesBefore: 0,
      tunnels: 0,
      openTunnels: new Set(),
      tunnelRestUntil: Number.NEGATIVE_INFINITY,
      tunnelBytes: 0,
      tunnelMeter: new Meter(),
      tunnelSpeed: 0
    }
  }

  private onTick(): void {
    const now = this.now()
    const wall = Date.now()
    // Both clocks, since not every computer's steady one runs on while it sleeps.
    const late = Math.max(now - this.tickedAt.steady, wall - this.tickedAt.wall)
    this.tickedAt = { steady: now, wall }
    if (late > SLEPT_MS) return this.wake()
    this.dispatcher.tick(now)
    for (const lane of this.lanes.values()) lane.tunnelSpeed = lane.tunnelMeter.read(now)
    if (++this.ticks % REFRESH_EVERY_TICKS === 0) this.refreshNetworks()
    else this.pump()
    this.refuseIfAlone(now)
  }

  /** With every network gone, switched off or at its cap, Steam is told so, and goes back to its
   * own servers. Left waiting, it would sit out its own timeout on every request. */
  private refuseIfAlone(now: number): void {
    if (this.lanes.size > 0) this.aloneSince = null
    else this.aloneSince ??= now
    if (this.aloneSince === null || now - this.aloneSince < ALONE_MS) return
    for (const exchange of [...this.exchanges.values()]) {
      this.settle(exchange)
      this.dispatcher.cancelJob(exchange.jobId)
      this.failed++
      reply(exchange.res, 503, 'There is no network to fetch this over.')
    }
  }

  private log(line: string): void {
    this.options.onLog?.(line)
  }

  /** Whether a connection may use the boost: one from this computer (or any, with allowLan). */
  private allowed(socket: Socket): boolean {
    return this.options.allowLan === true || this.fromHere(socket)
  }

  /** Whether a request comes from this computer and names it by its address. A web page can't: it
   * can point a name of its own at 127.0.0.1, which lets it read the answers (DNS rebinding), but
   * then its requests say that name. */
  private askedByAddress(req: IncomingMessage): boolean {
    const host = parseHostHeader(req.headers.host)?.host
    const here = [this.options.address, plainAddress(req.socket.localAddress)]
    return (
      this.fromHere(req.socket) &&
      (host === 'localhost' || host === '127.0.0.1' || here.includes(host ?? ''))
    )
  }

  private fromHere(socket: Socket): boolean {
    const address = plainAddress(socket.remoteAddress)
    if (address === '::1' || address.startsWith('127.')) return true
    const now = this.now()
    if (!this.localAddresses || now - this.localAddresses.at > LOCAL_ADDRESSES_MS) {
      const set = new Set<string>()
      for (const list of Object.values(networkInterfaces())) {
        for (const entry of list ?? []) set.add(entry.address.toLowerCase())
      }
      this.localAddresses = { at: now, set }
    }
    return this.localAddresses.set.has(address)
  }

  private onRequest(req: IncomingMessage, res: ServerResponse): void {
    if (!this.allowed(req.socket)) {
      this.rejected++
      return reply(res, 403, 'This Steam boost only serves this computer.')
    }
    const path = req.url ?? '/'
    if (path === '/lancache-heartbeat') {
      res.writeHead(204, { [HEARTBEAT_HEADER]: 'steam-boost' })
      res.end()
      return
    }
    // What it's doing, for `steam-boost-cli check` (see src/cli/cli.ts).
    if (path === STATUS_PATH) {
      if (!this.askedByAddress(req)) {
        this.rejected++
        return reply(res, 403, "Ask by this computer's address: http://127.0.0.1" + STATUS_PATH)
      }
      const body = Buffer.from(JSON.stringify(this.stats()))
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': body.length })
      res.end(body)
      return
    }
    if (req.headers[LOOP_HEADER] !== undefined) {
      this.rejected++
      return reply(res, 508, 'This request has been through Steam boost already.')
    }
    const verdict = judgeRequest(
      {
        method: req.method,
        hostHeader: req.headers.host,
        path,
        userAgent: req.headers['user-agent'],
        browser: fromBrowser(req.headers)
      },
      { anyHost: this.options.anyHost, extraHosts: this.options.extraHosts }
    )
    if (!verdict.forward) {
      this.rejected++
      this.log(`refused ${req.method} ${req.headers.host ?? '(no host)'}${path}: ${verdict.reason}`)
      return reply(res, verdict.status, verdict.reason)
    }
    const url = this.upstreamUrl(verdict.target, path)
    if (!url) {
      this.rejected++
      return reply(res, 400, 'no usable Host header')
    }
    // Only a request it forwards is Steam using the boost: a heartbeat, a status check or a
    // refused request says nothing about Steam.
    this.lastRequestAt = Date.now()
    this.noteHost(verdict.target.host)
    const method = req.method?.toUpperCase() === 'HEAD' ? 'HEAD' : 'GET'
    const exchange: Exchange = {
      jobId: this.dispatcher.submit(method === 'HEAD' ? 0 : rangeLength(req.headers.range)),
      res,
      method,
      url,
      headers: forwardHeaders(req.headers),
      runs: new Map(),
      settled: false,
      committed: null,
      lastError: null
    }
    this.exchanges.set(exchange.jobId, exchange)
    // Steam gave up on it (a pause, a cancel, its own timeout): so does the boost.
    res.once('close', () => {
      if (!exchange.settled) this.abandon(exchange)
    })
    this.pump()
  }

  /** Null for a host that isn't one after all: "xn--a.steamcontent.com" can't be decoded, and
   * "0x7f.1" is 127.0.0.1. */
  private upstreamUrl(target: Target, path: string): URL | null {
    const port = target.secure
      ? (this.options.upstreamTlsPort ?? target.port)
      : (this.options.upstreamHttpPort ?? target.port)
    const host = isIP(target.host) === 6 ? `[${target.host}]` : target.host
    const text = `${target.secure ? 'https' : 'http'}://${host}:${port}${path}`
    const url = URL.canParse(text) ? new URL(text) : null
    return url?.hostname === host ? url : null
  }

  private noteHost(host: string): void {
    if (this.recentHosts[0] === host) return
    this.recentHosts = [host, ...this.recentHosts.filter((seen) => seen !== host)].slice(0, 5)
  }

  /** Starts whatever the dispatcher says should start now. */
  private pump(): void {
    for (const action of this.dispatcher.schedule(this.now())) this.begin(action)
  }

  private begin(action: StartAction): void {
    const exchange = this.exchanges.get(action.jobId)
    const lane = this.lanes.get(action.networkId)
    if (!exchange || exchange.settled || exchange.committed !== null || !lane) {
      this.dispatcher.onFinish(action.attemptId, 'cancelled', this.now())
      return
    }
    const run: Run = {
      attemptId: action.attemptId,
      networkId: action.networkId,
      abort: new AbortController(),
      upstream: null,
      stall: null,
      wait: null,
      done: false
    }
    exchange.runs.set(run.attemptId, run)
    this.runIndex.set(run.attemptId, exchange)
    lane.connection.request(exchange.url, exchange.headers, run.abort.signal, exchange.method).then(
      ({ req, res }) => this.onUpstream(exchange, run, req, res),
      (error: unknown) => this.endRun(exchange, run, isAbort(error) ? 'cancelled' : 'network')
    )
  }

  private onUpstream(
    exchange: Exchange,
    run: Run,
    upstreamReq: ClientRequest,
    upstream: IncomingMessage
  ): void {
    if (run.done || exchange.settled) {
      upstreamReq.destroy()
      return
    }
    run.upstream = upstreamReq
    const status = upstream.statusCode ?? 0
    if (status < 200 || status > 599) {
      // Not HTTP as anyone speaks it (something on the way answering for the server), and Node
      // throws when told to pass a status like 99 on.
      this.log(`${run.networkId}: ${exchange.url.host} answered with status ${status}`)
      return this.endRun(exchange, run, 'network')
    }
    const lengthHeader = upstream.headers['content-length']
    const length =
      lengthHeader !== undefined && /^\d+$/.test(lengthHeader) ? Number(lengthHeader) : null
    const bodyless =
      exchange.method === 'HEAD' ||
      status === 204 ||
      status === 304 ||
      (status >= 100 && status < 200)
    // Worth a try over another network before Steam gets it.
    const refused = !isContent(status, upstream.headers, exchange.url.pathname)
    this.dispatcher.onHeaders(run.attemptId, bodyless ? 0 : length, this.now())

    const failed = (error?: Error): void => {
      if (error) this.log(`${run.networkId}: ${exchange.url.host} ${error.message}`)
      this.endRun(exchange, run, 'network')
    }
    upstreamReq.on('error', (error) => failed(error))
    upstream.on('error', (error) => failed(error))
    upstream.on('close', () => {
      if (!upstream.complete) failed(new Error('connection closed mid-answer'))
    })

    const chunks: Buffer[] = []
    let received = 0
    let kept = 0
    const arm = (): void => {
      if (run.stall) clearTimeout(run.stall)
      run.stall = setTimeout(() => failed(new Error('stalled')), this.stallMs)
    }
    // The stall watchdog stops with the reading: why it stops says nothing about the network.
    const hold = new Hold(
      () => {
        if (run.stall) clearTimeout(run.stall)
        run.stall = null
        upstream.pause()
      },
      () => {
        if (run.done) return
        arm()
        upstream.resume()
      }
    )
    const refuse = (): void => {
      // What a server says of itself is of more use to Steam than where a connection points it.
      if (!exchange.lastError || status >= 400) {
        exchange.lastError = {
          status,
          headers: responseHeaders(upstream.headers),
          body: bodyless ? null : Buffer.concat(chunks)
        }
      }
      this.endRun(exchange, run, 'server')
    }
    const commit = (): void => {
      this.commit(exchange, run, status, responseHeaders(upstream.headers))
      for (const chunk of chunks) exchange.res.write(chunk)
      chunks.length = 0
    }
    // Too big to hold whole: Steam gets it as it comes, and it can't be fetched again or raced.
    if (!refused && !bodyless && length !== null && length > this.bufferLimit) commit()
    arm()

    upstream.on('data', (chunk: Buffer) => {
      if (run.done) return
      arm()
      received += chunk.length
      this.dispatcher.onBytes(run.attemptId, chunk.length, this.now())
      // Before anything below ends the run: each byte counts towards the network's data cap.
      const wait = this.options.take?.(run.networkId, chunk.length) ?? 0
      if (exchange.committed === run.attemptId) {
        if (!exchange.res.write(chunk)) exchange.res.once('drain', hold.add())
      } else if (refused) {
        // Only passed on if nothing better comes: the start of it is plenty.
        if (kept < ERROR_BODY_BYTES) {
          chunks.push(chunk.subarray(0, ERROR_BODY_BYTES - kept))
          kept += Math.min(chunk.length, ERROR_BODY_BYTES - kept)
        }
        // Nor is the rest waited for, however much there is.
        if (kept >= ERROR_BODY_BYTES) return refuse()
      } else {
        chunks.push(chunk)
        // Held to a speed limit, Steam gets it as it comes, as from a line that slow. Held whole,
        // every piece it asked for at once would share the limit and arrive at the same moment, long
        // after it asked: past what Steam waits for, at the slowest limits.
        if (received > this.bufferLimit || wait > 0) commit()
      }
      if (wait > 0) {
        this.dispatcher.noHedges(exchange.jobId)
        run.wait = setTimeout(hold.add(), wait)
      }
    })

    upstream.on('end', () => {
      if (run.done) return
      if (run.stall) clearTimeout(run.stall)
      run.stall = null
      if (!bodyless && !refused && length !== null && received !== length) {
        return failed(new Error(`answer cut short: ${received} of ${length} bytes`))
      }
      if (exchange.committed === run.attemptId) {
        exchange.res.end()
        return this.endRun(exchange, run, 'ok')
      }
      if (refused) return refuse()
      this.endRun(exchange, run, 'ok', {
        status,
        headers: responseHeaders(upstream.headers),
        body: bodyless ? null : Buffer.concat(chunks)
      })
    })
  }

  /** `run`'s answer goes to Steam as it arrives: every other copy is stopped. */
  private commit(exchange: Exchange, run: Run, status: number, headers: OutgoingHttpHeaders): void {
    exchange.committed = run.attemptId
    this.dispatcher.noHedges(exchange.jobId)
    for (const otherId of [...exchange.runs.keys()]) {
      if (otherId === run.attemptId) continue
      this.dispatcher.onFinish(otherId, 'cancelled', this.now())
      this.stopRun(otherId)
    }
    exchange.res.writeHead(status, { ...headers, [LOOP_HEADER]: carriedBy(run.networkId) })
  }

  private endRun(exchange: Exchange, run: Run, outcome: AttemptOutcome, answer?: Answer): void {
    if (run.done) return
    finish(run)
    if (outcome !== 'ok') run.upstream?.destroy()
    exchange.runs.delete(run.attemptId)
    this.runIndex.delete(run.attemptId)
    const now = this.now()

    if (exchange.settled) {
      this.dispatcher.onFinish(run.attemptId, 'cancelled', now)
      return
    }
    if (exchange.committed === run.attemptId) {
      this.dispatcher.onFinish(run.attemptId, outcome === 'ok' ? 'ok' : 'network', now)
      if (outcome === 'ok') {
        this.settle(exchange)
        this.done++
      } else this.breakOff(exchange)
      this.pump()
      return
    }

    const result = this.dispatcher.onFinish(run.attemptId, outcome, now)
    for (const other of result.abort) this.stopRun(other)
    if (result.settled === 'done' && answer) {
      this.settle(exchange)
      this.done++
      send(exchange.res, answer, { [LOOP_HEADER]: carriedBy(run.networkId) })
    } else if (result.settled === 'failed') {
      this.settle(exchange)
      this.failed++
      if (exchange.lastError) send(exchange.res, exchange.lastError)
      else reply(exchange.res, 502, 'No network could fetch this.')
    }
    this.pump()
  }

  private settle(exchange: Exchange): void {
    exchange.settled = true
    this.exchanges.delete(exchange.jobId)
  }

  /** Stops an attempt the dispatcher has already let go of. */
  private stopRun(attemptId: number): void {
    const exchange = this.runIndex.get(attemptId)
    if (!exchange) return
    const run = exchange.runs.get(attemptId)
    this.runIndex.delete(attemptId)
    if (!run) return
    exchange.runs.delete(attemptId)
    finish(run)
    run.abort.abort(abortError())
    run.upstream?.destroy()
    if (exchange.committed === attemptId && !exchange.settled) this.breakOff(exchange)
  }

  /** Gives up on a streamed answer: Steam has its start, and no other network's copy can go on from
   * there. Its connection is closed, so Steam asks again rather than wait for the rest. */
  private breakOff(exchange: Exchange): void {
    this.settle(exchange)
    this.dispatcher.cancelJob(exchange.jobId)
    this.failed++
    exchange.res.destroy()
  }

  /** Steam went away before its answer: everything fetching it stops. */
  private abandon(exchange: Exchange): void {
    exchange.settled = true
    this.exchanges.delete(exchange.jobId)
    for (const attemptId of this.dispatcher.cancelJob(exchange.jobId)) this.stopRun(attemptId)
  }

  // --- HTTPS pass-through -------------------------------------------------------------------

  private onTlsConnection(client: Socket): void {
    client.on('error', () => client.destroy())
    if (!this.allowed(client)) {
      this.rejected++
      client.destroy()
      return
    }
    this.tunnelClients.add(client)
    let hello = Buffer.alloc(0)
    const timer = setTimeout(() => client.destroy(), HELLO_TIMEOUT_MS)
    client.once('close', () => {
      clearTimeout(timer)
      this.tunnelClients.delete(client)
    })
    const onData = (chunk: Buffer): void => {
      hello = Buffer.concat([hello, chunk])
      const read = readServerName(hello)
      if (read.kind === 'incomplete') return
      client.off('data', onData)
      clearTimeout(timer)
      client.pause()
      const name = read.kind === 'hello' ? read.serverName : null
      // The cache's own name leads back here, and each connection would open the next one.
      const wanted =
        name !== TRIGGER_HOST &&
        (this.options.anyHost || isSteamHost(name ?? '', this.options.extraHosts))
      if (!name || !wanted) {
        this.rejected++
        this.log(`refused HTTPS to ${name ?? '(no name)'}`)
        client.destroy()
        return
      }
      this.lastRequestAt = Date.now()
      this.noteHost(name)
      void this.tunnel(client, name, hello)
    }
    client.on('data', onData)
  }

  /** The network for a new pass-through connection: the one with the fewest for its speed, of those
   * not `tried`. One that's resting is only used when there's nothing else. */
  private tunnelLane(tried: ReadonlySet<string>): Lane | null {
    const now = this.now()
    const snapshots = new Map(this.dispatcher.snapshot(now).map((network) => [network.id, network]))
    let fastest = 0
    for (const lane of this.lanes.values()) {
      const speed = lane.tunnels > 0 ? lane.tunnelSpeed / lane.tunnels : 0
      fastest = Math.max(fastest, speed, snapshots.get(lane.info.id)?.rateBytesPerSec ?? 0)
    }
    const left = [...this.lanes.values()].filter((lane) => !tried.has(lane.info.id))
    let best: { lane: Lane; load: number } | null = null
    for (const lane of left) {
      if (lane.tunnelRestUntil > now || snapshots.get(lane.info.id)?.resting) continue
      const perTunnel = lane.tunnels > 0 ? lane.tunnelSpeed / lane.tunnels : 0
      const rate = perTunnel || snapshots.get(lane.info.id)?.rateBytesPerSec || fastest || 1
      const load = (lane.tunnels + 1) / rate
      if (!best || load < best.load) best = { lane, load }
    }
    return best?.lane ?? left[0] ?? null
  }

  /** Connects Steam's HTTPS connection to the server it names, over the best network that can. */
  private async tunnel(client: Socket, host: string, hello: Buffer): Promise<void> {
    const gone = new AbortController()
    client.once('close', () => gone.abort())
    const tried = new Set<string>()
    const failed: Lane[] = []
    while (!client.destroyed) {
      const lane = this.tunnelLane(tried)
      if (!lane) break
      tried.add(lane.info.id)
      lane.tunnels++
      try {
        const port = this.options.upstreamTlsPort ?? 443
        const upstream = await lane.connection.connect(host, port, gone.signal)
        if (!client.destroyed && this.lanes.get(lane.info.id) === lane) {
          // It was those networks, then, not the server. One that can't connect has the fewest
          // connections, so it would be given every new one first.
          for (const other of failed) other.tunnelRestUntil = this.now() + TUNNEL_REST_MS
          return this.join(client, upstream, lane, hello)
        }
        upstream.destroy()
      } catch (error) {
        if (!isAbort(error)) {
          failed.push(lane)
          this.log(`${lane.info.id}: HTTPS to ${host} failed: ${String(error)}`)
        }
      }
      lane.tunnels--
    }
    client.destroy()
  }

  /** Passes bytes between Steam and the server, as they are, until either hangs up. */
  private join(client: Socket, upstream: Socket, lane: Lane, hello: Buffer): void {
    const hold = new Hold(
      () => upstream.pause(),
      () => upstream.resume()
    )
    let wait: NodeJS.Timeout | undefined
    let carried = true
    const leave = (): void => {
      if (!carried) return
      carried = false
      clearTimeout(wait)
      lane.tunnels--
      lane.openTunnels.delete(close)
    }
    const close = (): void => {
      leave()
      client.destroy()
      upstream.destroy()
    }
    lane.openTunnels.add(close)
    for (const socket of [client, upstream]) {
      // TLS sends small records it waits on, and a server that vanished should be noticed.
      socket.setNoDelay(true)
      socket.setKeepAlive(true, TUNNEL_KEEPALIVE_MS)
    }
    client.on('close', close)
    upstream.on('error', close)
    upstream.on('end', () => client.end())
    upstream.on('close', () => {
      leave()
      // The server has said all it had to, but Steam may not have read it all yet.
      client.end()
      client.resume()
      client.setTimeout(TUNNEL_LINGER_MS, close)
    })
    upstream.on('data', (chunk: Buffer) => {
      lane.tunnelBytes += chunk.length
      lane.tunnelMeter.add(chunk.length)
      if (!client.write(chunk)) client.once('drain', hold.add())
      const ms = this.options.take?.(lane.info.id, chunk.length) ?? 0
      if (ms > 0) wait = setTimeout(hold.add(), ms)
    })
    upstream.write(hello)
    client.pipe(upstream)
  }
}

function listen(server: Server | TcpServer, port: number, address: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException): void => {
      server.off('listening', onListening)
      reject(explainListenError(error, port, address))
    }
    const onListening = (): void => {
      server.off('error', onError)
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, address)
  })
}

/** Why a port couldn't be listened on, in words, with the OS's code (EADDRINUSE: another program
 * has it) and the port, so the app can find out which program that is (portOwner.ts). */
export class ListenError extends Error {
  constructor(
    message: string,
    readonly code: string | undefined,
    readonly port: number,
    options?: ErrorOptions
  ) {
    super(message, options)
  }
}

function explainListenError(error: NodeJS.ErrnoException, port: number, address: string): Error {
  const where = `${address}:${port}`
  if (error.code === 'EADDRINUSE') {
    return new ListenError(
      `Another program is using ${where}. Steam only looks for a cache on port ${port}, so it has to be free` +
        (process.platform === 'win32'
          ? ' (netstat -ano | findstr :' + port + ' shows which program).'
          : ' (sudo lsof -i :' + port + ' shows which program).'),
      error.code,
      port,
      { cause: error }
    )
  }
  if (error.code === 'EACCES') {
    return new Error(
      `Not allowed to listen on ${where}: ports below 1024 need administrator rights here` +
        (process.platform === 'linux'
          ? ' (or: sudo sysctl net.ipv4.ip_unprivileged_port_start=80).'
          : '.'),
      { cause: error }
    )
  }
  if (error.code === 'EADDRNOTAVAIL') {
    return new Error(`${address} isn't an address of this computer.`, { cause: error })
  }
  return error
}
