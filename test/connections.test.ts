import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { test } from 'node:test'
import type { NetworkInterfaceInfo } from '../src/shared/network'
import { runCommand, type CommandRunner } from '../src/main/network/commands'
import { parseArp, readConnectionDetails, usableDnsServers } from '../src/main/network/details'
import { sharedLines, type SharedLine } from '../src/main/network/lines'
import { parseIpconfig } from '../src/main/network/windowsAdapters'
import { readDefaultRoutes, vpnInCharge } from '../src/main/steam/defaultRoutes'
import {
  keepBothConnections,
  keepsOneConnection,
  metricScript,
  parseMetrics,
  policyScript,
  putBehindOthers
} from '../src/main/network/windowsPolicy'

// What's behind each connection: its router, DNS servers and data plan, which ones share a line, and
// what Windows does with more than one. The output here is a real Windows 11 PC's, with every
// address, hardware address and name of its own replaced.

const net = (
  id: string,
  address: string,
  more: Partial<NetworkInterfaceInfo> = {}
): NetworkInterfaceInfo => ({
  id,
  device: id,
  displayName: id,
  addresses: [
    {
      address,
      family: 4,
      netmask: '255.255.255.0',
      subnet: `${address.replace(/\d+$/, '0')}/24`
    }
  ],
  kind: 'ethernet',
  ...more
})

const wifi = net('Wi-Fi', '192.168.1.23', { kind: 'wifi' })
/** A cable straight to another PC: an address, and no way out. */
const cable = net('Ethernet', '192.168.100.2')
const phone = net('Ethernet 3', '10.62.7.130', {
  kind: 'usb',
  description: 'Remote NDIS based Internet Sharing Device'
})

/** Windows' answers to each program, or an error for one it doesn't run. */
const windows =
  (answers: Record<string, string>): CommandRunner =>
  async (file) => {
    if (answers[file] === undefined) throw new Error(`${file} is blocked by your administrator`)
    return answers[file]
  }

const ADAPTERS = JSON.stringify([
  {
    name: 'Ethernet',
    description: 'Realtek Gaming 2.5GbE Family Controller',
    type: 6,
    index: 12,
    service: 'rt25cx21',
    gateways: [],
    // What Windows lists for an adapter with no DNS servers.
    dnsServers: ['fec0:0:0:ffff::1%1', 'fec0:0:0:ffff::2%1', 'fec0:0:0:ffff::3%1'],
    cost: 1,
    dhcpMetered: 0,
    // Left from when this cable went to the router: its address is set by hand now.
    dhcpGateway: 'C0-A8-01-01-06-00-00-00-A4-12-42-00-0F-01'
  },
  {
    name: 'Wi-Fi',
    description: 'Intel(R) Wi-Fi 6E AX211 160MHz',
    type: 71,
    index: 4,
    service: 'Netwtw14',
    gateways: ['192.168.1.1'],
    dnsServers: ['198.51.100.2', '198.51.100.4'],
    cost: 1,
    dhcpMetered: 0,
    dhcpGateway: 'C0-A8-01-01-06-00-00-00-A4-12-42-00-0F-01'
  },
  {
    name: 'Ethernet 3',
    description: 'Remote NDIS based Internet Sharing Device',
    type: 6,
    index: 31,
    service: 'usbrndis6',
    gateways: ['10.62.7.201'],
    dnsServers: ['10.62.7.201'],
    cost: 1,
    dhcpMetered: 1,
    dhcpGateway: '0A-3E-07-C9-06-00-00-00-C2-12-42-00-0F-22'
  }
])

const ARP = `
Interface: 192.168.1.23 --- 0x4
  Internet Address      Physical Address      Type
  192.168.1.1           a4-12-42-00-0f-01     dynamic   
  192.168.1.2           48-12-42-00-0f-02     dynamic   
  192.168.1.255         ff-ff-ff-ff-ff-ff     static    
  224.0.0.22            01-00-5e-00-00-16     static    

Interface: 192.168.100.2 --- 0xc
  Internet Address      Physical Address      Type
  192.168.100.1         54-12-42-00-0f-03     dynamic   
  255.255.255.255       ff-ff-ff-ff-ff-ff     static    
`.replace(/\n/g, '\r\n')

