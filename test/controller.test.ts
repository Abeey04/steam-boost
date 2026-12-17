import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { HISTORY_SECONDS, type AppSettings } from '../src/shared/boost'
import type { NetworkInterfaceInfo } from '../src/shared/network'
import { BoostController, type BoostControllerDeps } from '../src/main/boostController'
import { DEFAULT_SETTINGS } from '../src/main/settings'
import { UsageBook } from '../src/main/usage'
import { loopbackNetwork, MB, runSteamClient, startMockCdn } from './fixtures'

// What the controller knows besides running the engine: the speeds of the last minute.

const fibre = loopbackNetwork('fibre', '127.0.0.2')
const phone = { ...loopbackNetwork('phone', '127.0.0.3'), kind: 'usb' as const }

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
): { pass: (ms: number) => void } {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: start.getTime() })
  return {
    // A second at a time, as the controller's timer has it.
    pass: (ms) => {
      for (let left = ms; left > 0; left -= 1000) t.mock.timers.tick(Math.min(left, 1000))
    }
  }
}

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
    clock.pass(200_000)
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
