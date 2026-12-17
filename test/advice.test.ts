import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { NetworkRole } from '../src/shared/boost'
import type { NetworkInterfaceInfo, NetworkInterfaceKind } from '../src/shared/network'
import { adviceFor, type AdviceFacts, type AdviceNetwork } from '../src/main/advice'
import type { ConnectionDetails } from '../src/main/network/details'
import { loggedRates, type LoggedRates } from '../src/main/steam/contentLog'

// What's said to the person at the PC, and, more of it, when nothing is.

function network(
  id: string,
  kind: NetworkInterfaceKind,
  address: string,
  more: Partial<NetworkInterfaceInfo> = {}
): NetworkInterfaceInfo {
  const subnet = `${address.split('.').slice(0, 3).join('.')}.0/24`
  return {
    id,
    device: id,
    displayName: id,
    description: `${id} adapter`,
    kind,
    addresses: [{ address, family: 4, netmask: '255.255.255.0', subnet }],
    index: 7,
    ...more
  }
}

const cable = network('Ethernet', 'ethernet', '192.168.1.10')
const wifi = network('Wi-Fi', 'wifi', '192.168.1.11')
const otherWifi = network('Wi-Fi', 'wifi', '10.0.0.5')
const phone = network('Ethernet 3', 'usb', '192.168.42.50', {
  description: 'Remote NDIS based Internet Sharing Device'
})
const nord = network('NordLynx', 'other', '10.5.0.2', { virtual: true })

const router = (gateway: string, gatewayMac: string | null = null): ConnectionDetails => ({
  gateway,
  gatewayMac,
  dnsServers: [],
  metered: null
})
const HOME = 'a0:b1:c2:d3:e4:f5'
const details = new Map([
  [cable.id, router('192.168.1.1', HOME)],
  [wifi.id, router('192.168.1.1', HOME)]
])
/** As `details`, with Wi-Fi on another router. */
const twoRouters = new Map([
  [cable.id, router('192.168.1.1', HOME)],
  [otherWifi.id, router('10.0.0.1', '00:11:22:33:44:55')]
])

const used = (
  info: NetworkInterfaceInfo,
  more: Partial<AdviceNetwork> & { role?: NetworkRole } = {}
): AdviceNetwork => ({
  info,
  role: info.virtual ? 'off' : 'active',
  metered: info === phone,
  hasCap: info === phone,
  failingForMs: 0,
  ...more
})

const NOW = new Date(2026, 11, 17, 20, 0, 0).getTime()

/** A PC with nothing to say about: a cable and a phone with a cap, all of it working. */
function facts(more: Partial<AdviceFacts> = {}): AdviceFacts {
  return {
    now: NOW,
    platform: 'win32',
    networks: [used(cable), used(phone)],
    details,
    routes: { routed: new Set([cable.id, phone.id]), main: cable.id },
    keepsOne: false,
    lostWifi: null,
    boost: {
      state: 'on',
      hostsEntry: 'set',
      steamUsing: true,
      steamRunning: true,
      hint: null
    },
    lastHereAt: NOW - 1000,
    usedHere: true,
    steam: { rates: [], fromPeer: false },
    dismissed: [],
    ...more
  }
}

const ids = (more: Partial<AdviceFacts>): string[] => adviceFor(facts(more)).map(({ id }) => id)

test('a PC where everything is as it should be gets no advice', () => {
  assert.deepEqual(ids({}), [])
  // Nor does one nothing is known about yet.
  const unknown = facts({
    networks: [used(cable, { metered: null }), used(wifi, { metered: null })],
    details: new Map(),
    routes: null,
    keepsOne: null,
    boost: {
      state: 'starting',
      hostsEntry: 'unknown',
      steamUsing: null,
      steamRunning: null,
      hint: null
    },
    lastHereAt: null,
    usedHere: false,
    steam: null
  })
  assert.deepEqual(adviceFor(unknown), [])
})

test('advice waved away stays away, and only that', () => {
  const networks = [used(cable), used(wifi), used(phone, { hasCap: false })]
  assert.deepEqual(ids({ networks }), ['metered-no-cap:Ethernet 3', 'same-line:Ethernet+Wi-Fi'])
  assert.deepEqual(ids({ networks, dismissed: ['metered-no-cap:Ethernet 3', 'vpn:NordLynx'] }), [
    'same-line:Ethernet+Wi-Fi'
  ])
})

// --- Connections that share a line ----------------------------------------------------------------