const IPCONFIG = `
Windows IP Configuration

   Host Name . . . . . . . . . . . . : PC
   Primary Dns Suffix  . . . . . . . : 

Unknown adapter VPN:

   Media State . . . . . . . . . . . : Media disconnected
   Description . . . . . . . . . . . : TAP-Windows Adapter V9
   Physical Address. . . . . . . . . : 00-FF-42-00-0F-04

Wireless LAN adapter Wi-Fi:

   Connection-specific DNS Suffix  . : 
   Description . . . . . . . . . . . : Intel(R) Wi-Fi 6E AX211 160MHz
   Physical Address. . . . . . . . . : 00-12-42-00-0F-05
   DHCP Enabled. . . . . . . . . . . : Yes
   Link-local IPv6 Address . . . . . : fe80::4e98:1:2:3%4(Preferred) 
   IPv4 Address. . . . . . . . . . . : 192.168.1.23(Preferred) 
   Subnet Mask . . . . . . . . . . . : 255.255.255.0
   Default Gateway . . . . . . . . . : 192.168.1.1
   DHCP Server . . . . . . . . . . . : 192.168.1.1
   DNS Servers . . . . . . . . . . . : 198.51.100.2
                                       198.51.100.4
   NetBIOS over Tcpip. . . . . . . . : Enabled
`.replace(/\n/g, '\r\n')

// With a way to one far network that goes through another router.
const ROUTES = `
         10.0.0.0        255.0.0.0    192.168.1.254     192.168.1.23     46
          0.0.0.0          0.0.0.0      192.168.1.1      192.168.1.23     45
          0.0.0.0          0.0.0.0      10.62.7.201      10.62.7.130     25
        127.0.0.0        255.0.0.0         On-link         127.0.0.1    331
`

// --- What each connection goes out through ------------------------------------------------------

test("one read gives each connection's router, DNS servers and whether it's metered", async () => {
  const details = await readConnectionDetails(
    [wifi, cable, phone],
    windows({ 'powershell.exe': ADAPTERS, arp: ARP }),
    'win32'
  )
  assert.deepEqual(details.get('Wi-Fi'), {
    gateway: '192.168.1.1',
    gatewayMac: 'a4:12:42:00:0f:01',
    dnsServers: ['198.51.100.2', '198.51.100.4'],
    metered: false
  })
  // No router now, whatever was noted when it had one; and no DNS servers worth asking.
  assert.deepEqual(details.get('Ethernet'), {
    gateway: null,
    gatewayMac: null,
    dnsServers: [],
    metered: false
  })
  // Not in the neighbour table yet: the MAC noted with its address is used.
  assert.deepEqual(details.get('Ethernet 3'), {
    gateway: '10.62.7.201',
    gatewayMac: 'c2:12:42:00:0f:22',
    dnsServers: ['10.62.7.201'],
    metered: true
  })
})

test('with PowerShell blocked, the router and DNS servers still come from other programs', async () => {
  const details = await readConnectionDetails(
    [wifi, phone],
    windows({ arp: ARP, ipconfig: IPCONFIG, route: ROUTES }),
    'win32'
  )
  assert.deepEqual(details.get('Wi-Fi'), {
    gateway: '192.168.1.1',
    gatewayMac: 'a4:12:42:00:0f:01',
    dnsServers: ['198.51.100.2', '198.51.100.4'],
    metered: null
  })
  // Nothing says what it costs, and a phone has a data plan.
  assert.equal(details.get('Ethernet 3')?.gateway, '10.62.7.201')
  assert.equal(details.get('Ethernet 3')?.metered, true)
})

test("what can't be told is null or empty, never an error", async () => {
  for (const powershell of ['Access is denied.', '', '[]', null]) {
    const answers = powershell === null ? undefined : { 'powershell.exe': powershell }
    const details = await readConnectionDetails([wifi], windows(answers ?? {}), 'win32')
    assert.deepEqual(
      [...details],
      [['Wi-Fi', { gateway: null, gatewayMac: null, dnsServers: [], metered: null }]]
    )
  }
})

