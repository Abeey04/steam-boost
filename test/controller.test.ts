import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { HISTORY_SECONDS, type AppSettings } from '../src/shared/boost'
import type { NetworkInterfaceInfo } from '../src/shared/network'
import {
  BoostController,
  type BoostControllerDeps,
  type ControllerEvent
} from '../src/main/boostController'
import type { ConnectionDetails } from '../src/main/network/details'
import { noticeFor } from '../src/main/notices'
import {
  DEFAULT_SETTINGS,
  sanitizeSettings,
  withDismissed,
  withWindowsChange
} from '../src/main/settings'
import { withEntry } from '../src/main/steam/hostsFile'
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

// What the controller knows besides running the engine: the speeds of the last minute, what each
// connection goes out through, and what there is to advise about them (what advice.ts makes of each
// fact has tests of its own).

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
    keepsOneConnection: async () => null,
    keepBothConnections: async () => assert.fail('no administrator changes here'),
    putBehindOthers: async () => assert.fail('no administrator changes here'),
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

// --- Advice ---------------------------------------------------------------------------------------

/** What's advised, but that the phone has no cap: that one has a test of its own. */
const adviceIds = (controller: BoostController): string[] =>
  controller.current.advice
    .map((advice) => advice.id)
    .filter((id) => !id.startsWith('metered-no-cap:'))

test('Wi-Fi that goes once a phone has come is noticed, until it is back', async () => {
  const wifi: NetworkInterfaceInfo = { ...loopbackNetwork('Wi-Fi', '127.0.0.4'), kind: 'wifi' }
  let networks = [wifi]
  let settings: AppSettings = { ...DEFAULT_SETTINGS, enabled: false }
  const controller = controllerWith({
    settings: () => settings,
    networks: () => networks,
    keepsOneConnection: async () => true
  })
  const become = async (...now: NetworkInterfaceInfo[]): Promise<string[]> => {
    networks = now
    await controller.refreshNetworks()
    return adviceIds(controller)
  }
  const said = ['windows-drops-wifi']
  await controller.start()
  try {
    assert.deepEqual(adviceIds(controller), [])
    assert.deepEqual(await become(wifi, phone), said)
    assert.deepEqual(await become(phone), said, 'gone, as Windows has it')
    // A change that has nothing to do with it.
    assert.deepEqual(await become(phone, fibre), said)
    assert.deepEqual(await become(phone, fibre, wifi), said)
    assert.deepEqual(await become(wifi), [], 'the phone went')
    assert.deepEqual(await become(phone), said, 'one went as the other came')
    assert.deepEqual(await become(), [])
    assert.deepEqual(await become(phone), [], 'there was no Wi-Fi to lose')

    await become(wifi, phone)
    await become(phone)
    settings = withDismissed(settings, 'windows-drops-wifi')
    controller.showAgain()
    assert.deepEqual(adviceIds(controller), [])
  } finally {
    await controller.stop()
  }
})

test('Wi-Fi switched off, or that only a cable there all along is left of, is no news', async () => {
  const wifi: NetworkInterfaceInfo = { ...loopbackNetwork('Wi-Fi', '127.0.0.4'), kind: 'wifi' }
  for (const [first, enabled] of [
    [[wifi, phone], true],
    [[wifi], false]
  ] as const) {
    let networks: NetworkInterfaceInfo[] = [...first]
    const controller = controllerWith({
      settings: () => ({
        ...DEFAULT_SETTINGS,
        enabled: false,
        networks: { 'Wi-Fi': { enabled } }
      }),
      networks: () => networks,
      keepsOneConnection: async () => true
    })
    await controller.start()
    networks = [wifi, phone]
    await controller.refreshNetworks()
    networks = [phone]
    await controller.refreshNetworks()
    assert.deepEqual(adviceIds(controller), [])
    await controller.stop()
  }
})