test('connections through one router are said to share a line', () => {
  const networks = [used(wifi), used(cable), used(phone)]
  assert.deepEqual(adviceFor(facts({ networks })), [
    {
      id: 'same-line:Ethernet+Wi-Fi',
      kind: 'same-line',
      fixable: false,
      networkIds: ['Wi-Fi', 'Ethernet'],
      sure: true
    }
  ])
  // The same id whichever order the OS lists them in: waved away once is enough.
  assert.deepEqual(ids({ networks: [...networks].reverse() }), ['same-line:Ethernet+Wi-Fi'])
  // Known only by the router's address, it says it isn't sure.
  const bySubnet = new Map([
    [cable.id, router('192.168.1.1')],
    [wifi.id, router('192.168.1.1')]
  ])
  const [advice] = adviceFor(facts({ networks, details: bySubnet }))
  assert.equal(advice.kind === 'same-line' && advice.sure, false)
})

test('a connection that is not in use shares nothing worth a word', () => {
  for (const role of ['off', 'no-route'] as const) {
    assert.deepEqual(ids({ networks: [used(cable), used(wifi, { role })] }), [], role)
  }
  // One at its cap is in use again tomorrow.
  assert.deepEqual(ids({ networks: [used(cable), used(wifi, { role: 'capped' })] }), [
    'same-line:Ethernet+Wi-Fi'
  ])
  assert.deepEqual(ids({ networks: [used(cable), used(otherWifi)], details: twoRouters }), [])
})

// --- Windows keeping one connection ---------------------------------------------------------------

test('that Windows drops Wi-Fi is said where Wi-Fi and something else are both there', () => {
  const said = ['windows-drops-wifi']
  const keepsOne = true
  assert.deepEqual(ids({ keepsOne, networks: [used(wifi), used(phone)] }), said)
  assert.deepEqual(
    ids({ keepsOne, networks: [used(otherWifi), used(cable)], details: twoRouters }),
    said
  )
  const [advice] = adviceFor(facts({ keepsOne, networks: [used(wifi), used(phone)] }))
  assert.equal(advice.fixable, true)

  // Nearly every PC's Windows does this. It matters to few of them.
  assert.deepEqual(ids({ keepsOne, networks: [used(cable)] }), [])
  assert.deepEqual(ids({ keepsOne, networks: [used(wifi)] }), [])
  assert.deepEqual(ids({ keepsOne, networks: [used(cable), used(phone)] }), [])
  // Through one router, losing Wi-Fi loses nothing.
  assert.deepEqual(ids({ keepsOne, networks: [used(wifi), used(cable)] }), [
    'same-line:Ethernet+Wi-Fi'
  ])
  // Nor is it said when that can't be told.
  const unknown = new Map([[cable.id, router('192.168.1.1', HOME)]])
  assert.deepEqual(
    ids({ keepsOne, networks: [used(otherWifi), used(cable)], details: unknown }),
    []
  )
  // Or of a connection that's switched off here.
  for (const networks of [
    [used(wifi, { role: 'off' }), used(phone)],
    [used(wifi), used(phone, { role: 'off' })]
  ]) {
    assert.deepEqual(ids({ keepsOne, networks }), [])
  }
  for (const other of [false, null]) {
    assert.deepEqual(ids({ keepsOne: other, networks: [used(wifi), used(phone)] }), [])
  }
})

test('that Windows drops Wi-Fi is said once it has', () => {
  const keepsOne = true
  const networks = [used(phone)]
  const lostWifi = { info: wifi, beside: phone.id }
  assert.deepEqual(ids({ keepsOne, networks, lostWifi }), ['windows-drops-wifi'])
  assert.deepEqual(ids({ keepsOne: false, networks, lostWifi }), [])
  // Not when Wi-Fi was only another way to the same line.
  const beside = cable.id
  assert.deepEqual(ids({ keepsOne, networks: [used(cable)], lostWifi: { info: wifi, beside } }), [])
  assert.deepEqual(
    ids({
      keepsOne,
      networks: [used(cable)],
      lostWifi: { info: otherWifi, beside },
      details: twoRouters
    }),
    ['windows-drops-wifi']
  )
})

// --- Phones' data ---------------------------------------------------------------------------------

