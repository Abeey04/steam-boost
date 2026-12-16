import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import {
  Agent,
  createServer,
  request,
  type IncomingMessage,
  type Server,
  type ServerResponse
} from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { createSocket } from 'node:dgram'
import { connect, createServer as createTcpServer, type AddressInfo, type Socket } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import type { NetworkInterfaceInfo } from '../src/shared/network'
import { SteamBoost, type SteamBoostOptions } from '../src/main/steam/steamBoost'
import { STEAM_USER_AGENT } from '../src/main/steam/steamHosts'

// A stand-in for Steam's side of things: a content server, reachable over "networks" that are
// loopback addresses (127.0.0.2, 127.0.0.3, …) the server tells apart by where a connection comes
// from and holds each to its own speed, as two internet connections would be; and a client that
// asks for chunks the way Steam does through a LAN cache.

export const MB = 1024 * 1024
export const CDN_HOST = 'cache1-test.steamcontent.com'

export function loopbackNetwork(id: string, address: string): NetworkInterfaceInfo {
  return {
    id,
    device: 'lo',
    displayName: id,
    addresses: [{ address, family: 4 }],
    kind: 'ethernet'
  }
}

export interface Link {
  bytesPerSec: number
  latencyMs?: number
  /** Bytes a second one connection manages at most. */
  perConnectionBytesPerSec?: number
  /** ok: serves. reset: drops connections. stall: sends half an answer, then nothing.
   * error: answers 503. forbidden: answers 403. portal: answers as a connection that wants someone
   * to sign in or pay first does, with its own page or a redirect to it. */
  mode?: 'ok' | 'reset' | 'stall' | 'error' | 'forbidden' | 'portal'
}

/** Bytes go out at `rate`, in the order they were asked for: one internet connection. */
class Pipe {
  private nextFree = 0
  constructor(public rate: number) {}

  /** ms to wait before sending `bytes`. */
  reserve(bytes: number): number {
    const now = performance.now()
    const start = Math.max(now, this.nextFree)
    this.nextFree = start + (bytes / this.rate) * 1000
    return this.nextFree - now
  }
}

const SLICE = 64 * 1024

export interface MockCdn {
  port: number
  tlsPort: number | null
  chunks: Map<string, Buffer>
  /** Chunk ids, for clients to ask for. */
  ids: string[]
  /** Body bytes served, by the address the connection came from. */
  servedBy: Map<string, number>
  hostsSeen: Set<string>
  links: Map<string, Link>
  close(): Promise<void>
}

