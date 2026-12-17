import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { HISTORY_SECONDS, type AppSettings } from '../src/shared/boost'
import type { NetworkInterfaceInfo } from '../src/shared/network'
import { BoostController, type BoostControllerDeps } from '../src/main/boostController'
import type { ConnectionDetails } from '../src/main/network/details'
import { DEFAULT_SETTINGS } from '../src/main/settings'
import { UsageBook } from '../src/main/usage'
import {
  CDN_HOST,
  loopbackNetwork,
  MB,
  runSteamClient,
  startMockCdn,
  startMockDns,
  steamGet
} from './fixtures'

// What the controller knows besides running the engine: the speeds of the last minute, and what each
// connection goes out through.

const fibre = loopbackNetwork('fibre', '127.0.0.2')
const phone: NetworkInterfaceInfo = {
  ...loopbackNetwork('phone', '127.0.0.3'),
  kind: 'usb',
  description: 'Remote NDIS based Internet Sharing Device'
}

/** A controller with nothing of this computer in it: no hosts file, no Steam, no programs run. */
function controllerWith(
  deps: Partial<BoostControllerDeps> & {
    settings?: () => AppSettings
    networks?: () => NetworkInterfaceInfo[]
  } = {},
  cdnPort = 0
): BoostController {
  return new BoostController({
    settings: () => DEFAULT_SETTINGS,
    usage: new UsageBook(null),
    networks: () => [fibre, phone],
    onChange: () => undefined,
    log: () => undefined,
    defaultRoutes: async () => null,
    connectionDetails: async () => new Map(),
    steamRunning: async () => false,
    steamDir: async () => null,
    resolveTrigger: async () => null,
    readHosts: async () => '',
    editHosts: async () => undefined,
    ...deps,
    engine: {
      httpPort: 0,
      tlsPort: null,
      upstreamHttpPort: cdnPort,
      resolveHost: async () => [{ address: '127.0.0.1', family: 4 }],
      stallTimeoutMs: 1500,
      ...deps.engine
    }
  })
}

/** The controller's clock and timers, in the test's hands. */
function fakeClock(
  t: TestContext,
  start = new Date(2026, 11, 17, 12)
): { pass: (seconds: number) => Promise<void> } {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: start.getTime() })
  return {
    // A second at a time, as the controller's timer has it, with time for what it set off to finish.
    pass: async (seconds) => {
      for (; seconds > 0; seconds--) {
        t.mock.timers.tick(1000)
        await settle()
      }
    }
  }
}

/** Lets what's under way finish, as long as it waits for nothing but itself. */
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

// --- The last minute's speeds -------------------------------------------------------------------

test("the last minute's speeds are kept, for a window opened later", async () => {
  const cdn = await startMockCdn({
    links: {
      '127.0.0.2': { bytesPerSec: 6 * MB, latencyMs: 10 },
      '127.0.0.3': { bytesPerSec: 3 * MB, latencyMs: 10 }
    }
  })
  const controller = controllerWith({}, cdn.port)
  try {
    await controller.start()
    assert.deepEqual(controller.history(), [])
    const port = Number(controller.listening()!.http!.split(':').pop())
    await runSteamClient({ port, ids: cdn.ids, seconds: 3 })
    const history = controller.history()
    assert.ok(history.length >= 3, `${history.length} seconds of it`)
    const times = history.map((sample) => sample.time)
    assert.deepEqual(times, [...times].sort(), 'oldest first')
    assert.deepEqual(Object.keys(history.at(-1)!.speeds).sort(), ['fibre', 'phone'])
    assert.ok(
      history.some(({ speeds }) => speeds['fibre'] > MB && speeds['phone'] > 0),
      JSON.stringify(history)
    )
  } finally {
    await controller.stop()
    await cdn.close()
  }
})

test('the speeds kept are the last minute by the clock, whatever the clock does', async (t) => {
  const clock = fakeClock(t)
  const controller = controllerWith({ settings: () => ({ ...DEFAULT_SETTINGS, enabled: false }) })
  await controller.start()
  try {
    await clock.pass(200)
    let history = controller.history()
    assert.equal(history.length, HISTORY_SECONDS)
    assert.equal(history.at(-1)!.time, Date.now())
    // Asleep for half a minute: what's older than a minute goes, and the gap is left a gap.
    t.mock.timers.setTime(Date.now() + 30_000)
    history = controller.history()
    assert.equal(history.length, HISTORY_SECONDS / 2)
    assert.equal(history.at(-1)!.time, Date.now() - 30_000)
    t.mock.timers.setTime(Date.now() + 3600_000)
    assert.deepEqual(controller.history(), [])
  } finally {
    await controller.stop()
  }
})

// --- What the connections go out through ---------------------------------------------------------

const details = (of: Partial<ConnectionDetails> = {}): ConnectionDetails => ({
  gateway: null,
  gatewayMac: null,
  dnsServers: [],
  metered: null,
  ...of
})