test('a VPN that nothing gets around is pointed out, until something does', async () => {
  const nord: NetworkInterfaceInfo = {
    ...loopbackNetwork('NordLynx', '127.0.0.5'),
    virtual: true
  }
  // Nothing is listening there yet, so every connection is refused.
  const gone = await startMockCdn({ links: {}, chunkCount: 1 })
  const { port } = gone
  await gone.close()
  const controller = controllerWith(
    {
      networks: () => [fibre, nord],
      defaultRoutes: async () => ({ routed: new Set(['fibre', 'NordLynx']), main: 'NordLynx' }),
      engine: { policy: { restBaseMs: 500, restMaxMs: 2000 } }
    },
    port
  )
  let cdn: Awaited<ReturnType<typeof startMockCdn>> | undefined
  try {
    await controller.start()
    const here = Number(controller.listening()!.http!.split(':').pop())
    const ask = async (): Promise<void> => {
      const id = cdn?.ids[0] ?? '0'.repeat(40)
      await steamGet(here, `/depot/731/chunk/${id}`).catch(() => undefined)
    }
    assert.deepEqual(adviceIds(controller), [])
    // Half a minute of it, without waiting for it: when the fibre first had to rest is moved back.
    const failing = (controller as unknown as { failing: Map<string, number> }).failing
    for (const until = Date.now() + 15_000; Date.now() < until; await sleep(200)) {
      await ask()
      const since = failing.get('fibre')
      if (since !== undefined && Date.now() - since < 30_000) failing.set('fibre', since - 30_000)
      if (adviceIds(controller).length > 0) break
    }
    assert.deepEqual(adviceIds(controller), ['vpn:NordLynx'])
    cdn = await startMockCdn({ links: {}, chunkCount: 1, listen: { host: '127.0.0.1', port } })
    for (const until = Date.now() + 15_000; Date.now() < until; await sleep(100)) {
      await ask()
      if (adviceIds(controller).length === 0) break
    }
    assert.deepEqual(adviceIds(controller), [])
  } finally {
    await controller.stop()
    await cdn?.close()
  }
})

test("Steam's own log tells when it downloads past the boost", async (t) => {
  const clock = fakeClock(t)
  const cdn = await startMockCdn({ links: {}, chunkCount: 1 })
  const steamDir = mkdtempSync(join(tmpdir(), 'steam-boost-past-'))
  mkdirSync(join(steamDir, 'logs'))
  const log = join(steamDir, 'logs', 'content_log.txt')
  const stamp = (): string => {
    const two = (value: number): string => String(value).padStart(2, '0')
    const now = new Date()
    return `[2026-12-17 ${two(now.getHours())}:${two(now.getMinutes())}:${two(now.getSeconds())}]`
  }
  writeFileSync(
    log,
    `${stamp()} Enabling local content cache at '127.0.0.1' from lookup of lancache.steamcontent.com.\n` +
      `${stamp()} AppID 570 App update changed : Running Update,Downloading,\n`
  )
  const controller = controllerWith(
    {
      steamRunning: async () => true,
      steamDir: async () => steamDir,
      readHosts: async () => withEntry('', '127.0.0.1')
    },
    cdn.port
  )
  /** A minute of Steam downloading, at `mbps`. */
  const minute = async (mbps: number): Promise<string[]> => {
    await clock.pass(60)
    appendFileSync(log, `${stamp()} Current download rate: ${mbps.toFixed(3)} Mbps\n`)
    await controller.refresh()
    return adviceIds(controller)
  }
  try {
    await controller.start()
    const here = Number(controller.listening()!.http!.split(':').pop())
    for (let i = 0; i < 3; i++) {
      await steamGet(here, `/depot/731/chunk/${cdn.ids[0]}`)
      assert.deepEqual(await minute(300), [])
    }
    assert.equal(controller.current.boost.steamUsing, true)
    // Nothing more comes here, though Steam goes on.
    for (const expected of [[], [], ['steam-not-using'], ['steam-not-using']]) {
      assert.deepEqual(await minute(300), expected)
    }
    await steamGet(here, `/depot/731/chunk/${cdn.ids[0]}`)
    await controller.refresh()
    assert.deepEqual(adviceIds(controller), [])
  } finally {
    await controller.stop()
    await cdn.close()
    rmSync(steamDir, { recursive: true, force: true })
  }
})