export async function startMockCdn({
  links,
  chunkCount = 48,
  chunkBytes = MB,
  extraChunks = [],
  tls,
  listen = { host: '127.0.0.1', port: 0 }
}: {
  links: Record<string, Link>
  chunkCount?: number
  chunkBytes?: number
  /** Chunks of other sizes. */
  extraChunks?: number[]
  tls?: { key: string; cert: string }
  /** Where it listens: anywhere free on loopback, unless a test needs a fixed place. */
  listen?: { host: string; port: number }
}): Promise<MockCdn> {
  const chunks = new Map<string, Buffer>()
  const ids: string[] = []
  for (let i = 0; i < chunkCount + extraChunks.length; i++) {
    const body = randomBytes(i < chunkCount ? chunkBytes : extraChunks[i - chunkCount])
    const id = createHash('sha1').update(body).digest('hex')
    chunks.set(id, body)
    if (i < chunkCount) ids.push(id)
  }
  const linkMap = new Map(Object.entries(links))
  const pipes = new Map<string, Pipe>()
  const servedBy = new Map<string, number>()
  const hostsSeen = new Set<string>()
  let portals = 0

  const handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const from = (req.socket.remoteAddress ?? '').replace(/^::ffff:/, '')
    const link = linkMap.get(from) ?? { bytesPerSec: 1000 * MB }
    hostsSeen.add(req.headers.host ?? '')
    if (link.mode === 'reset') {
      req.socket.destroy()
      return
    }
    await sleep(link.latencyMs ?? 5)
    if (link.mode === 'error') {
      res.writeHead(503, { 'content-type': 'text/plain', 'content-length': 4 })
      res.end('busy')
      return
    }
    if (link.mode === 'forbidden') {
      res.writeHead(403, { 'content-length': 0 })
      res.end()
      return
    }
    if (link.mode === 'portal') {
      const page = '<html>Top up to carry on</html>'.padEnd(20_000)
      if (portals++ % 2 === 0) {
        res.writeHead(302, { location: 'http://portal.example/', 'content-length': 0 })
        res.end()
      } else {
        res.writeHead(200, { 'content-type': 'text/html', 'content-length': page.length })
        res.end(page)
      }
      return
    }
    const match = /^\/depot\/\d+\/chunk\/([0-9a-f]{40})$/.exec(req.url ?? '')
    const chunk = match ? chunks.get(match[1]) : undefined
    if (!chunk) {
      res.writeHead(404, { 'content-length': 0 })
      res.end()
      return
    }
    let body = chunk
    let status = 200
    const headers: Record<string, string | number> = {
      'content-type': 'application/x-steam-chunk',
      'accept-ranges': 'bytes'
    }
    const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '')
    if (range) {
      const start = Number(range[1])
      const end = Math.min(Number(range[2]), chunk.length - 1)
      body = chunk.subarray(start, end + 1)
      status = 206
      headers['content-range'] = `bytes ${start}-${end}/${chunk.length}`
    }
    headers['content-length'] = body.length
    res.writeHead(status, headers)
    if (req.method === 'HEAD') {
      res.end()
      return
    }
    let pipe = pipes.get(from)
    if (!pipe) pipes.set(from, (pipe = new Pipe(link.bytesPerSec)))
    pipe.rate = link.bytesPerSec
    const own = new Pipe(link.perConnectionBytesPerSec ?? Infinity)
    for (let offset = 0; offset < body.length; offset += SLICE) {
      if (res.destroyed) return
      const current = linkMap.get(from) ?? link
      if (current.mode === 'reset') {
        req.socket.destroy()
        return
      }
      if (current.mode === 'stall' && offset >= body.length / 2) {
        // Says nothing more, and doesn't hang up either.
        await new Promise<void>((resolve) => res.once('close', () => resolve()))
        return
      }
      const slice = body.subarray(offset, offset + SLICE)
      const wait = Math.max(pipe.reserve(slice.length), own.reserve(slice.length))
      if (wait > 1) await sleep(wait)
      servedBy.set(from, (servedBy.get(from) ?? 0) + slice.length)
      if (!res.write(slice)) await once(res, 'drain').catch(() => {})
    }
    res.end()
  }

  const server = createServer((req, res) => void handler(req, res).catch(() => res.destroy()))
  server.keepAliveTimeout = 30_000
  server.listen(listen.port, listen.host)
  await once(server, 'listening')
  let tlsServer: Server | null = null
  if (tls) {
    tlsServer = createHttpsServer(
      tls,
      (req, res) => void handler(req, res).catch(() => res.destroy())
    )
    tlsServer.listen(0, '127.0.0.1')
    await once(tlsServer, 'listening')
  }
  return {
    port: (server.address() as AddressInfo).port,
    tlsPort: tlsServer ? (tlsServer.address() as AddressInfo).port : null,
    chunks,
    ids,
    servedBy,
    hostsSeen,
    links: linkMap,
    close: async () => {
      for (const s of [server, tlsServer]) {
        if (!s) continue
        s.closeAllConnections()
        await new Promise<void>((resolve) => s.close(() => resolve()))
      }
    }
  }
}

export interface Relay {
  port: number
  /** Every connection open now goes dead without closing, as the sockets of a computer that slept
   * or a router that restarted do: nothing more comes through it, and nothing says so. */
  goSilent(): void
  close(): Promise<void>
}