test("everything going over a phone's data is said when there is another way out", () => {
  const routed = new Set([cable.id, phone.id])
  const routes = { routed, main: phone.id }
  assert.deepEqual(adviceFor(facts({ routes })), [
    {
      id: 'metered-is-default:Ethernet 3',
      kind: 'metered-is-default',
      fixable: true,
      networkId: 'Ethernet 3'
    }
  ])
  // Switched off here or not, it's all of the PC's traffic.
  assert.deepEqual(ids({ routes, networks: [used(cable), used(phone, { role: 'off' })] }), [
    'metered-is-default:Ethernet 3'
  ])
  // It can be put behind the others only on Windows, and only by its number.
  assert.equal(adviceFor(facts({ routes, platform: 'darwin' }))[0].fixable, false)
  const unnumbered = { ...phone, index: undefined }
  const [advice] = adviceFor(
    facts({ routes, networks: [used(cable), used(unnumbered, { metered: true, hasCap: true })] })
  )
  assert.equal(advice.fixable, false)

  // Nothing to say while there's nothing better: the phone alone, or beside another like it, or
  // beside one that may be like it, or that goes nowhere.
  assert.deepEqual(ids({ routes, networks: [used(phone)] }), [])
  assert.deepEqual(ids({ routes, networks: [used(phone), used(cable, { metered: true })] }), [
    'metered-no-cap:Ethernet'
  ])
  assert.deepEqual(ids({ routes, networks: [used(phone), used(cable, { metered: null })] }), [])
  assert.deepEqual(ids({ routes: { routed: new Set([phone.id]), main: phone.id } }), [])
  // Or when it isn't known to be metered.
  assert.deepEqual(ids({ routes, networks: [used(phone, { metered: null }), used(cable)] }), [])
  // Or is a VPN, whatever Windows thinks it costs.
  const vpn = { routed: new Set([cable.id, nord.id]), main: nord.id }
  assert.deepEqual(ids({ routes: vpn, networks: [used(cable), used(nord, { metered: true })] }), [])
})

test("a phone's data with no end to it is said while something else could take over", () => {
  const noCap = used(phone, { hasCap: false })
  assert.deepEqual(adviceFor(facts({ networks: [used(cable), noCap] })), [
    {
      id: 'metered-no-cap:Ethernet 3',
      kind: 'metered-no-cap',
      fixable: false,
      networkId: 'Ethernet 3'
    }
  ])
  // Alone, a cap would hand the download back to Steam, over the same phone.
  assert.deepEqual(ids({ networks: [noCap] }), [])
  assert.deepEqual(ids({ networks: [used(cable, { role: 'off' }), noCap] }), [])
  assert.deepEqual(ids({ networks: [used(cable), { ...noCap, role: 'off' }] }), [])
  assert.deepEqual(ids({ networks: [used(cable), { ...noCap, metered: null }] }), [])
})

// --- A VPN in the way -----------------------------------------------------------------------------

test('a VPN is said to be in the way once nothing gets around it', () => {
  const routes = { routed: new Set([cable.id, phone.id, nord.id]), main: nord.id }
  const blocked = [
    used(cable, { failingForMs: 30_000 }),
    used(phone, { failingForMs: 90_000 }),
    used(nord)
  ]
  assert.deepEqual(adviceFor(facts({ routes, networks: blocked })), [
    { id: 'vpn:NordLynx', kind: 'vpn', fixable: false, networkId: 'NordLynx' }
  ])
  // One that lets the downloads past is in nobody's way, nor is a line that went down for a while,
  // or one of them, under a VPN that works over the other.
  assert.deepEqual(ids({ routes, networks: [used(cable), used(phone), used(nord)] }), [])
  assert.deepEqual(
    ids({ routes, networks: [used(cable, { failingForMs: 29_000 }), used(nord)] }),
    []
  )
  assert.deepEqual(
    ids({ routes, networks: [used(cable), used(phone, { failingForMs: 600_000 }), used(nord)] }),
    []
  )
  // Not in charge, it doesn't stop what goes around it.
  assert.deepEqual(ids({ networks: blocked }), [])
  // Switched on here, it's meant to be used.
  assert.deepEqual(
    ids({
      routes,
      networks: [used(cable, { failingForMs: 30_000 }), used(nord, { role: 'active' })]
    }),
    []
  )
  // And nothing to be in the way of.
  assert.deepEqual(
    ids({ routes, networks: [used(cable, { role: 'off', failingForMs: 30_000 }), used(nord)] }),
    []
  )
  const off = { ...facts().boost, state: 'off' as const }
  assert.deepEqual(ids({ routes, networks: blocked, boost: off }), [])
})

// --- Steam downloading past it --------------------------------------------------------------------

/** Steam's log of a download, a speed a minute, the last one half a minute ago. */
function downloading(mbps: number[], before: string[] = []): LoggedRates {
  const stamp = (at: number): string => {
    const two = (value: number): string => String(value).padStart(2, '0')
    const date = new Date(at)
    const day = `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`
    return `[${day} ${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}]`
  }
  const lines = mbps.map(
    (rate, at) =>
      `${stamp(NOW - 30_000 - (mbps.length - 1 - at) * 60_000)} Current download rate: ${rate.toFixed(3)} Mbps`
  )
  return loggedRates([...before, ...lines].join('\r\n'))
}