test('metered: set so in Windows, said by the network, or a phone on anything', async () => {
  const metered = async (
    adapter: Record<string, unknown>,
    more: Partial<NetworkInterfaceInfo> = {}
  ): Promise<boolean | null | undefined> => {
    const json = JSON.stringify([{ name: 'Wi-Fi', gateways: ['192.168.1.1'], ...adapter }])
    const run = windows({ 'powershell.exe': json })
    return (await readConnectionDetails([{ ...wifi, ...more }], run, 'win32')).get('Wi-Fi')?.metered
  }
  assert.equal(await metered({ cost: 1 }), false)
  assert.equal(await metered({ cost: 2 }), true, 'set as metered in Windows')
  assert.equal(await metered({ cost: 3 }), true)
  assert.equal(await metered({ cost: 0 }), null)
  assert.equal(await metered({ cost: 1, dhcpMetered: 1 }), true, "an Android phone's hotspot")
  assert.equal(await metered({ cost: 1, gateways: ['172.20.10.1'] }), true, "an iPhone's")
  // Windows calls an iPhone on USB an ordinary Ethernet network.
  const iphone = { kind: 'usb' as const, description: 'Apple Mobile Device Ethernet' }
  assert.equal(await metered({ cost: 1 }, iphone), true)
})

test("a router's hardware address is its own, not another router's", async () => {
  const at = async (gateway: string, arp: string): Promise<string | null | undefined> => {
    // Noted when the address was handed out, by the router at 192.168.1.1.
    const dhcpGateway = 'C0-A8-01-01-06-00-00-00-A4-12-42-00-0F-01'
    const json = JSON.stringify([{ name: 'Wi-Fi', gateways: [gateway], dhcpGateway }])
    const run = windows({ 'powershell.exe': json, arp })
    return (await readConnectionDetails([wifi], run, 'win32')).get('Wi-Fi')?.gatewayMac
  }
  assert.equal(await at('192.168.1.1', ''), 'a4:12:42:00:0f:01')
  assert.equal(await at('192.168.1.254', ''), null, 'an old note, about another router')
  // What another adapter sees at that address is another router.
  const elsewhere = ARP.replace('192.168.100.1 ', '192.168.1.254 ')
  assert.equal(await at('192.168.1.254', elsewhere), null)
  // And what's seen now goes before what was noted.
  const replaced = ARP.replace('a4-12-42-00-0f-01', 'a4-12-42-00-0f-99')
  assert.equal(await at('192.168.1.1', replaced), 'a4:12:42:00:0f:99')
})

test("only DNS servers that can be asked over the connection are given, in Windows' order", () => {
  assert.deepEqual(
    usableDnsServers([
      '127.0.0.1',
      '::1',
      'fe80::1%4',
      '2001:DB8::53',
      '192.168.1.1',
      'fec0:0:0:ffff::1%1',
      '192.168.1.1'
    ]),
    ['2001:db8::53', '192.168.1.1']
  )
})

test("each adapter's own neighbours are kept apart, and ipconfig is read in any language", () => {
  const tables = parseArp(ARP)
  assert.equal(tables.get('192.168.1.23')?.get('192.168.1.1'), 'a4:12:42:00:0f:01')
  assert.equal(tables.get('192.168.100.2')?.get('192.168.1.1'), undefined)
  // As Windows prints it in German, its umlauts lost on the way.
  const german = [
    'Drahtlos-LAN-Adapter WLAN:',
    '',
    '   Verbindungsspezifisches DNS-Suffix: fritz.box',
    '   Beschreibung. . . . . . . . . . . : Intel(R) Wi-Fi 6 AX200 160MHz',
    '   Physische Adresse . . . . . . . . : 00-12-42-00-0F-06',
    '   IPv6-Adresse. . . . . . . . . . . : 2001:db8:7:1::20(Bevorzugt) ',
    '   Verbindungslokale IPv6-Adresse  . : fe80::1:2:3:4%12(Bevorzugt) ',
    '   IPv4-Adresse  . . . . . . . . . . : 192.168.178.20(Bevorzugt) ',
    '   Standardgateway . . . . . . . . . : fe80::1%12',
    '                                       192.168.178.1',
    '   DHCP-Server . . . . . . . . . . . : 192.168.178.1',
    '   DNS-Server  . . . . . . . . . . . : 2001:db8:7:1::1',
    '                                       192.168.178.1',
    '   NetBIOS \uFFFDber TCP/IP . . . . . . . : Aktiviert'
  ].join('\r\n')
  assert.deepEqual(parseIpconfig(german)[0].dnsServers, ['2001:db8:7:1::1', '192.168.178.1'])
})

// --- Connections that share a line --------------------------------------------------------------