/** Stands between the boost and a server, passing connections on from the address they came from. */
export async function startRelay(port: number): Promise<Relay> {
  const pairs = new Set<[Socket, Socket]>()
  const server = createTcpServer((near) => {
    const far = connect({ host: '127.0.0.1', port, localAddress: near.remoteAddress })
    const pair: [Socket, Socket] = [near, far]
    pairs.add(pair)
    for (const socket of pair) {
      socket.on('error', () => {})
      socket.on('close', () => {
        near.destroy()
        far.destroy()
        pairs.delete(pair)
      })
    }
    near.pipe(far).pipe(near)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    port: (server.address() as AddressInfo).port,
    goSilent: () => {
      for (const [near, far] of pairs) {
        near.unpipe(far).pause()
        far.unpipe(near).pause()
      }
    },
    close: async () => {
      for (const [near, far] of pairs) {
        near.destroy()
        far.destroy()
      }
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
}

export interface MockDns {
  /** "127.0.0.1:53123", for NetworkInterfaceInfo.dnsServers. */
  server: string
  /** Every IPv4 question asked, and the address it came from. */
  asked: { name: string; from: string }[]
  close(): Promise<void>
}

/** A DNS server on loopback. `answer` gives a name's IPv4 addresses (none: no such name), or
 * 'silence'. */
export async function startMockDns(
  answer: (name: string) => string[] | 'silence',
  { delayMs = 0 } = {}
): Promise<MockDns> {
  const asked: MockDns['asked'] = []
  const socket = createSocket('udp4')
  socket.on('message', (query, from) => {
    const labels: string[] = []
    let at = 12
    while (query[at] > 0) {
      labels.push(query.toString('latin1', at + 1, at + 1 + query[at]))
      at += 1 + query[at]
    }
    const question = query.subarray(12, at + 5)
    const isA = question.readUInt16BE(question.length - 4) === 1
    const name = labels.join('.').toLowerCase()
    if (isA) asked.push({ name, from: from.address })
    const found = answer(name)
    if (found === 'silence') return
    const addresses = isA ? found : []
    const head = Buffer.alloc(12)
    query.copy(head, 0, 0, 2)
    head.writeUInt16BE(found.length > 0 ? 0x8180 : 0x8183, 2)
    head.writeUInt16BE(1, 4)
    head.writeUInt16BE(addresses.length, 6)
    const records = addresses.map((address) =>
      // The question's name again, type A, class IN, for 60 s, four bytes.
      Buffer.from([0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, ...address.split('.').map(Number)])
    )
    const reply = Buffer.concat([head, question, ...records])
    setTimeout(() => socket.send(reply, from.port, from.address), delayMs)
  })
  socket.on('error', () => {})
  socket.bind(0, '127.0.0.1')
  await once(socket, 'listening')
  return {
    server: `127.0.0.1:${socket.address().port}`,
    asked,
    close: () => new Promise((resolve) => socket.close(() => resolve()))
  }
}

/** The first bytes of a TLS connection to `name` (a ClientHello), which is all the boost reads of
 * one: a test can send anything after them. */
export function clientHello(name: string): Buffer {
  const size = (bytes: number, of: number): Buffer => {
    const out = Buffer.alloc(bytes)
    out.writeUIntBE(of, 0, bytes)
    return out
  }
  const withSize = (bytes: number, body: Buffer): Buffer =>
    Buffer.concat([size(bytes, body.length), body])
  const entry = Buffer.concat([Buffer.from([0]), withSize(2, Buffer.from(name))])
  const serverName = Buffer.concat([size(2, 0), withSize(2, withSize(2, entry))])
  const hello = Buffer.concat([
    Buffer.from([3, 3]),
    Buffer.alloc(32, 7),
    Buffer.from([0, 0, 2, 0x13, 0x01, 1, 0]),
    withSize(2, serverName)
  ])
  const handshake = Buffer.concat([Buffer.from([1]), withSize(3, hello)])
  return Buffer.concat([Buffer.from([0x16, 3, 1]), withSize(2, handshake)])
}

export interface ScriptedServer {
  port: number
  /** The head of every request so far. */
  requests: string[]
  /** Connections open now. */
  sockets: Set<Socket>
  close(): Promise<void>
}

/** A server that answers each request however `answer` writes it on the socket, right or wrong:
 * for the answers a real HTTP server wouldn't give. */
export async function startScriptedServer(
  answer: (socket: Socket, head: string) => void,
  listen = { host: '127.0.0.1', port: 0 }
): Promise<ScriptedServer> {
  const requests: string[] = []
  const sockets = new Set<Socket>()
  const server = createTcpServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => {})
    let text = ''
    socket.on('data', (data: Buffer) => {
      text += data.toString('latin1')
      for (let end = text.indexOf('\r\n\r\n'); end >= 0; end = text.indexOf('\r\n\r\n')) {
        const head = text.slice(0, end)
        text = text.slice(end + 4)
        requests.push(head)
        answer(socket, head)
      }
    })
  })
  server.listen(listen.port, listen.host)
  await once(server, 'listening')
  return {
    port: (server.address() as AddressInfo).port,
    requests,
    sockets,
    close: async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
}

export interface ClientResult {
  bytes: number
  requests: number
  /** Requests that failed outright (a connection error, a status that isn't 200). */
  errors: number
  /** Answers whose bytes didn't match the chunk's SHA-1. */
  corrupt: number
  statuses: Map<number, number>
  bytesPerSec: number
}

/** One request, as Steam sends it to a LAN cache: to the cache, naming the content server. */
export function steamGet(
  port: number,
  path: string,
  {
    agent,
    host = CDN_HOST,
    headers = {},
    signal
  }: { agent?: Agent; host?: string; headers?: Record<string, string>; signal?: AbortSignal } = {}
): Promise<{ status: number; body: Buffer; headers: IncomingMessage['headers'] }> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        path,
        agent,
        signal,
        headers: {
          Host: host,
          'User-Agent': STEAM_USER_AGENT,
          Accept: 'text/html,*/*;q=0.9',
          'Accept-Encoding': 'gzip,identity,*;q=0',
          ...headers
        }
      },
      (res) => {
        const parts: Buffer[] = []
        res.on('data', (part: Buffer) => parts.push(part))
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(parts), headers: res.headers })
        )
        res.on('error', reject)
      }
    )
    req.on('error', reject)
    req.end()
  })
}