test("each connection's own DNS servers go to the engine, and whether it's metered to the window", async () => {
  const cdn = await startMockCdn({ links: {}, chunkCount: 1 })
  const dns = await startMockDns(() => ['127.0.0.1'])
  const controller = controllerWith(
    {
      connectionDetails: async () =>
        new Map([['fibre', details({ dnsServers: [dns.server], metered: false })]])
    },
    cdn.port
  )
  try {
    const metered = (): unknown[] =>
      controller.current.networks.map((network) => [network.id, network.metered])
    assert.deepEqual(metered(), [
      ['fibre', null],
      // A phone's is known by itself.
      ['phone', true]
    ])
    await controller.start()
    await settle()
    assert.deepEqual(metered(), [
      ['fibre', false],
      ['phone', true]
    ])
    const port = Number(controller.listening()!.http!.split(':').pop())
    for (let i = 0; i < 4; i++) await steamGet(port, `/depot/731/chunk/${cdn.ids[0]}`)
    assert.deepEqual(
      [...new Set(dns.asked.map(({ name, from }) => `${name} ${from}`))],
      [`${CDN_HOST} 127.0.0.2`]
    )
  } finally {
    await controller.stop()
    await dns.close()
    await cdn.close()
  }
})

test('the connections are looked at when they change, and once more soon after', async (t) => {
  const clock = fakeClock(t)
  const asked: string[] = []
  let networks = [fibre]
  let running = 0
  let most = 0
  const controller = controllerWith({
    networks: () => networks,
    connectionDetails: async (about) => {
      asked.push(about.map((network) => network.id).join('+'))
      most = Math.max(most, ++running)
      await settle()
      await settle()
      running--
      return new Map()
    },
    engine: { tlsPort: null }
  })
  const since = (): string[] => asked.splice(0)
  await controller.start()
  try {
    assert.deepEqual(since(), ['fibre'])
    await clock.pass(14)
    assert.deepEqual(since(), [])
    await clock.pass(1)
    assert.deepEqual(since(), ['fibre'], 'Windows may know more by now')
    // Idle, for an hour and longer.
    await clock.pass(4000)
    assert.deepEqual(since(), [], 'nothing changed, and nothing is carried')

    // Three changes in quick succession: one look at a time, and the last is at what's there now.
    networks = [fibre, phone]
    void controller.refreshNetworks()
    networks = [phone]
    void controller.refreshNetworks()
    networks = [phone, fibre]
    await controller.refreshNetworks()
    await clock.pass(5)
    const looks = since()
    assert.equal(looks[0], 'fibre+phone')
    assert.equal(looks.at(-1), 'phone+fibre')
    assert.equal(most, 1, 'never two at once')
    await clock.pass(15)
    assert.deepEqual(since(), ['phone+fibre'])
    // The same networks, when a setting of one of them changed: nothing to look at.
    await controller.refreshNetworks()
    await clock.pass(60)
    assert.deepEqual(since(), [])
  } finally {
    await controller.stop()
  }
})

test('while Steam downloads, the connections are looked at again every five minutes', async () => {
  const cdn = await startMockCdn({ links: {}, chunkCount: 1 })
  let looks = 0
  const controller = controllerWith(
    {
      connectionDetails: async () => {
        looks++
        return new Map()
      }
    },
    cdn.port
  )
  try {
    await controller.start()
    const port = Number(controller.listening()!.http!.split(':').pop())
    // Only its count of seconds is moved on: the rest of it is the real thing.
    const seconds = controller as unknown as { ticks: number; tick: () => void }
    const pass = async (): Promise<number> => {
      seconds.ticks += 5 * 60
      seconds.tick()
      await settle()
      return looks
    }
    assert.equal(looks, 1)
    assert.equal(await pass(), 2, 'the second look after a change')
    assert.equal(await pass(), 2, 'nothing carried')
    await steamGet(port, `/depot/731/chunk/${cdn.ids[0]}`)
    assert.equal(await pass(), 3)
    assert.equal(await pass(), 3, 'nothing more since')
  } finally {
    await controller.stop()
    await cdn.close()
  }
})

test('a look that fails keeps the last answer, and says so once', async (t) => {
  const clock = fakeClock(t)
  const log: string[] = []
  let networks: NetworkInterfaceInfo[] = [{ ...fibre, kind: 'wifi' }]
  let answer: () => ConnectionDetails = () => details({ gateway: '10.0.0.1', metered: true })
  const controller = controllerWith({
    log: (line) => log.push(line),
    networks: () => networks,
    connectionDetails: async () => new Map([['fibre', answer()]])
  })
  const metered = (): unknown =>
    controller.current.networks.find((network) => network.id === 'fibre')?.metered
  const lookAgain = async (): Promise<void> => {
    const extra = loopbackNetwork(`extra ${Date.now()}`, '127.0.0.9')
    networks = [networks[0], extra]
    await controller.refreshNetworks()
    await clock.pass(1)
  }
  const failures = (): string[] => log.filter((line) => line.includes("couldn't look"))
  await controller.start()
  try {
    await settle()
    assert.equal(metered(), true)
    answer = () => {
      throw new Error('PowerShell is blocked')
    }
    await lookAgain()
    await lookAgain()
    await clock.pass(20)
    assert.equal(metered(), true)
    assert.equal(failures().length, 1, log.join('\n'))
    assert.match(failures()[0], /PowerShell is blocked/)
    // Nor is it news that a program didn't answer this time.
    answer = () => details()
    await lookAgain()
    assert.equal(metered(), true)
    // What it says now counts. And a failure after that is worth a line again.
    answer = () => details({ metered: false })
    await lookAgain()
    assert.equal(metered(), false)
    answer = () => {
      throw new Error('again')
    }
    await lookAgain()
    assert.equal(failures().length, 2)
    // Another network: nothing is known about that one.
    networks = [{ ...networks[0], addresses: [{ address: '127.0.0.8', family: 4 }] }]
    await controller.refreshNetworks()
    assert.equal(metered(), null)
  } finally {
    await controller.stop()
  }
})
