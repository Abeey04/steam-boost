import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { request as httpsRequest } from 'node:https'
import type { Server } from 'node:http'
import { connect, createServer, type AddressInfo, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import type { NetworkInterfaceInfo } from '../src/shared/network'
import {
  LOOP_HEADER,
  STATUS_PATH,
  SteamBoost,
  type SteamBoostOptions
} from '../src/main/steam/steamBoost'
import { STEAM_USER_AGENT } from '../src/main/steam/steamHosts'
import {
  CDN_HOST,
  MB,
  clientHello,
  loopbackNetwork,
  runSteamClient,
  startMockCdn,
  startRelay,
  startScriptedServer,
  steamGet,
  type Link
} from './fixtures'

// Steam boost end to end, on this computer: a mock content server that holds each loopback
// address to its own speed stands in for two internet connections, and a client that downloads
// the way Steam does through a LAN cache stands in for Steam.

const fibre = loopbackNetwork('fibre', '127.0.0.2')
const phone = loopbackNetwork('phone', '127.0.0.3')
const FIBRE: Link = { bytesPerSec: 6 * MB, latencyMs: 20 }
const PHONE: Link = { bytesPerSec: 2 * MB, latencyMs: 60 }

async function startBoost(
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

const mbps = (bytesPerSec: number): string => `${(bytesPerSec / MB).toFixed(2)} MB/s`

test('two networks carry Steam about as fast as both together, every chunk intact', async (t) => {
  const cdn = await startMockCdn({ links: { '127.0.0.2': FIBRE, '127.0.0.3': PHONE } })
  try {
    const one = await startBoost(cdn, () => [fibre])
    const alone = await runSteamClient({ port: one.port, ids: cdn.ids, seconds: 6 })
    await one.boost.stop()

    const both = await startBoost(cdn, () => [fibre, phone])
    const together = await runSteamClient({ port: both.port, ids: cdn.ids, seconds: 8 })
    const stats = both.boost.stats()
    await both.boost.stop()

    const phoneShare = stats.networks.find((n) => n.id === 'phone')!.bytesTotal / stats.bytesTotal
    t.diagnostic(
      `fibre alone ${mbps(alone.bytesPerSec)}; fibre + phone ${mbps(together.bytesPerSec)}`
    )
    t.diagnostic(`phone carried ${(phoneShare * 100).toFixed(1)}% (its link is 25% of the total)`)
    assert.equal(alone.errors + together.errors, 0)
    assert.equal(alone.corrupt + together.corrupt, 0)
    assert.ok(alone.bytesPerSec > 0.8 * 6 * MB, mbps(alone.bytesPerSec))
    assert.ok(together.bytesPerSec > 0.8 * 8 * MB, mbps(together.bytesPerSec))
    // Clearly faster than the fibre alone. On Windows both together measure 7.1 to 7.2 MB/s
    // against 5.95 alone, so 1.2 times failed about one run in three.
    assert.ok(
      together.bytesPerSec > 1.15 * alone.bytesPerSec,
      `${mbps(together.bytesPerSec)} together, ${mbps(alone.bytesPerSec)} alone`
    )
    assert.ok(phoneShare > 0.15 && phoneShare < 0.35, `${phoneShare}`)
  } finally {
    await cdn.close()
  }
})

test('a network that drops mid-download costs Steam nothing', async (t) => {
  const cdn = await startMockCdn({ links: { '127.0.0.2': FIBRE, '127.0.0.3': PHONE } })
  const { boost, port } = await startBoost(cdn, () => [fibre, phone])
  try {
    const run = runSteamClient({ port, ids: cdn.ids, seconds: 7 })
    await sleep(2500)
    // The phone's connections are reset from here on, the ones mid-answer included.
    cdn.links.set('127.0.0.3', { ...PHONE, mode: 'reset' })
    const result = await run
    const phoneNow = boost.stats().networks.find((n) => n.id === 'phone')!
    t.diagnostic(
      `${mbps(result.bytesPerSec)} with the phone dropping out; phone resting: ${phoneNow.resting}`
    )
    assert.equal(result.errors, 0)
    assert.equal(result.corrupt, 0)
    assert.ok(result.bytesPerSec > 0.6 * 6 * MB, mbps(result.bytesPerSec))
  } finally {
    await boost.stop()
    await cdn.close()
  }
})

test('a network that stalls halfway through answers is worked around', async (t) => {
  const cdn = await startMockCdn({ links: { '127.0.0.2': FIBRE, '127.0.0.3': PHONE } })
  const { boost, port } = await startBoost(cdn, () => [fibre, phone])
  try {
    const run = runSteamClient({ port, ids: cdn.ids, seconds: 7 })
    await sleep(2000)
    cdn.links.set('127.0.0.3', { ...PHONE, mode: 'stall' })
    const result = await run
    t.diagnostic(`${mbps(result.bytesPerSec)} with the phone stalling`)
    assert.equal(result.errors, 0)
    assert.equal(result.corrupt, 0)
    assert.ok(result.bytesPerSec > 0.5 * 6 * MB, mbps(result.bytesPerSec))
  } finally {
    await boost.stop()
    await cdn.close()
  }
})

test('a network that leaves is let go of, and its requests finish over the others', async () => {
  const cdn = await startMockCdn({ links: { '127.0.0.2': FIBRE, '127.0.0.3': PHONE } })
  let networks = [fibre, phone]
  const { boost, port } = await startBoost(cdn, () => networks)
  try {
    const run = runSteamClient({ port, ids: cdn.ids, seconds: 6 })
    await sleep(2000)
    networks = [fibre]
    const result = await run
    assert.equal(result.errors, 0)
    assert.equal(result.corrupt, 0)
    assert.deepEqual(
      boost.stats().networks.map((n) => n.id),
      ['fibre']
    )
  } finally {
    await boost.stop()
    await cdn.close()
  }
})

for (const told of [true, false]) {
  test(`after a sleep, downloads carry on at once (${told ? 'the app says so' : 'a late tick says so'})`, async (t) => {
    const cdn = await startMockCdn({ links: { '127.0.0.2': FIBRE, '127.0.0.3': PHONE } })
    const relay = await startRelay(cdn.port)
    let asleep = 0
    const { boost, port } = await startBoost(cdn, () => [fibre, phone], {
      upstreamHttpPort: relay.port,
      // As in the app: a connection that says nothing more is only given up on after this long.
      stallTimeoutMs: 8000,
      now: () => performance.now() + asleep
    })
    try {
      const run = runSteamClient({ port, ids: cdn.ids, seconds: 8 })
      await sleep(3000)
      const before = boost.stats().bytesTotal
      relay.goSilent()
      if (told) boost.wake()
      else asleep = 8 * 60 * 60 * 1000
      await sleep(3000)
      const stats = boost.stats()
      const rate = (stats.bytesTotal - before) / 3
      t.diagnostic(`${mbps(rate)} over the 3 s after waking`)
      assert.ok(rate > 0.6 * 8 * MB, mbps(rate))
      assert.ok(stats.bytesTotal > before, 'what it carried before is still counted')
      assert.ok(stats.networks.every((network) => !network.resting))
      const result = await run
      assert.equal(result.errors, 0)
      assert.equal(result.corrupt, 0)
    } finally {
      await boost.stop()
      await relay.close()
      await cdn.close()
    }
  })
}

test('a network whose address changes goes on with the new one, unpunished', async () => {
  const cdn = await startMockCdn({
    links: { '127.0.0.2': FIBRE, '127.0.0.3': PHONE, '127.0.0.4': PHONE }
  })
  let networks = [fibre, phone]
  const { boost, port } = await startBoost(cdn, () => networks)
  try {
    const run = runSteamClient({ port, ids: cdn.ids, seconds: 5 })
    await sleep(2000)
    networks = [fibre, loopbackNetwork('phone', '127.0.0.4')]
    await sleep(2000)
    const now = boost.stats().networks.find((network) => network.id === 'phone')!
    assert.equal(now.resting, false, 'its own change of address is no failure of its')
    assert.ok((cdn.servedBy.get('127.0.0.4') ?? 0) > MB, 'the new address is used at once')
    assert.equal((await run).errors, 0)
  } finally {
    await boost.stop()
    await cdn.close()
  }
})

test('an address more on a network leaves what it is fetching alone', async () => {
  const server = await startScriptedServer((socket) => {
    socket.write('HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nfirst')
    setTimeout(() => socket.write('-half'), 1800)
  })
  let networks = [fibre]
  const { boost, port } = await startBoost(server, () => networks, { stallTimeoutMs: 5000 })
  try {
    const asked = steamGet(port, '/depot/731/chunk/0')
    await sleep(300)
    networks = [{ ...fibre, addresses: [...fibre.addresses, { address: '::1', family: 6 }] }]
    assert.equal((await asked).body.toString(), 'first-half')
    assert.equal(server.requests.length, 1)
  } finally {
    await boost.stop()
    await server.close()
  }
})

test('a server error over one network is retried over another', async () => {
  const cdn = await startMockCdn({
    links: { '127.0.0.2': { ...FIBRE, mode: 'error' }, '127.0.0.3': PHONE }
  })
  const { boost, port } = await startBoost(cdn, () => [fibre, phone])
  try {
    const result = await runSteamClient({ port, ids: cdn.ids, seconds: 4, connections: 8 })
    assert.equal(result.errors, 0)
    assert.equal(result.corrupt, 0)
    assert.ok(result.requests > 0)
  } finally {
    await boost.stop()
    await cdn.close()
  }
})

test("answers that aren't errors pass straight through: a 404, a range", async () => {
  const cdn = await startMockCdn({ links: {}, chunkCount: 2 })
  const { boost, port } = await startBoost(cdn, () => [fibre, phone])
  try {
    const missing = await steamGet(port, `/depot/731/chunk/${'0'.repeat(40)}`)
    assert.equal(missing.status, 404)
    const id = cdn.ids[0]
    const ranged = await steamGet(port, `/depot/731/chunk/${id}`, {
      headers: { Range: 'bytes=1048-2095' }
    })
    assert.equal(ranged.status, 206)
    assert.equal(ranged.headers['content-range'], `bytes 1048-2095/${MB}`)
    assert.ok(ranged.body.equals(cdn.chunks.get(id)!.subarray(1048, 2096)))
    assert.ok(cdn.hostsSeen.has(CDN_HOST), 'the content server is asked by its own name')
  } finally {
    await boost.stop()
    await cdn.close()
  }
})

test('an answer too big to hold whole is streamed through', async () => {
  const cdn = await startMockCdn({ links: {}, chunkCount: 1, extraChunks: [10 * MB] })
  const { boost, port } = await startBoost(cdn, () => [fibre, phone], {
    bufferLimitBytes: 4 * MB
  })
  try {
    const big = [...cdn.chunks.entries()].find(([, body]) => body.length === 10 * MB)!
    const answer = await steamGet(port, `/depot/731/chunk/${big[0]}`)
    assert.equal(answer.status, 200)
    assert.equal(createHash('sha1').update(answer.body).digest('hex'), big[0])
  } finally {
    await boost.stop()
    await cdn.close()
  }
})

test('a network named in any language carries Steam', async () => {
  const cdn = await startMockCdn({ links: {}, chunkCount: 1, extraChunks: [5 * MB] })
  try {
    // What Windows calls adapters in Chinese, Japanese, Russian and Polish.
    for (const name of ['以太网 3', 'イーサネット', 'Беспроводная сеть', 'Połączenie lokalne']) {
      const { boost, port } = await startBoost(cdn, () => [loopbackNetwork(name, '127.0.0.2')])
      try {
        for (const [id, body] of cdn.chunks) {
          const answer = await steamGet(port, `/depot/731/chunk/${id}`, {
            signal: AbortSignal.timeout(5000)
          })
          assert.equal(answer.status, 200, name)
          assert.ok(answer.body.equals(body), name)
          assert.equal(decodeURIComponent(String(answer.headers[LOOP_HEADER])), name)
        }
      } finally {
        await boost.stop()
      }
    }
  } finally {
    await cdn.close()
  }
})

test('a streamed answer that breaks halfway fails at once, whichever way it breaks', async () => {
  const slow: Link = { bytesPerSec: 2 * MB, latencyMs: 10 }
  const cdn = await startMockCdn({
    links: { '127.0.0.2': slow },
    chunkCount: 0,
    extraChunks: [9 * MB]
  })
  const [id] = cdn.chunks.keys()
  let networks = [fibre]
  const { boost, port } = await startBoost(cdn, () => networks, { bufferLimitBytes: MB })
  try {
    const breaks = [
      () => (networks = [phone]),
      () => ((networks = [fibre]), cdn.links.set('127.0.0.2', { ...slow, mode: 'reset' }))
    ]
    for (const [i, breakIt] of breaks.entries()) {
      const started = performance.now()
      const asked = steamGet(port, `/depot/731/chunk/${id}`, { signal: AbortSignal.timeout(6000) })
      setTimeout(breakIt, 1000)
      await assert.rejects(asked)
      assert.ok(performance.now() - started < 4000, 'Steam is not left waiting')
      assert.equal(boost.stats().requests.active, 0)
      assert.equal(boost.stats().requests.failed, i + 1)
      cdn.links.set('127.0.0.2', slow)
      networks = [fibre]
      boost.refreshNetworks()
    }
  } finally {
    await boost.stop()
    await cdn.close()
  }
})

test('an answer that is no answer is fetched again over another network', async () => {
  const bad: Record<string, (socket: Socket) => void> = {
    // Node reads these, but throws when asked to send them.
    'status 99': (socket) => socket.write('HTTP/1.1 099 Odd\r\nContent-Length: 0\r\n\r\n'),
    'an error page without end': (socket) => {
      socket.write('HTTP/1.1 503 Busy\r\n\r\n')
      const more = setInterval(() => socket.write('x'.repeat(20_000)), 5)
      socket.on('close', () => clearInterval(more))
    },
    'fewer bytes than promised': (socket) =>
      socket.end('HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nshort'),
    'chunks that stop': (socket) =>
      socket.end('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nshort\r\n')
  }
  for (const [what, answerBadly] of Object.entries(bad)) {
    const server = await startScriptedServer((socket) => {
      if (socket.remoteAddress?.endsWith('127.0.0.2')) answerBadly(socket)
      else socket.write('HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nwhole')
    })
    const taken = new Map<string, number>()
    const take = (id: string, bytes: number): number => {
      taken.set(id, (taken.get(id) ?? 0) + bytes)
      return 0
    }
    const { boost, port } = await startBoost(server, () => [fibre, phone], { take })
    try {
      const signal = AbortSignal.timeout(3000)
      const answer = await steamGet(port, '/depot/731/chunk/0', { signal })
      assert.equal(answer.status, 200, what)
      assert.equal(answer.body.toString(), 'whole', what)
      assert.equal(server.requests.length, 2, what)
      for (const { id, bytesTotal } of boost.stats().networks) {
        assert.equal(taken.get(id) ?? 0, bytesTotal, `${what}: all of it counts towards the cap`)
      }
    } finally {
      await boost.stop()
      await server.close()
    }
  }
})

test('an answer without a body keeps the length it names', async () => {
  const server = await startScriptedServer((socket) => {
    socket.write('HTTP/1.1 304 Not Modified\r\nETag: "a"\r\nContent-Length: 1234\r\n\r\n')
  })
  const { boost, port } = await startBoost(server, () => [fibre])
  try {
    const answer = await steamGet(port, '/depot/731/chunk/0')
    assert.equal(answer.status, 304)
    assert.equal(answer.headers['content-length'], '1234')
  } finally {
    await boost.stop()
    await server.close()
  }
})

for (const mode of ['portal', 'forbidden'] as const) {
  test(`a connection that answers for the content server costs Steam nothing (${mode})`, async (t) => {
    const cdn = await startMockCdn({
      links: { '127.0.0.2': FIBRE, '127.0.0.3': { ...PHONE, mode } }
    })
    const { boost, port } = await startBoost(cdn, () => [fibre, phone])
    try {
      const result = await runSteamClient({ port, ids: cdn.ids, seconds: 4 })
      t.diagnostic(`${result.errors + result.corrupt} of ${result.requests} answers were no good`)
      assert.equal(result.errors, 0)
      assert.equal(result.corrupt, 0)
      assert.ok(result.bytesPerSec > 0.7 * 6 * MB, mbps(result.bytesPerSec))
    } finally {
      await boost.stop()
      await cdn.close()
    }
  })
}

test('with no network left, Steam is told to look elsewhere instead of left waiting', async () => {
  let networks: NetworkInterfaceInfo[] = []
  const server = await startScriptedServer((socket) => {
    socket.write('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok')
  })
  // Ten times as fast, for a wait of 15 s.
  const now = (): number => performance.now() * 10
  const { boost, port } = await startBoost(server, () => networks, { now })
  const ask = async (): Promise<{ status: number; ms: number }> => {
    const started = performance.now()
    const signal = AbortSignal.timeout(4000)
    const { status } = await steamGet(port, '/depot/731/chunk/0', { signal })
    return { status, ms: performance.now() - started }
  }
  try {
    const first = await ask()
    assert.equal(first.status, 503)
    assert.ok(first.ms > 1000, 'one that is only reconnecting gets a moment')
    const second = await ask()
    assert.equal(second.status, 503)
    assert.ok(second.ms < 600, `${second.ms} ms`)
    networks = [fibre]
    boost.refreshNetworks()
    assert.equal((await ask()).status, 200)
  } finally {
    await boost.stop()
    await server.close()
  }
})

for (const [how, die] of Object.entries({
  reset: (socket: Socket): void => void socket.resetAndDestroy(),
  silent: (): void => {}
})) {
  test(`a request isn't lost on connections that died while they sat idle (${how})`, async () => {
    const used = new WeakSet<Socket>()
    const server = await startScriptedServer((socket) => {
      if (used.has(socket)) return die(socket)
      used.add(socket)
      setTimeout(() => socket.write('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok'), 100)
    })
    const { boost, port } = await startBoost(server, () => [fibre], { responseTimeoutMs: 500 })
    const ask = (id: number): ReturnType<typeof steamGet> =>
      steamGet(port, `/depot/731/chunk/${id}`)
    try {
      // As many as Steam asks for at once. Then it's busy writing to disk for a while.
      await Promise.all(Array.from({ length: 12 }, (_, id) => ask(id)))
      assert.equal(server.requests.length, 12)
      assert.equal((await ask(12)).status, 200)
      assert.equal(server.requests.length, 14, 'one dead connection tried, then a new one')
    } finally {
      await boost.stop()
      await server.close()
    }
  })
}

test('a port that fails while it is open is opened again', async () => {
  const server = await startScriptedServer((socket) => {
    socket.write('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok')
  })
  const { boost, port } = await startBoost(server, () => [fibre])
  // On a connection of its own, each time.
  const ask = (): ReturnType<typeof steamGet> =>
    steamGet(port, '/depot/731/chunk/0', { headers: { Connection: 'close' } })
  try {
    assert.equal((await ask()).status, 200)
    // What Node does when the OS says a connection couldn't be taken: the port is dead by then.
    const { http } = boost as unknown as { http: Server & { _handle: { close: () => void } } }
    http._handle.close()
    for (let i = 0; i < 3; i++) http.emit('error', new Error('accept EMFILE'))
    await assert.rejects(ask())
    await sleep(1300)
    assert.equal((await ask()).status, 200)
  } finally {
    await boost.stop()
    await server.close()
  }
  await assert.rejects(ask(), 'and once stopped, it stays closed')
})

test('heartbeat, loops and requests that are not for Steam', async () => {
  const cdn = await startMockCdn({ links: {}, chunkCount: 1 })
  const { boost, port } = await startBoost(cdn, () => [fibre])
  try {
    const heartbeat = await steamGet(port, '/lancache-heartbeat')
    assert.equal(heartbeat.status, 204)
    assert.equal(heartbeat.headers['x-lancache-processed-by'], 'steam-boost')
    const loop = await steamGet(port, `/depot/731/chunk/${cdn.ids[0]}`, {
      headers: { [LOOP_HEADER]: '1' }
    })
    assert.equal(loop.status, 508)
    const other = await steamGet(port, '/', {
      host: 'example.com',
      headers: { 'User-Agent': 'Mozilla/5.0' }
    })
    assert.equal(other.status, 403)
    assert.equal(boost.stats().requests.rejected, 2)
  } finally {
    await boost.stop()
    await cdn.close()
  }
})

test('the status page is for programs here that ask by address, not for web pages', async () => {
  const { boost, port } = await startBoost({ port: 1 }, () => [fibre])
  try {
    // As steam-boost-cli check asks, and a person typing it into a browser.
    for (const host of ['127.0.0.1', `127.0.0.1:${port}`, `localhost:${port}`]) {
      const answer = await steamGet(port, STATUS_PATH, { host })
      assert.equal(answer.status, 200, host)
      assert.equal(JSON.parse(answer.body.toString()).networks[0].id, 'fibre')
    }
    // A page whose own name now resolves to 127.0.0.1; the cache's name; another address.
    for (const host of ['evil.example', 'lancache.steamcontent.com', CDN_HOST, '10.1.2.3']) {
      const answer = await steamGet(port, STATUS_PATH, { host })
      assert.equal(answer.status, 403, host)
      assert.ok(!answer.body.includes('fibre'), host)
    }
  } finally {
    await boost.stop()
  }
})

test('a Host or a path that only passes for Steam content is refused, and breaks nothing', async () => {
  const server = await startScriptedServer((socket) => {
    socket.write('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok')
  })
  const { boost, port } = await startBoost(server, () => [fibre])
  try {
    const status = async (path: string, host: string, headers = {}): Promise<number> =>
      (await steamGet(port, path, { host, headers, signal: AbortSignal.timeout(3000) })).status
    const chunk = '/depot/731/chunk/0'
    // An ISP's own cache is still served.
    assert.equal(await status(chunk, 'steam.cache.isp.example'), 200)
    // Not a host name any address can be found for; 127.0.0.1, spelled otherwise; this computer.
    assert.equal(await status(chunk, 'xn--a.steamcontent.com'), 400)
    assert.equal(await status(chunk, '0x7f.1'), 400)
    assert.equal(await status(chunk, '127.0.0.1:8080'), 508)
    for (const path of ['/depot/1/../../admin', '/depot/1/%2E%2e/x', '/depot/1/..\\..\\x']) {
      assert.equal(await status(path, 'steam.cache.isp.example'), 400, path)
    }
    // A web page with a name of its own that resolves here, and Steam's user agent.
    const page = { Referer: 'http://evil.example/' }
    assert.equal(await status(chunk, 'evil.example', page), 403)
    assert.equal(server.requests.length, 1)
  } finally {
    await boost.stop()
    await server.close()
  }
})

test("a request's body isn't announced to the content server, since it isn't sent", async () => {
  const server = await startScriptedServer((socket) => {
    socket.write('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok')
  })
  const { boost, port } = await startBoost(server, () => [fibre])
  try {
    const headers = { 'Content-Length': '0', Expect: '100-continue', 'X-Kept': 'yes' }
    assert.equal((await steamGet(port, '/depot/731/chunk/0', { headers })).status, 200)
    assert.doesNotMatch(server.requests[0], /^(content-length|expect):/im)
    assert.match(server.requests[0], /^x-kept: yes$/im)
  } finally {
    await boost.stop()
    await server.close()
  }
})

test('only a request it forwards counts as Steam using the boost', async () => {
  const cdn = await startMockCdn({ links: {}, chunkCount: 1 })
  const { boost, port } = await startBoost(cdn, () => [fibre])
  try {
    // A prefill tool's heartbeat, `steam-boost-cli check` reading the status, a refused request.
    await steamGet(port, '/lancache-heartbeat')
    assert.equal((await steamGet(port, STATUS_PATH, { host: '127.0.0.1' })).status, 200)
    await steamGet(port, '/', { host: 'example.com', headers: { 'User-Agent': 'Mozilla/5.0' } })
    assert.equal(boost.stats().lastRequestAt, null)
    const before = Date.now()
    assert.equal((await steamGet(port, `/depot/731/chunk/${cdn.ids[0]}`)).status, 200)
    assert.ok((boost.stats().lastRequestAt ?? 0) >= before)
  } finally {
    await boost.stop()
    await cdn.close()
  }
})

test('Steam giving up on a request stops it being fetched', async () => {
  const slow: Link = { bytesPerSec: 0.25 * MB, latencyMs: 20 }
  const cdn = await startMockCdn({ links: { '127.0.0.2': slow, '127.0.0.3': slow }, chunkCount: 1 })
  const { boost, port } = await startBoost(cdn, () => [fibre, phone])
  try {
    const controller = new AbortController()
    const asked = steamGet(port, `/depot/731/chunk/${cdn.ids[0]}`, { signal: controller.signal })
    await sleep(400)
    assert.equal(boost.stats().requests.active, 1)
    controller.abort()
    await asked.catch(() => {})
    await sleep(300)
    const stats = boost.stats()
    assert.equal(stats.requests.active, 0)
    assert.equal(
      stats.networks.reduce((sum, n) => sum + n.inflight, 0),
      0
    )
  } finally {
    await boost.stop()
    await cdn.close()
  }
})

function selfSignedCert(t: TestContext): { key: string; cert: string } | null {
  const dir = mkdtempSync(join(tmpdir(), 'steam-boost-tls-'))
  try {
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-days',
        '1',
        '-keyout',
        join(dir, 'key.pem'),
        '-out',
        join(dir, 'cert.pem'),
        '-subj',
        `/CN=${CDN_HOST}`,
        '-addext',
        `subjectAltName=DNS:${CDN_HOST}`
      ],
      { stdio: 'ignore' }
    )
    return {
      key: readFileSync(join(dir, 'key.pem'), 'utf8'),
      cert: readFileSync(join(dir, 'cert.pem'), 'utf8')
    }
  } catch {
    t.skip('openssl is needed to make a certificate')
    return null
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('HTTPS to the cache is passed through to the server it names, over one of the networks', async (t) => {
  const tls = selfSignedCert(t)
  if (!tls) return
  const cdn = await startMockCdn({
    links: { '127.0.0.2': FIBRE, '127.0.0.3': PHONE },
    chunkCount: 4,
    tls
  })
  const { boost, tlsPort } = await startBoost(cdn, () => [fibre, phone], { tlsPort: 0 })
  try {
    const fetchOverTls = (id: string): Promise<Buffer> =>
      new Promise((resolve, reject) => {
        const req = httpsRequest(
          {
            host: '127.0.0.1',
            port: tlsPort!,
            path: `/depot/731/chunk/${id}`,
            servername: CDN_HOST,
            ca: tls.cert,
            agent: false,
            headers: { Host: CDN_HOST, 'User-Agent': STEAM_USER_AGENT }
          },
          (res) => {
            const parts: Buffer[] = []
            res.on('data', (part: Buffer) => parts.push(part))
            res.on('end', () => resolve(Buffer.concat(parts)))
          }
        )
        req.on('error', reject)
        req.end()
      })
    assert.equal(boost.stats().lastRequestAt, null)
    const bodies = await Promise.all(cdn.ids.map(fetchOverTls))
    bodies.forEach((body, i) => {
      assert.equal(createHash('sha1').update(body).digest('hex'), cdn.ids[i])
    })
    const stats = boost.stats()
    assert.ok(stats.lastRequestAt !== null, 'a connection passed through is Steam using it')
    const carried = stats.networks.filter((n) => n.bytesTotal > 0).map((n) => n.id)
    t.diagnostic(`HTTPS connections went over: ${carried.join(', ')}`)
    assert.ok(stats.bytesTotal >= 4 * MB)
    assert.equal(carried.length, 2, 'four connections are spread over both networks')
  } finally {
    await boost.stop()
    await cdn.close()
  }
})

test("a request its network's speed limit holds back is neither raced nor given up on", async () => {
  const half = Buffer.alloc(MB / 2, 'x')
  const server = await startScriptedServer((socket) => {
    socket.write(`HTTP/1.1 200 OK\r\nContent-Length: ${MB}\r\n\r\n`)
    socket.write(half)
    // Long enough for the fibre to have a speed of its own, which a race would count on.
    setTimeout(() => socket.write(half), 700)
  })
  let waited = false
  const { boost, port } = await startBoost(server, () => [fibre, phone], {
    // Longer than a network may be silent, and than a request runs before it's raced.
    take: (id) => (id === 'phone' && !waited ? ((waited = true), 3500) : 0)
  })
  try {
    const chunk = '/depot/731/chunk/0'
    const answers = await Promise.all([steamGet(port, chunk), steamGet(port, chunk)])
    for (const answer of answers) assert.equal(answer.body.length, MB)
    assert.equal(server.requests.length, 2, 'nothing was fetched twice')
  } finally {
    await boost.stop()
    await server.close()
  }
})

/** A server that sends `bytes` to whoever connects, as fast as they're read, then hangs up. */
async function startSender(
  bytes: number,
  host = '127.0.0.1'
): Promise<{ port: number; sent: () => number; close: () => Promise<void> }> {
  const sockets = new Set<Socket>()
  const server = createServer((socket) => {
    sockets.add(socket)
    socket.on('error', () => {})
    socket.once('data', async () => {
      const piece = Buffer.alloc(64 * 1024, 1)
      for (let left = bytes; left > 0 && !socket.destroyed; left -= piece.length) {
        if (!socket.write(piece.subarray(0, left))) await once(socket, 'drain').catch(() => {})
      }
      socket.end()
    })
  })
  server.listen(0, host)
  await once(server, 'listening')
  const total = (of: (socket: Socket) => number): number =>
    [...sockets].reduce((sum, socket) => sum + of(socket), 0)
  return {
    port: (server.address() as AddressInfo).port,
    sent: () => total((socket) => socket.bytesWritten - socket.writableLength),
    close: async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
}

/** Connects the way a Steam that talks HTTPS to its cache does, and counts what comes back. */
async function openTls(
  port: number,
  name = CDN_HOST
): Promise<{ socket: Socket; received: () => number }> {
  const socket = connect(port, '127.0.0.1')
  let received = 0
  socket.on('error', () => {})
  socket.on('data', (chunk: Buffer) => (received += chunk.length))
  await once(socket, 'connect')
  // In two pieces, as a network may deliver it.
  const hello = clientHello(name)
  socket.write(hello.subarray(0, 20))
  await sleep(20)
  socket.write(hello.subarray(20))
  return { socket, received: () => received }
}

test('HTTPS is read no faster than Steam takes it, with a speed limit too', async (t) => {
  const size = 64 * MB
  const sender = await startSender(size)
  let limited = true
  const { boost, tlsPort } = await startBoost({ port: 1, tlsPort: sender.port }, () => [fibre], {
    tlsPort: 0,
    take: () => (limited ? 1 : 0)
  })
  try {
    const { socket, received } = await openTls(tlsPort!)
    socket.pause()
    // Once every buffer on the way is full, nothing more is taken in.
    await sleep(1500)
    const before = sender.sent()
    await sleep(1500)
    const more = sender.sent() - before
    t.diagnostic(`${(more / MB).toFixed(1)} MB more taken in while Steam read nothing`)
    assert.ok(more < MB, `${more} bytes`)
    limited = false
    socket.resume()
    await once(socket, 'close')
    assert.equal(received(), size)
  } finally {
    await boost.stop()
    await sender.close()
  }
})

test('a network that leaves takes its HTTPS connections with it', async () => {
  const sender = await startSender(1024 * MB)
  let networks = [fibre]
  const { boost, tlsPort } = await startBoost(
    { port: 1, tlsPort: sender.port },
    () => networks,
    // Slow enough to be going for long.
    { tlsPort: 0, take: () => 20 }
  )
  try {
    const { socket, received } = await openTls(tlsPort!)
    await sleep(500)
    assert.ok(received() > 0)
    networks = [phone]
    await Promise.race([once(socket, 'close'), sleep(2000)])
    assert.ok(socket.destroyed, 'a network at its data cap must not carry on')
    const again = await openTls(tlsPort!)
    await sleep(300)
    assert.ok(again.received() > 0, 'Steam connects again, over another network')
    assert.equal(boost.stats().networks.find((network) => network.id === 'phone')?.tunnels, 1)
  } finally {
    await boost.stop()
    await sender.close()
  }
})

test("HTTPS goes over another network when one can't connect", async () => {
  const sender = await startSender(MB)
  // An address this computer doesn't have, as one just after its network went is: nothing connects.
  const dead = loopbackNetwork('dead', '203.0.113.5')
  const { boost, tlsPort } = await startBoost(
    { port: 1, tlsPort: sender.port },
    () => [dead, fibre],
    { tlsPort: 0 }
  )
  try {
    for (let i = 0; i < 4; i++) {
      const { socket, received } = await openTls(tlsPort!)
      if (!socket.destroyed) await once(socket, 'close')
      assert.equal(received(), MB, `connection ${i + 1}`)
    }
    assert.deepEqual(
      boost.stats().networks.map((network) => network.tunnels),
      [0, 0]
    )
  } finally {
    await boost.stop()
    await sender.close()
  }
})

test('the end of an HTTPS answer reaches a slow reader after its server has hung up', async () => {
  for (const size of [4 * MB + 1000, 3 * MB + 70_000, MB + 1]) {
    const sender = await startSender(size)
    const { boost, tlsPort } = await startBoost({ port: 1, tlsPort: sender.port }, () => [fibre], {
      tlsPort: 0
    })
    try {
      const { socket, received } = await openTls(tlsPort!)
      for (let i = 0; i < 12 && !socket.destroyed; i++) {
        socket.pause()
        await sleep(60)
        socket.resume()
        await sleep(1)
      }
      if (!socket.destroyed) await once(socket, 'close')
      assert.equal(received(), size)
    } finally {
      await boost.stop()
      await sender.close()
    }
  }
})

test('an HTTPS connection that names the cache itself is refused, not passed on to itself', async () => {
  // A port it can be told of before it listens there.
  const taken = createServer().listen(0, '127.0.0.1')
  await once(taken, 'listening')
  const own = (taken.address() as AddressInfo).port
  await new Promise<void>((resolve) => taken.close(() => resolve()))
  const { boost } = await startBoost({ port: 1, tlsPort: own }, () => [fibre], { tlsPort: own })
  try {
    const { socket } = await openTls(own, 'lancache.steamcontent.com')
    if (!socket.destroyed) await Promise.race([once(socket, 'close'), sleep(300)])
    const { networks, requests } = boost.stats()
    assert.equal(networks[0].tunnels, 0, 'each would open the next')
    assert.equal(requests.rejected, 1)
  } finally {
    await boost.stop()
  }
})

test('through faults of every kind no answer is wrong, and everything settles after them', async (t) => {
  // The same faults each time: a failure can be looked into.
  let seed = 7
  const random = (): number => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32
  const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)]

  const all = [fibre, phone, loopbackNetwork('third', '127.0.0.4')]
  const links = {
    '127.0.0.2': { bytesPerSec: 12 * MB, latencyMs: 8 },
    '127.0.0.3': { bytesPerSec: 5 * MB, latencyMs: 40 },
    '127.0.0.4': { bytesPerSec: 3 * MB, latencyMs: 60 }
  }
  const cdn = await startMockCdn({ links: { ...links }, chunkCount: 12, extraChunks: [3 * MB] })
  const sender = await startSender(1024 * MB)
  const ids = [...cdn.chunks.keys()]
  const handles = (): number =>
    process.getActiveResourcesInfo().filter((kind) => /TCP|Timeout/.test(kind)).length
  const before = handles()

  let networks = all
  let faults = true
  const { boost, port, tlsPort } = await startBoost(
    { port: cdn.port, tlsPort: sender.port },
    () => networks,
    {
      tlsPort: 0,
      bufferLimitBytes: 2 * MB,
      stallTimeoutMs: 500,
      responseTimeoutMs: 800,
      // A speed limit on one of them, as it's met: now and then.
      take: (id) => (faults && id === 'phone' && random() < 0.3 ? 40 * random() : 0)
    }
  )
  const answers = { whole: 0, refused: 0, cut: 0, wrong: 0 }
  const ask = async (signal?: AbortSignal): Promise<void> => {
    const id = pick(ids)
    const answer = await steamGet(port, `/depot/731/chunk/${id}`, { signal }).catch(() => null)
    const isPage = /html/.test(answer?.headers['content-type'] ?? '')
    if (!answer) answers.cut++
    else if (answer.status !== 200 || isPage) answers.refused++
    else if (answer.body.equals(cdn.chunks.get(id)!)) answers.whole++
    else answers.wrong++
  }
  try {
    const steam = Array.from({ length: 16 }, async () => {
      // Now and then Steam gives up halfway.
      while (faults)
        await ask(random() < 0.1 ? AbortSignal.timeout(Math.round(600 * random())) : undefined)
    })
    const https = (async () => {
      while (faults) {
        const { socket } = await openTls(tlsPort!)
        await sleep(400 * random())
        socket.destroy()
      }
    })()
    const good = Array.from({ length: 6 }, () => 'ok' as const)
    const modes = [...good, 'reset', 'stall', 'error', 'forbidden', 'portal'] as const
    for (let i = 0; i < 24; i++) {
      await sleep(50 + 300 * random())
      const [ip, link] = pick(Object.entries(links))
      if (i % 4 === 1) networks = all.filter(() => random() < 0.7)
      else if (i % 8 === 3) boost.wake()
      else cdn.links.set(ip, { ...link, mode: pick(modes) })
      if (i % 2 === 1) boost.refreshNetworks()
    }
    faults = false
    networks = all
    for (const [ip, link] of Object.entries(links)) cdn.links.set(ip, link)
    boost.refreshNetworks()
    await Promise.all([...steam, https])
    t.diagnostic(JSON.stringify(answers))
    assert.equal(answers.wrong, 0)
    assert.ok(answers.whole > 10, `${answers.whole} whole answers`)

    await sleep(300)
    const { networks: after, requests } = boost.stats()
    assert.deepEqual([requests.active, requests.waiting], [0, 0])
    assert.deepEqual(
      after.map((network) => [network.inflight, network.tunnels]),
      all.map(() => [0, 0])
    )
    const { whole } = answers
    await Promise.all(Array.from({ length: 24 }, () => ask()))
    assert.equal(answers.whole - whole, 24, 'and what is asked for next arrives')
  } finally {
    await boost.stop()
    await cdn.close()
    await sender.close()
  }
  await sleep(300)
  assert.ok(handles() <= before, `${handles()} sockets and timers, ${before} before`)
})
