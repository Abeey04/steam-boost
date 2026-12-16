import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { NetworkInterfaceInfo } from '../src/shared/network'
import type { CommandRunner } from '../src/main/network/commands'
import { parseArp, readConnectionDetails, usableDnsServers } from '../src/main/network/details'
import { sharedLines, type SharedLine } from '../src/main/network/lines'
import { parseIpconfig } from '../src/main/network/windowsAdapters'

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

const ROUTES = `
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
        [cabled, '192.168.1.1', theirs],
        [net('Wi-Fi 2', '192.168.1.41', { kind: 'wifi' }), '192.168.1.1', null]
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