test('connections through one router share a line, and two routers at one address do not', () => {
  const [ours, theirs, dongle] = ['a4:12:42:00:0f:01', '54:12:42:00:0f:08', '00:1e:10:1f:00:00']
  const cabled = net('Ethernet 2', '192.168.1.40')
  const vpn = net('NordLynx', '192.168.1.60', { kind: 'other', virtual: true })
  const usb = { kind: 'usb' as const, description: 'Remote NDIS based Internet Sharing Device' }
  const iphone = { kind: 'usb' as const, description: 'Apple Mobile Device Ethernet' }
  type Route = [NetworkInterfaceInfo, string | null, string | null]
  const cases: Array<[string, Route[], SharedLine[]]> = [
    [
      'Wi-Fi and a cable to the same router',
      [
        [wifi, '192.168.1.1', ours],
        [cabled, '192.168.1.1', ours]
      ],
      [{ ids: ['Wi-Fi', 'Ethernet 2'], sure: true }]
    ],
    [
      "the same, with a guest network's other address",
      [
        [wifi, '192.168.2.1', ours],
        [cabled, '192.168.1.1', ours]
      ],
      [{ ids: ['Wi-Fi', 'Ethernet 2'], sure: true }]
    ],
    [
      'probably the same: one hardware address is missing',
      [
        [wifi, '192.168.1.1', ours],
        [cabled, '192.168.1.1', null]
      ],
      [{ ids: ['Wi-Fi', 'Ethernet 2'], sure: false }]
    ],
    [
      "two providers' routers, both at 192.168.1.1",
      [
        [wifi, '192.168.1.1', ours],
        [cabled, '192.168.1.1', theirs]
      ],
      []
    ],
    [
      'two routers, and a third connection that could be on either',
      [
        [wifi, '192.168.1.1', ours],
        [net('Wi-Fi 2', '192.168.1.41', { kind: 'wifi' }), '192.168.1.1', null],
        [cabled, '192.168.1.1', theirs]
      ],
      [{ ids: ['Wi-Fi', 'Wi-Fi 2'], sure: false }]
    ],
    [
      'a phone beside the home line',
      [
        [wifi, '192.168.1.1', ours],
        [phone, '10.62.7.201', theirs]
      ],
      []
    ],
    [
      'two older Android phones, alike but for their hardware addresses',
      [
        [net('Ethernet 3', '192.168.42.17', usb), '192.168.42.129', null],
        [net('Ethernet 4', '192.168.42.90', usb), '192.168.42.129', null]
      ],
      []
    ],
    [
      'two Huawei sticks, alike altogether',
      [
        [net('Ethernet 3', '192.168.8.100', usb), '192.168.8.1', dongle],
        [net('Ethernet 4', '192.168.8.101', usb), '192.168.8.1', dongle]
      ],
      []
    ],
    [
      "one iPhone, plugged in and on its own hotspot's Wi-Fi",
      [
        [net('Ethernet 3', '172.20.10.2', iphone), '172.20.10.1', null],
        [net('Wi-Fi', '172.20.10.3', { kind: 'wifi' }), '172.20.10.1', null]
      ],
      [{ ids: ['Ethernet 3', 'Wi-Fi'], sure: false }]
    ],
    [
      'a VPN, and a cable that leads nowhere',
      [
        [wifi, '192.168.1.1', ours],
        [vpn, '192.168.1.1', ours],
        [cable, null, null]
      ],
      []
    ],
    [
      'two connections with IPv6 alone, whose routers all call themselves fe80::1',
      [
        [{ ...wifi, addresses: [{ address: '2001:db8:1::5', family: 6 }] }, 'fe80::1', null],
        [{ ...cabled, addresses: [{ address: '2001:db8:2::5', family: 6 }] }, 'fe80::1', null]
      ],
      []
    ]
  ]
  for (const [name, routes, expected] of cases) {
    const details = new Map(
      routes.map(([network, gateway, gatewayMac]) => [
        network.id,
        { gateway, gatewayMac, dnsServers: [], metered: null }
      ])
    )
    const networks = routes.map(([network]) => network)
    assert.deepEqual(sharedLines(networks, details), expected, name)
  }
  // Not looked up yet: nothing is said.
  assert.deepEqual(sharedLines([wifi, cabled], new Map()), [])
})

// --- What Windows does with more than one -------------------------------------------------------

const POLICY = (value: string): string => `
HKEY_LOCAL_MACHINE\\SOFTWARE\\Policies\\Microsoft\\Windows\\WcmSvc\\GroupPolicy
    fMinimizeConnections    REG_DWORD    ${value}

`