test('Steam downloading past the boost is said once it has gone on for a while', () => {
  const minutes = (count: number): number => NOW - count * 60_000
  const steam = downloading([400.5, 412, 398.25, 405])
  const said = ['steam-not-using']
  assert.deepEqual(adviceFor(facts({ steam, lastHereAt: minutes(5) })), [
    { id: 'steam-not-using', kind: 'steam-not-using', fixable: false }
  ])
  // Steam's speed is of the minute before, some of which could have come from here.
  assert.deepEqual(ids({ steam, lastHereAt: minutes(3.5) }), [])
  assert.deepEqual(ids({ steam, lastHereAt: minutes(0) }), [])
  assert.deepEqual(ids({ steam: downloading([400, 400]), lastHereAt: minutes(30) }), [])
  assert.deepEqual(ids({ steam: null, lastHereAt: minutes(30) }), [])
  // Paused, or done and gone on to something small.
  for (const rates of [
    [400, 400, 400, 0],
    [400, 400, 0.4],
    [0, 0, 0, 0],
    [400, 400, 0, 400]
  ]) {
    assert.deepEqual(ids({ steam: downloading(rates), lastHereAt: minutes(30) }), [], `${rates}`)
  }
  // What's in the log is from this morning.
  assert.deepEqual(ids({ steam, lastHereAt: minutes(30), now: NOW + 3 * 60 * 60_000 }), [])
  // It comes from another PC of theirs.
  const fromPeer = downloading([900, 900, 900], ['[2026-12-17 19:50:00] Adding peer server x'])
  assert.deepEqual(ids({ steam: fromPeer, lastHereAt: minutes(30) }), [])
  assert.deepEqual(ids({ steam, lastHereAt: minutes(30), usedHere: false }), said)
})

test('Steam downloading past the boost is not said when starting Steam again would not help', () => {
  const steam = downloading([400, 400, 400])
  const lastHereAt = NOW - 30 * 60_000
  const boost = facts().boost
  assert.deepEqual(ids({ steam, lastHereAt }), ['steam-not-using'])
  for (const other of [
    { state: 'off' },
    { state: 'error' },
    { hostsEntry: 'missing' },
    { hostsEntry: 'elsewhere' },
    { steamRunning: false },
    { steamRunning: null },
    // Said already.
    { hint: 'try-lan' }
  ] as const) {
    assert.deepEqual(
      ids({ steam, lastHereAt, boost: { ...boost, ...other } }),
      [],
      JSON.stringify(other)
    )
  }
  // Steam never did use it: the setup steps have that.
  const never = { ...boost, steamUsing: false }
  assert.deepEqual(ids({ steam, lastHereAt, boost: never, usedHere: false }), [])
  assert.deepEqual(ids({ steam, lastHereAt, boost: never, usedHere: true }), ['steam-not-using'])
  // It did ask here, and there was nothing to fetch it over.
  const capped = [used(cable, { role: 'capped' }), used(phone, { role: 'off' })]
  assert.deepEqual(ids({ steam, lastHereAt, networks: capped }), [])
  assert.deepEqual(
    ids({
      steam,
      lastHereAt,
      networks: [used(cable, { failingForMs: 30_000 }), used(phone, { failingForMs: 60_000 })]
    }),
    []
  )
})

test("Steam's own speeds are those of the download under way", () => {
  const log = [
    '[2026-12-17 19:00:30] Current download rate: 100.000 Mbps',
    '[2026-12-17 19:01:00] Adding peer server 192.168.1.40',
    '[2026-12-17 19:01:05] AppID 570 App update changed : None',
    '[2026-12-17 19:01:06] AppID 730 App update changed : Running Update,Downloading,',
    '[2026-12-17 19:02:06] Current download rate: 8.000 Mbps',
    '[2026-12-17 19:03:06] Current download rate: 80 Mbps',
    'Current download rate: 55.387 Mbps'
  ]
  assert.deepEqual(loggedRates(log.join('\r\n')), {
    rates: [
      { at: new Date(2026, 11, 17, 19, 2, 6).getTime(), bytesPerSec: 1_000_000 },
      { at: new Date(2026, 11, 17, 19, 3, 6).getTime(), bytesPerSec: 10_000_000 }
    ],
    fromPeer: false
  })
  assert.equal(loggedRates(log.slice(0, 2).join('\n')).fromPeer, true)
  assert.deepEqual(loggedRates(''), { rates: [], fromPeer: false })
})