/** Steam downloading through the cache at `port`: `connections` at once, each asking for the next
 * chunk as one arrives, until `seconds` have passed. Every answer is checked against its SHA-1. */
export async function runSteamClient({
  port,
  ids,
  seconds,
  connections = 32,
  depot = 731
}: {
  port: number
  ids: string[]
  seconds: number
  connections?: number
  depot?: number
}): Promise<ClientResult> {
  const agent = new Agent({ keepAlive: true, maxSockets: connections })
  const result: ClientResult = {
    bytes: 0,
    requests: 0,
    errors: 0,
    corrupt: 0,
    statuses: new Map(),
    bytesPerSec: 0
  }
  const startedAt = performance.now()
  const deadline = startedAt + seconds * 1000
  let next = 0
  const worker = async (): Promise<void> => {
    while (performance.now() < deadline) {
      const id = ids[next++ % ids.length]
      try {
        const { status, body } = await steamGet(port, `/depot/${depot}/chunk/${id}`, { agent })
        result.requests++
        result.statuses.set(status, (result.statuses.get(status) ?? 0) + 1)
        if (status !== 200) {
          result.errors++
          continue
        }
        if (createHash('sha1').update(body).digest('hex') !== id) result.corrupt++
        result.bytes += body.length
      } catch {
        result.errors++
        await sleep(50)
      }
    }
  }
  await Promise.all(Array.from({ length: connections }, worker))
  agent.destroy()
  result.bytesPerSec = result.bytes / ((performance.now() - startedAt) / 1000)
  return result
}

// The two internet connections most tests use, and a boost that uses them.

export const fibre = loopbackNetwork('fibre', '127.0.0.2')
export const phone = loopbackNetwork('phone', '127.0.0.3')
export const FIBRE: Link = { bytesPerSec: 6 * MB, latencyMs: 20 }
export const PHONE: Link = { bytesPerSec: 2 * MB, latencyMs: 60 }

export async function startBoost(
  cdn: { port: number; tlsPort?: number | null },
  networks: () => NetworkInterfaceInfo[],
  options: Partial<SteamBoostOptions> = {}
): Promise<{ boost: SteamBoost; port: number; tlsPort: number | null }> {
  const boost = new SteamBoost({
    address: '127.0.0.1',
    httpPort: 0,
    tlsPort: null,
    networks,
    upstreamHttpPort: cdn.port,
    upstreamTlsPort: cdn.tlsPort ?? undefined,
    resolveHost: async () => [{ address: '127.0.0.1', family: 4 }],
    stallTimeoutMs: 1500,
    ...options
  })
  await boost.start()
  const { http, tls } = boost.listening()
  const portOf = (where: string | null): number | null =>
    where ? Number(where.split(':').pop()) : null
  return { boost, port: portOf(http)!, tlsPort: portOf(tls) }
}

export const mbps = (bytesPerSec: number): string => `${(bytesPerSec / MB).toFixed(2)} MB/s`