/** How a program that exits with an error rejects. */
const exits =
  (code: number | string): CommandRunner =>
  () =>
    Promise.reject(Object.assign(new Error('Command failed'), { code }))

test('Windows keeps one connection unless its policy says 0', async () => {
  const keepsOne = (run: CommandRunner): Promise<boolean | null> => keepsOneConnection(run, 'win32')
  assert.equal(await keepsOne(windows({ reg: POLICY('0x0') })), false)
  assert.equal(await keepsOne(windows({ reg: POLICY('0x1') })), true)
  assert.equal(await keepsOne(windows({ reg: POLICY('0x3') })), true)
  // "ERROR: The system was unable to find the specified registry key or value."
  assert.equal(await keepsOne(exits(1)), true, 'the default')
  assert.equal(await keepsOne(exits('ENOENT')), null, 'no reg.exe to ask')
  assert.equal(await keepsOneConnection(exits(1), 'linux'), null)
})

test('letting Windows keep both is checked afterwards, and can be taken back', async () => {
  const scripts: string[] = []
  const agreed = async (script: string): Promise<void> => void scripts.push(script)
  const declined = (): Promise<void> => Promise.reject(new Error('The operation was canceled.'))
  await keepBothConnections(true, agreed, windows({ reg: POLICY('0x0') }))
  await keepBothConnections(false, agreed, exits(1))
  assert.deepEqual(scripts, [policyScript(true), policyScript(false)])
  // Declined; or it ran, and the policy is as it was.
  const wasnt = /wasn't changed/
  await assert.rejects(keepBothConnections(true, declined, exits(1)), wasnt)
  await assert.rejects(keepBothConnections(true, agreed, exits(1)), wasnt)
  await assert.rejects(keepBothConnections(false, agreed, windows({ reg: POLICY('0x0') })), wasnt)
})

/** A phone (number 31) plugged in beside Wi-Fi. */
const METRICS = (phoneMetric: number): string =>
  `
Idx     Met         MTU          State                Name
---  ----------  ----------  ------------  ---------------------------
  1          75  4294967295  connected     Loopback Pseudo-Interface 1
 22          10        1500  disconnected  VPN
  4          40        1500  connected     Wi-Fi
 31${String(phoneMetric).padStart(12)}        1500  connected     Ethernet 3

`.replace(/\n/g, '\r\n')

test('a phone is put behind the other connections by its number, and that is checked', async () => {
  assert.deepEqual(
    [...parseMetrics(METRICS(25))],
    [
      [1, 75],
      [22, 10],
      [4, 40],
      [31, 25]
    ]
  )
  const scripts: string[] = []
  const agreed = async (script: string): Promise<void> => void scripts.push(script)
  await putBehindOthers(31, true, agreed, windows({ netsh: METRICS(500) }))
  await putBehindOthers(31, false, agreed, windows({ netsh: METRICS(25) }))
  assert.deepEqual(scripts, [
    'Set-NetIPInterface -InterfaceIndex 31 -InterfaceMetric 500',
    'Set-NetIPInterface -InterfaceIndex 31 -AutomaticMetric Enabled'
  ])
  const wasnt = /wasn't changed/
  await assert.rejects(putBehindOthers(31, true, agreed, windows({ netsh: METRICS(25) })), wasnt)
  await assert.rejects(putBehindOthers(31, false, agreed, windows({ netsh: METRICS(500) })), wasnt)
  // Unplugged meanwhile, or no answer.
  await assert.rejects(putBehindOthers(33, true, agreed, windows({ netsh: METRICS(25) })), wasnt)
  await assert.rejects(putBehindOthers(31, true, agreed, exits(1)), wasnt)
  // Only ever a number: this runs as administrator.
  for (const index of [0, -1, 1.5, NaN, '31; calc' as unknown as number]) {
    assert.throws(() => metricScript(index, true), /Not an adapter/)
  }
})

test(
  'Windows answers: its policy and metrics are read, and the scripts are PowerShell',
  { skip: process.platform !== 'win32' && 'Windows only' },
  async () => {
    assert.equal(typeof (await keepsOneConnection()), 'boolean')
    const metrics = await runCommand('netsh', ['interface', 'ipv4', 'show', 'interfaces'])
    // The loopback adapter is always the first.
    assert.ok(parseMetrics(metrics).has(1), metrics)
    // Read, never run.
    const scripts = [policyScript(true), policyScript(false), metricScript(31, true)].join('\n')
    const errors = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '$e = $null; $null = [Management.Automation.Language.Parser]::ParseInput($env:SCRIPTS, [ref]$null, [ref]$e); $e | ForEach-Object { $_.Message }'
      ],
      { env: { ...process.env, SCRIPTS: scripts }, windowsHide: true, encoding: 'utf8' }
    )
    assert.equal(errors, '')
  }
)

