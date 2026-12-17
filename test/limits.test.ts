import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { Agent, request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import type { AppSettings, NetworkView } from '../src/shared/boost'
import { BoostController } from '../src/main/boostController'
import { DEFAULT_SETTINGS, withNetwork } from '../src/main/settings'
import { SpeedLimits } from '../src/main/speedLimits'
import { UsageBook } from '../src/main/usage'
import { STEAM_USER_AGENT } from '../src/main/steam/steamHosts'
import { CDN_HOST, loopbackNetwork, MB, runSteamClient, startMockCdn } from './fixtures'

// What a connection may carry: so much a day, so much a month, so much a second.

const fibre = loopbackNetwork('fibre', '127.0.0.2')
const phone = { ...loopbackNetwork('phone', '127.0.0.3'), kind: 'usb' as const }

function controllerFor(
  cdnPort: number,
  settings: { current: AppSettings },
  usage = new UsageBook(null),
  networks = [fibre, phone]
): BoostController {
  return new BoostController({
    settings: () => settings.current,
    usage,
    networks: () => networks,
    onChange: () => undefined,
    log: () => undefined,
    defaultRoutes: async () => null,
    connectionDetails: async () => new Map(),
    keepsOneConnection: async () => null,
    steamRunning: async () => false,
    steamDir: async () => null,
    resolveTrigger: async () => null,
    readHosts: async () => '',
    editHosts: async () => undefined,
    engine: {
      httpPort: 0,
      tlsPort: null,
      upstreamHttpPort: cdnPort,
      resolveHost: async () => [{ address: '127.0.0.1', family: 4 }],
      stallTimeoutMs: 1500
    }
  })
}

const portOf = (controller: BoostController): number =>
  Number(controller.listening()!.http!.split(':').pop())
const viewOf = (controller: BoostController, id: string): NetworkView =>
  controller.current.networks.find((network) => network.id === id)!
const within = (value: number, of: number, share = 0.05): boolean =>
  Math.abs(value - of) <= of * share

// --- Speed limits -------------------------------------------------------------------------------

/** Connections reading as fast as they're let, by a clock of their own, with timers as late as
 * Windows' can be. */
class Readers {
  now = 0
  private readonly ready: number[]

  constructor(
    private readonly limits: SpeedLimits,
    connections: number,
    private readonly piece = 64 * 1024
  ) {
    this.ready = Array.from({ length: connections }, () => 0)
  }

  /** Reads for `ms`, held to `limit`. Bytes a second over all of it, and over each second. */
  read(ms: number, limit: number | undefined): { rate: number; seconds: number[] } {
    const from = this.now
    const seconds = Array.from({ length: ms / 1000 }, () => 0)
    for (; this.now < from + ms; this.now++) {
      for (let each = 0; each < this.ready.length; each++) {
        if (this.ready[each] > this.now) continue
        seconds[Math.floor((this.now - from) / 1000)] += this.piece
        const wait = this.limits.take('phone', this.piece, limit)
        // A millisecond to read a piece, or the first tick of a 15.6 ms timer after the wait.
        const late = Math.ceil((this.now + Math.max(wait, 1)) / 15.6) * 15.6
        this.ready[each] = wait > 0 ? late : this.now + 1
      }
    }
    return { rate: seconds.reduce((sum, bytes) => sum + bytes, 0) / seconds.length, seconds }
  }
}

function readers(connections: number): { limits: SpeedLimits; reading: Readers } {
  const limits: SpeedLimits = new SpeedLimits(() => reading.now)
  const reading = new Readers(limits, connections)
  return { limits, reading }
}

test('a network keeps to its speed limit, however many connections share it', () => {
  for (const limit of [MB / 4, MB, 5 * MB, 50 * MB]) {
    for (const connections of [2, 8, 24]) {
      const { reading } = readers(connections)
      // Each brings its first piece at once: nothing knows of them before.
      reading.read(10_000, limit)
      const { rate, seconds } = reading.read(10_000, limit)
      const what = `${limit / MB} MB/s over ${connections} connections`
      assert.ok(within(rate, limit, 0.02), `${what}: ${rate / MB} MB/s`)
      // Smooth, to within a few pieces a second.
      for (const second of seconds) {
        assert.ok(
          Math.abs(second - limit) <= Math.max(limit * 0.05, 3 * 64 * 1024),
          `${what}: ${second / MB} MB in a second`
        )
      }
    }
  }
})

test('a limit that changes counts at once, and one that goes leaves no debt behind', () => {
  const { limits, reading } = readers(8)
  const settled = (limit: number | undefined): number => {
    reading.read(1000, limit)
    return reading.read(5000, limit).rate
  }
  for (const limit of [2 * MB, 10 * MB, MB, 50 * MB, 3 * MB]) {
    const rate = settled(limit)
    assert.ok(within(rate, limit), `${limit / MB} MB/s: ${rate / MB}`)
  }
  assert.ok(settled(undefined) > 400 * MB, 'no limit')
  assert.equal(limits.take('phone', 5 * MB, undefined), 0)
  assert.ok(limits.take('phone', 1024, MB) <= 1, 'nothing owed from before')
  // After hours of nothing, as after a sleep, it goes on at its limit, without hours to make up for.
  reading.now += 5 * 60 * 60 * 1000
  assert.ok(reading.read(2000, MB).rate < 1.3 * MB)
  // Each network has its own.
  assert.ok(limits.take('fibre', 1024, MB) <= 1)
})

test('a limit holds over the real engine, at 1 MB/s and at 50 MB/s, and changes live', async (t) => {
  const cdn = await startMockCdn({
    links: { '127.0.0.3': { bytesPerSec: 2000 * MB, latencyMs: 2 } }
  })
  const settings = { current: withNetwork(DEFAULT_SETTINGS, 'phone', { limitBytesPerSec: MB }) }
  const usage = new UsageBook(null)
  const controller = controllerFor(cdn.port, settings, usage, [phone])
  /** What the phone brings in a second, once it has settled at its limit. */
  const speed = async (): Promise<number> => {
    await sleep(700)
    const before = { bytes: usage.usedToday('phone'), at: performance.now() }
    await sleep(2500)
    return (usage.usedToday('phone') - before.bytes) / ((performance.now() - before.at) / 1000)
  }
  try {
    await controller.start()
    const client = runSteamClient({
      port: portOf(controller),
      ids: cdn.ids,
      seconds: 10,
      connections: 16
    })
    const slow = await speed()
    settings.current = withNetwork(settings.current, 'phone', { limitBytesPerSec: 50 * MB })
    const fast = await speed()
    settings.current = withNetwork(settings.current, 'phone', { limitBytesPerSec: null })
    const free = await speed()
    const result = await client
    t.diagnostic(
      `limited to 1 MB/s: ${(slow / MB).toFixed(2)}; to 50 MB/s: ${(fast / MB).toFixed(1)}; not limited: ${(free / MB).toFixed(0)} MB/s`
    )
    // Over it never; under it by more than a little only on a computer too busy to keep up.
    for (const [speed, limit] of [
      [slow, MB],
      [fast, 50 * MB]
    ]) {
      assert.ok(speed < 1.05 * limit && speed > 0.8 * limit, `${speed / MB} of ${limit / MB} MB/s`)
    }
    assert.ok(free > 55 * MB, `${free / MB} MB/s without a limit`)
    assert.equal(result.errors, 0)
    assert.equal(result.corrupt, 0)
  } finally {
    await controller.stop()
    await cdn.close()
  }
})

// --- Caps ---------------------------------------------------------------------------------------

test('a network that uses its monthly cap is let go of, and still is after a restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'steam-boost-month-'))
  const path = join(dir, 'usage.json')
  const cdn = await startMockCdn({
    links: {
      '127.0.0.2': { bytesPerSec: 8 * MB, latencyMs: 5 },
      '127.0.0.3': { bytesPerSec: 8 * MB, latencyMs: 5 }
    }
  })
  // Ten megabytes went on another day of this month, so only three are left of it.
  const yesterday = new Date(2026, 11, 16, 12)
  let now = yesterday
  const before = new UsageBook(path, () => now)
  before.add('phone', 10 * MB)
  await before.save()
  now = new Date(2026, 11, 17, 12)
  const settings = {
    current: withNetwork(DEFAULT_SETTINGS, 'phone', {
      dailyCapBytes: 100 * MB,
      monthlyCapBytes: 13 * MB,
      monthStartDay: 10
    })
  }
  let usage = await UsageBook.load(path, () => now)
  let controller = controllerFor(cdn.port, settings, usage)
  const events: unknown[] = []
  ;(controller as unknown as { deps: { onEvent: (event: unknown) => void } }).deps.onEvent = (
    event
  ) => events.push(event)
  try {
    await controller.start()
    assert.equal(viewOf(controller, 'phone').role, 'active')
    assert.equal(viewOf(controller, 'phone').usedThisMonthBytes, 10 * MB)
    assert.equal(viewOf(controller, 'phone').cappedBy, null)
    const result = await runSteamClient({ port: portOf(controller), ids: cdn.ids, seconds: 2 })
    await sleep(50)
    assert.equal(result.errors, 0)
    const used = usage.usedThisMonth('phone', 10)
    assert.ok(used >= 13 * MB && used < 16 * MB, `${used / MB} MB this month`)
    const { role, cappedBy, usedThisMonthBytes, usedTodayBytes } = viewOf(controller, 'phone')
    assert.deepEqual([role, cappedBy], ['capped', 'month'])
    assert.equal(usedThisMonthBytes, used)
    assert.equal(usedTodayBytes, used - 10 * MB)
    assert.deepEqual(events, [
      { kind: 'cap-reached', label: 'Phone or USB adapter', cappedBy: 'month' }
    ])
    await usage.save()
    await controller.stop()

    usage = await UsageBook.load(path, () => now)
    controller = controllerFor(cdn.port, settings, usage)
    await controller.start()
    const restarted = viewOf(controller, 'phone')
    assert.deepEqual([restarted.role, restarted.cappedBy], ['capped', 'month'])
    assert.equal(restarted.usedThisMonthBytes, used)
    assert.equal(restarted.monthStartDay, 10)

    // Its month started on the 17th after all: what went before that is another month's.
    settings.current = withNetwork(settings.current, 'phone', { monthStartDay: 17 })
    await controller.refreshNetworks()
    assert.equal(viewOf(controller, 'phone').role, 'active')
    assert.equal(viewOf(controller, 'phone').usedThisMonthBytes, used - 10 * MB)
  } finally {
    await controller.stop()
    await cdn.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the view says which cap stopped a network, and only when one did', async () => {
  const usage = new UsageBook(null)
  usage.add('phone', 5 * MB)
  const settings = { current: DEFAULT_SETTINGS }
  const controller = controllerFor(0, settings, usage)
  const capped = async (patch: Parameters<typeof withNetwork>[2]): Promise<unknown[]> => {
    settings.current = withNetwork(settings.current, 'phone', patch)
    await controller.refresh()
    const { role, cappedBy } = viewOf(controller, 'phone')
    return [role, cappedBy]
  }
  assert.deepEqual(await capped({}), ['active', null])
  assert.deepEqual(await capped({ dailyCapBytes: 5 * MB }), ['capped', 'day'])
  assert.deepEqual(await capped({ monthlyCapBytes: 6 * MB }), ['capped', 'day'])
  // Both: the month's, which tomorrow doesn't change.
  assert.deepEqual(await capped({ monthlyCapBytes: 5 * MB }), ['capped', 'month'])
  assert.deepEqual(await capped({ enabled: false }), ['off', null])
  assert.deepEqual(await capped({ enabled: true, dailyCapBytes: null }), ['capped', 'month'])
  assert.deepEqual(await capped({ monthlyCapBytes: 5 * MB + 1 }), ['active', null])
  assert.equal(viewOf(controller, 'phone').limitBytesPerSec, null)
  await capped({ limitBytesPerSec: 3 * MB })
  assert.equal(viewOf(controller, 'phone').limitBytesPerSec, 3 * MB)
})

test('on a limited network, Steam gets each piece as it comes, not all of them at the end', async () => {
  const cdn = await startMockCdn({
    links: { '127.0.0.3': { bytesPerSec: 2000 * MB, latencyMs: 2 } }
  })
  // The slowest limit there is (1 is raised to it), and Steam asking for eight pieces at once.
  const settings = { current: withNetwork(DEFAULT_SETTINGS, 'phone', { limitBytesPerSec: 1 }) }
  const controller = controllerFor(cdn.port, settings, new UsageBook(null), [phone])
  const agent = new Agent({ keepAlive: true, maxSockets: 8 })
  try {
    await controller.start()
    const port = portOf(controller)
    const start = performance.now()
    /** When the answer to one of Steam's requests starts. */
    const answered = (id: string): Promise<number> =>
      new Promise((resolve, reject) => {
        const req = request(
          {
            host: '127.0.0.1',
            port,
            path: `/depot/731/chunk/${id}`,
            agent,
            headers: { Host: CDN_HOST, 'User-Agent': STEAM_USER_AGENT }
          },
          (res) => {
            resolve(performance.now() - start)
            res.destroy()
          }
        )
        req.on('error', reject)
        req.end()
      })
    const started = await Promise.all(cdn.ids.slice(0, 8).map(answered))
    // Held whole, each would start after about 30 s, all at once.
    for (const ms of started) assert.ok(ms < 3000, `an answer started after ${Math.round(ms)} ms`)
  } finally {
    agent.destroy()
    await controller.stop()
    await cdn.close()
  }
})