test('what advice is about is changed behind the administrator prompt, and looked at again', async () => {
  const wifi: NetworkInterfaceInfo = { ...loopbackNetwork('Wi-Fi', '127.0.0.4'), kind: 'wifi' }
  const usb: NetworkInterfaceInfo = { ...phone, index: 17 }
  let keepsOne = true
  let main = usb.id
  let prompt: 'yes' | 'no' | 'nothing changes' = 'no'
  const asked: string[] = []
  const declined =
    "Windows' setting wasn't changed: the administrator prompt was declined or failed."
  const controller = controllerWith({
    // The fixes are Windows' own, wherever the tests run.
    platform: 'win32',
    settings: () => ({ ...DEFAULT_SETTINGS, enabled: false }),
    networks: () => [wifi, usb, fibre],
    connectionDetails: async () =>
      new Map([
        ['fibre', details({ metered: false })],
        ['Wi-Fi', details({ metered: false })]
      ]),
    keepsOneConnection: async () => keepsOne,
    defaultRoutes: async () => ({ routed: new Set(['Wi-Fi', usb.id, 'fibre']), main }),
    keepBothConnections: async () => {
      asked.push('keep both')
      if (prompt === 'no') throw new Error(declined)
      if (prompt === 'yes') keepsOne = false
    },
    putBehindOthers: async (index) => {
      asked.push(`put ${index} behind`)
      if (prompt === 'no') throw new Error(declined)
      if (prompt === 'yes') main = 'fibre'
    }
  })
  await controller.start()
  try {
    await settle()
    const fixable = (): string[] =>
      controller.current.advice.filter((advice) => advice.fixable).map((advice) => advice.id)
    assert.deepEqual(fixable(), ['metered-is-default:phone', 'windows-drops-wifi'])

    // Each change made is heard of, to be undone: one after which Windows still does it too.
    const made: string[] = []
    const keep = async (change: string): Promise<void> => {
      made.push(change)
    }

    // Declined: said in a sentence, as for the hosts file, and the advice stays.
    await assert.rejects(controller.fixAdvice('windows-drops-wifi', keep), { message: declined })
    assert.deepEqual(made, [])
    prompt = 'nothing changes'
    await assert.rejects(controller.fixAdvice('windows-drops-wifi', keep), /still does it/)
    assert.deepEqual(fixable(), ['metered-is-default:phone', 'windows-drops-wifi'])
    assert.deepEqual(made, ['keep-both'])

    prompt = 'yes'
    await controller.fixAdvice('windows-drops-wifi', keep)
    await controller.fixAdvice('metered-is-default:phone', keep)
    assert.deepEqual(fixable(), [])
    assert.deepEqual(made, ['keep-both', 'keep-both', 'behind:phone'])
    assert.deepEqual(asked, ['keep both', 'keep both', 'keep both', 'put 17 behind'])

    // Gone already, or never fixable here: nothing is run.
    await controller.fixAdvice('windows-drops-wifi')
    await assert.rejects(controller.fixAdvice('metered-no-cap:phone'), /can't be changed/)
    assert.equal(asked.length, 4)
  } finally {
    await controller.stop()
  }
})

// --- Notifications ----------------------------------------------------------------------------------

test('a finished download is told of once, and a paused one not at all', async (t) => {
  const clock = fakeClock(t)
  const steamDir = mkdtempSync(join(tmpdir(), 'steam-boost-done-'))
  mkdirSync(join(steamDir, 'logs'))
  mkdirSync(join(steamDir, 'steamapps'))
  writeFileSync(
    join(steamDir, 'steamapps', 'appmanifest_570.acf'),
    '"AppState"\n{\n\t"appid"\t\t"570"\n\t"name"\t\t"Dota 2"\n}\n'
  )
  const log = join(steamDir, 'logs', 'content_log.txt')
  writeFileSync(log, '[2026-12-17 11:00:00] AppID 440 App update changed : None\n')
  const events: ControllerEvent[] = []
  const controller = controllerWith({
    settings: () => ({ ...DEFAULT_SETTINGS, enabled: false }),
    steamDir: async () => steamDir,
    onEvent: (event) => events.push(event)
  })
  const logged = async (...lines: string[]): Promise<void> => {
    appendFileSync(log, lines.map((line) => `[2026-12-17 12:00:00] AppID 570 ${line}\n`).join(''))
    await controller.refresh()
  }
  try {
    await controller.start()
    await controller.refresh()
    await logged('update started : download 0/9000000', 'App update changed : Running Update,')
    await clock.pass(25 * 60)
    await logged('finished update, 3 mounted depots (BuildID 1)', 'App update changed : None')
    await controller.refresh()
    assert.deepEqual(events, [
      { kind: 'download-finished', name: 'Dota 2', seconds: 25 * 60, savedSeconds: null }
    ])

    // Picked up halfway, and paused: nothing. Then finished: how long it took isn't known.
    await logged('update started : download 5/9000000', 'App update changed : Running Update,')
    await clock.pass(5 * 60)
    await logged('update canceled : Disabled (Suspended)', 'App update changed : None')
    assert.equal(events.length, 1)
    await logged('update started : download 7/9000000', 'App update changed : Running Update,')
    await clock.pass(5 * 60)
    await logged('finished update, 3 mounted depots (BuildID 2)', 'App update changed : None')
    assert.deepEqual(events.at(-1), {
      kind: 'download-finished',
      name: 'Dota 2',
      seconds: null,
      savedSeconds: null
    })
    assert.equal(events.length, 2)
  } finally {
    await controller.stop()
    rmSync(steamDir, { recursive: true, force: true })
  }
})

test('what notifications say', () => {
  assert.deepEqual(
    noticeFor({ kind: 'download-finished', name: 'Dota 2', seconds: 4500, savedSeconds: 1260 }),
    {
      title: 'Dota 2 has finished downloading',
      body: 'It took 1 hour 15 minutes. Boosting saved about 21 minutes.'
    }
  )
  assert.equal(
    noticeFor({ kind: 'download-finished', name: 'Dota 2', seconds: null, savedSeconds: null })
      .body,
    'Ready to play.'
  )
  assert.deepEqual(noticeFor({ kind: 'cap-reached', label: 'Phone', cappedBy: 'month' }), {
    title: 'Phone has used its monthly cap',
    body: 'Steam Boost leaves it alone until its month starts again. The other connections carry on.'
  })
})

test('a change made to Windows is taken back behind the administrator prompt', async () => {
  const usb: NetworkInterfaceInfo = { ...phone, index: 17 }
  const asked: string[] = []
  const controller = controllerWith({
    platform: 'win32',
    settings: () => ({ ...DEFAULT_SETTINGS, enabled: false }),
    networks: () => [usb, fibre],
    keepsOneConnection: async () => true,
    keepBothConnections: async (keepBoth) => {
      asked.push(`keep both: ${keepBoth}`)
    },
    putBehindOthers: async (index, behind) => {
      asked.push(`put ${index} behind: ${behind}`)
    }
  })
  await controller.start()
  try {
    await controller.undoChange('keep-both')
    await controller.undoChange(`behind:${usb.id}`)
    assert.deepEqual(asked, ['keep both: false', `put 17 behind: false`])
    // Unplugged: it can't be found to be asked about.
    await assert.rejects(controller.undoChange('behind:gone'), /Connect it again/)
    await assert.rejects(controller.undoChange('format c:'), /isn't a change Steam Boost made/)
    assert.equal(asked.length, 2)
  } finally {
    await controller.stop()
  }
})

test('the changes made to Windows are kept in settings, once each, and only while made', () => {
  let settings = withWindowsChange(DEFAULT_SETTINGS, 'keep-both', true)
  settings = withWindowsChange(settings, 'behind:Ethernet 3', true)
  settings = withWindowsChange(settings, 'keep-both', true)
  assert.deepEqual(settings.windowsChanges, ['behind:Ethernet 3', 'keep-both'])
  assert.deepEqual(withWindowsChange(settings, 'keep-both', false).windowsChanges, [
    'behind:Ethernet 3'
  ])
  // What 0.3.0 wrote has none; junk is dropped.
  const { windowsChanges: _none, ...older } = DEFAULT_SETTINGS
  assert.deepEqual(
    withWindowsChange({ ...older, windowsChanges: [] }, 'x', false).windowsChanges,
    []
  )
  assert.deepEqual(
    sanitizeSettings({ ...DEFAULT_SETTINGS, windowsChanges: [1, '', 'keep-both', null] })
      .windowsChanges,
    ['keep-both']
  )
})