// --- The connection everything else uses --------------------------------------------------------

test('a VPN in charge is found, whichever way it takes over', async () => {
  const vpn = net('VPN', '10.8.0.6', { kind: 'other', virtual: true })
  const networks = [wifi, cable, phone, vpn]
  const table = (rows: string[]): string =>
    [
      'Active Routes:',
      'Network Destination        Netmask          Gateway       Interface  Metric',
      '          0.0.0.0          0.0.0.0      192.168.1.1     192.168.1.23     45',
      ...rows,
      '        127.0.0.0        255.0.0.0         On-link         127.0.0.1    331',
      '      192.168.1.0    255.255.255.0         On-link      192.168.1.23    301',
      '    192.168.100.0    255.255.255.0         On-link     192.168.100.2    281',
      '  255.255.255.255  255.255.255.255         On-link      192.168.1.23    301',
      '===========================================================================',
      'Persistent Routes:',
      '  Network Address          Netmask  Gateway Address  Metric',
      '          0.0.0.0          0.0.0.0         10.8.0.5       1'
    ].join('\r\n')
  const cases: Array<[string, string[], { routed: string[]; main: string; vpn: boolean }]> = [
    ['no VPN', [], { routed: ['Wi-Fi'], main: 'Wi-Fi', vpn: false }],
    [
      'a phone takes over the moment it is plugged in',
      ['          0.0.0.0          0.0.0.0      10.62.7.201      10.62.7.130     25'],
      { routed: ['Wi-Fi', 'Ethernet 3'], main: 'Ethernet 3', vpn: false }
    ],
    [
      'a default route of its own, which goes straight out (WireGuard)',
      ['          0.0.0.0          0.0.0.0         On-link          10.8.0.6      5'],
      { routed: ['Wi-Fi', 'VPN'], main: 'VPN', vpn: true }
    ],
    [
      "the same in Chinese, whose word for it isn't On-link",
      ['          0.0.0.0          0.0.0.0            在链路上          10.8.0.6      5'],
      { routed: ['Wi-Fi', 'VPN'], main: 'VPN', vpn: true }
    ],
    [
      'the internet in two halves (OpenVPN), which win whatever their metric',
      [
        '          0.0.0.0        128.0.0.0         10.8.0.5          10.8.0.6    259',
        '        128.0.0.0        128.0.0.0         10.8.0.5          10.8.0.6    259'
      ],
      { routed: ['Wi-Fi'], main: 'VPN', vpn: true }
    ],
    [
      'the internet in pieces, around the local networks',
      [
        '        128.0.0.0        224.0.0.0         On-link          10.8.0.6      5',
        '        192.0.0.0        255.0.0.0         On-link          10.8.0.6      5'
      ],
      { routed: ['Wi-Fi'], main: 'VPN', vpn: true }
    ],
    [
      'a VPN that is only for the office',
      ['         10.0.0.0        255.0.0.0         10.8.0.5          10.8.0.6      5'],
      { routed: ['Wi-Fi'], main: 'Wi-Fi', vpn: false }
    ],
    [
      'a VPN waiting behind the other connections',
      ['          0.0.0.0          0.0.0.0         10.8.0.5          10.8.0.6    281'],
      { routed: ['Wi-Fi', 'VPN'], main: 'Wi-Fi', vpn: false }
    ]
  ]
  for (const [name, rows, expected] of cases) {
    const routes = await readDefaultRoutes(networks, windows({ route: table(rows) }), 'win32')
    assert.deepEqual([...(routes?.routed ?? [])].sort(), expected.routed.sort(), name)
    assert.equal(routes?.main, expected.main, name)
    assert.equal(vpnInCharge(networks, routes), expected.vpn ? vpn : null, name)
  }
  // Offline; and no answer, which is something else: then every network is a candidate.
  const offline = await readDefaultRoutes(networks, windows({ route: '' }), 'win32')
  assert.deepEqual(offline, { routed: new Set(), main: null })
  assert.equal(await readDefaultRoutes(networks, windows({}), 'win32'), null)
  assert.equal(vpnInCharge(networks, null), null)
})
