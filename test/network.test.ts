import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import type { NetworkInterfaceInfo } from '../src/shared/network'
import { NetworkResolver } from '../src/main/network/resolver'
import { LastRoutes, type RemoteAddress } from '../src/main/network/routes'
import { SteamBoost } from '../src/main/steam/steamBoost'
import { loopbackNetwork, startMockDns, startScriptedServer, steamGet } from './fixtures'

// How a connection finds and reaches content servers: its own DNS servers, and the routes to what
// they name.

const HOST = 'cache1-test.steamcontent.com'
const v4 = (...addresses: string[]): RemoteAddress[] =>
  addresses.map((address) => ({ address, family: 4 }))

function phoneWith(...dnsServers: string[]): NetworkInterfaceInfo {
  return { ...loopbackNetwork('phone', '127.0.0.3'), dnsServers }
}

async function timed<T>(work: Promise<T>): Promise<{ value: T; ms: number }> {
  const started = performance.now()
  return { value: await work, ms: performance.now() - started }
}

test("a connection asks its own DNS servers, over itself, and has the OS's answer as spares", async () => {
  const dns = await startMockDns(() => ['10.9.9.1'])
  let lookups = 0
  const resolver = new NetworkResolver(
    () => phoneWith(dns.server),
    async () => {
      lookups++
      return v4('203.0.113.7', '10.9.9.1')
    }
  )
  try {
    // A download opens dozens of connections to one server at once: one question for them all.
    const all = await Promise.all(Array.from({ length: 24 }, () => resolver.resolve(HOST)))
    for (const found of all) assert.deepEqual(found, v4('10.9.9.1', '203.0.113.7'))
    await resolver.resolve(HOST)
    assert.deepEqual(dns.asked, [{ name: HOST, from: '127.0.0.3' }])
    assert.equal(lookups, 1)
    // Once nothing it named can be reached, the next connection asks again.
    resolver.forget(HOST)
    await resolver.resolve(HOST)
    assert.equal(dns.asked.length, 2)
  } finally {
    resolver.clear()
    await dns.close()
  }
})

test("DNS servers that say nothing cost one short wait, then only the OS's lookup is used", async (t) => {
  const dns = await startMockDns(() => 'silence')
  const resolver = new NetworkResolver(
    () => phoneWith(dns.server),
    async () => v4('203.0.113.7')
  )
  try {
    const first = await timed(resolver.resolve(HOST))
    assert.deepEqual(first.value, v4('203.0.113.7'))
    assert.ok(first.ms < 600, `${first.ms} ms`)
    const again = await timed(resolver.resolve(HOST))
    assert.ok(again.ms < 50, `${again.ms} ms: kept`)
    await sleep(4500)
    const asked = dns.asked.length
    const other = await timed(resolver.resolve('cache2-test.steamcontent.com'))
    t.diagnostic(`first ${first.ms.toFixed(0)} ms, another name later ${other.ms.toFixed(0)} ms`)
    assert.ok(other.ms < 50, `${other.ms} ms`)
    assert.equal(dns.asked.length, asked, 'not asked again')
  } finally {
    resolver.clear()
    await dns.close()
  }
})

test('whichever of the two lookups has an answer is enough', async () => {
  const none = await startMockDns(() => [])
  const some = await startMockDns(() => ['10.9.9.1'])
  const slow = await startMockDns(() => ['10.9.9.1'], { delayMs: 500 })
  const os = async (): Promise<RemoteAddress[]> => v4('203.0.113.7')
  const failing = async (): Promise<RemoteAddress[]> => {
    throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' })
  }
  try {
    const ask = (dns: string, lookup: typeof os): Promise<RemoteAddress[]> =>
      new NetworkResolver(() => phoneWith(dns), lookup).resolve(HOST)
    assert.deepEqual(await ask(none.server, os), v4('203.0.113.7'))
    assert.deepEqual(await ask(some.server, failing), v4('10.9.9.1'))
    await assert.rejects(ask(none.server, failing), /ENOTFOUND/)
    // An answer that comes too late for the first connection is there for the next.
    const late = new NetworkResolver(() => phoneWith(slow.server), os)
    const first = await timed(late.resolve(HOST))
    assert.deepEqual(first.value, v4('203.0.113.7'))
    assert.ok(first.ms < 450, `${first.ms} ms`)
    await sleep(400)
    assert.deepEqual(await late.resolve(HOST), v4('10.9.9.1', '203.0.113.7'))
  } finally {
    await Promise.all([none.close(), some.close(), slow.close()])
  }
})

test("a connection with other DNS servers asks those, and one with none uses the OS's lookup", async () => {
  const one = await startMockDns(() => ['10.9.9.1'])
  const two = await startMockDns(() => ['10.9.9.2'])
  let info = phoneWith(one.server)
  const resolver = new NetworkResolver(
    () => info,
    async () => v4('203.0.113.7')
  )
  try {
    assert.equal((await resolver.resolve(HOST))[0].address, '10.9.9.1')
    info = phoneWith(two.server)
    assert.equal((await resolver.resolve(HOST))[0].address, '10.9.9.2')
    // Not an IPv4 address: an IPv6 server, a name, an empty string.
    info = phoneWith('fe80::1', 'dns.example', '')
    assert.deepEqual(await resolver.resolve(HOST), v4('203.0.113.7'))
    info = { ...info, dnsServers: undefined }
    assert.deepEqual(await resolver.resolve(HOST), v4('203.0.113.7'))
  } finally {
    resolver.clear()
    await Promise.all([one.close(), two.close()])
  }
})

test('a content server only the home line can reach is found over the phone by its own DNS', async () => {
  const ok = 'HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nchunk'
  // For the phone's provider the name is this server; the OS says it's one that isn't there.
  const server = await startScriptedServer((socket) => socket.write(ok), {
    host: '127.0.0.9',
    port: 0
  })
  const dns = await startMockDns(() => ['127.0.0.9'])
  const boost = new SteamBoost({
    address: '127.0.0.1',
    httpPort: 0,
    tlsPort: null,
    networks: () => [phoneWith(dns.server)],
    upstreamHttpPort: server.port,
    resolveHost: async () => v4('127.0.0.77')
  })
  try {
    await boost.start()
    const port = Number(boost.listening().http!.split(':').pop())
    const answer = await steamGet(port, '/depot/731/chunk/0')
    assert.equal(answer.status, 200)
    assert.equal(answer.body.toString(), 'chunk')
  } finally {
    await boost.stop()
    await dns.close()
    await server.close()
  }
})

test('the route that last worked goes first while DNS says the same, and few are kept', () => {
  const route = (remoteAddress: string) => ({
    device: 'lo',
    localAddress: '127.0.0.3',
    remoteAddress,
    family: 4 as const
  })
  const [a, b, c] = [route('10.0.0.1'), route('10.0.0.2'), route('10.0.0.3')]
  const last = new LastRoutes(100)
  last.worked(HOST, b, [a, b])
  assert.ok(last.preferred(HOST, [b, a])?.includes('10.0.0.2'), 'in any order')
  assert.equal(last.preferred(HOST, [a, b, c]), undefined, 'another answer starts afresh')
  last.failed(HOST, a)
  assert.ok(last.preferred(HOST, [a, b]))
  last.failed(HOST, b)
  assert.equal(last.preferred(HOST, [a, b]), undefined)
  for (let i = 0; i < 1000; i++) last.worked(`cache${i}`, a, [a])
  assert.equal(last.size, 100)
})
