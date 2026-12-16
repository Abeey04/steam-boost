import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { test } from 'node:test'
import { promisify } from 'node:util'
import type { NetworkInterfaceInfo } from '../src/shared/network'
import type { CommandRunner } from '../src/main/network/commands'
import { listActiveInterfaces } from '../src/main/network/interfaces'
import {
  classifyAdapter,
  friendlyName,
  isSharedSwitch,
  isTether,
  isVirtual
} from '../src/main/network/names'
import {
  parseIpconfig,
  parseWindowsAdapters,
  windowsAdapters
} from '../src/main/network/windowsAdapters'

// What each adapter is: a phone, Wi-Fi, Ethernet or a VPN, from what the OS calls it. The names and
// drivers are out of the driver files that come with Windows, as far as they have them; the rest,
// VPNs and translated names for the most part, are from memory.

const net = (id: string, more: Partial<NetworkInterfaceInfo> = {}): NetworkInterfaceInfo => ({
  id,
  device: id,
  displayName: id,
  addresses: [{ address: '10.0.0.2', family: 4 }],
  kind: 'ethernet',
  ...more
})

/** Windows' description, interface type and driver; then the kind, and what else it is. */
const WINDOWS_ADAPTERS: Array<
  [string, number, string | null, NetworkInterfaceInfo['kind'], ('phone' | 'virtual')?]
> = [
  // Phones. Windows translates the RNDIS name; the driver's is the same everywhere.
  ['Remote NDIS based Internet Sharing Device #2', 6, 'usbrndis6', 'usb', 'phone'],
  ['Remote NDIS Compatible Device', 6, 'usbrndis6', 'usb', 'phone'],
  ['基于远程 NDIS 的 Internet 共享设备', 6, 'usbrndis6', 'usb', 'phone'],
  ['Устройство общего доступа к Интернету', 6, 'usbrndis6', 'usb', 'phone'],
  ['SAMSUNG Mobile USB Remote NDIS Network Device', 6, 'ssudrmnet', 'usb', 'phone'],
  ['Apple Mobile Device Ethernet', 6, 'Netaapl', 'usb', 'phone'],
  // Mobile modems: a data plan too. One calls itself Wireless.
  ['Generic Mobile Broadband Adapter', 243, 'wmbclass', 'usb', 'phone'],
  ['Dell Wireless 5811e Gobi(TM) 4G LTE Mobile Broadband Card', 243, 'qcusbwwan', 'usb', 'phone'],
  ['Intel(R) 5G Solution 5000', 244, 'mtkmbb', 'usb', 'phone'],
  ['Fibocom L850-GL', 243, 'wmbclass', 'usb', 'phone'],
  // Wi-Fi, USB sticks included.
  ['Intel(R) Wi-Fi 6E AX211 160MHz', 71, 'Netwtw14', 'wifi'],
  ['Killer(R) Wi-Fi 7 BE1750x 320MHz Wireless Network Adapter', 71, 'Netwaw16', 'wifi'],
  ['MediaTek Wi-Fi 6E MT7922 (RZ616) 160MHz PCIe Adapter', 71, 'mtkwlex', 'wifi'],
  ['Realtek 8811CU Wireless LAN 802.11ac USB NIC', 71, 'RtlWlanu', 'wifi'],
  ['Broadcom 802.11ac Network Adapter', 71, 'BCM43XX', 'wifi'],
  ['AC1300 USB Adapter', 71, 'RtlWlanu', 'wifi'],
  // Ethernet, whose names often don't say so; USB adapters and docks are no phones.
  ['Realtek PCIe GbE Family Controller', 6, 'rt640x64', 'ethernet'],
  ['Realtek Gaming 2.5GbE Family Controller', 6, 'rt25cx21', 'ethernet'],
  ['Intel(R) Ethernet Controller I226-V', 6, 'e2fn', 'ethernet'],
  ['Intel(R) 82579LM Gigabit Network Connection', 6, 'e1i68x64', 'ethernet'],
  ['Killer E3100G 2.5 Gigabit Ethernet Controller', 6, 'rt640x64', 'ethernet'],
  ['Marvell AQtion 10Gbit Network Adapter', 6, 'aqnic650', 'ethernet'],
  ['Realtek PCIe GBE Family Controller (NDIS 6.40)', 6, 'rt640x64', 'ethernet'],
  ['QLogic BCM5709C Gigabit Ethernet (NDIS VBD Client)', 6, 'l2nd0', 'ethernet'],
  ['Cisco 10GigE BCM57712 (VF nw8 NDIS VBD Client)', 6, 'l2nd0', 'ethernet'],
  ['Realtek USB GbE Family Controller', 6, 'rtux64w10', 'ethernet'],
  ['ASIX USB to Gigabit Ethernet Family Adapter', 6, 'AX88179', 'ethernet'],
  ['Surface Ethernet Adapter', 6, 'rtucx21x64', 'ethernet'],
  ['Red Hat VirtIO Ethernet Adapter', 6, 'netkvm', 'ethernet'],
  // Windows inside a virtual machine: its one line. And a team, or a bridge, of real adapters.
  ['Microsoft Hyper-V Network Adapter', 6, 'netvsc', 'ethernet'],
  ['Microsoft Network Adapter Multiplexor Driver', 6, 'NdisImPlatformMp', 'ethernet'],
  ['MAC Bridge Miniport', 6, 'BridgeMP', 'ethernet'],
  // A phone over Bluetooth, which says it's Ethernet.
  ['Bluetooth Device (Personal Area Network)', 6, 'BthPan', 'other'],
  ['Bluetooth-Gerät (PAN)', 6, 'BthPan', 'other'],
  // Virtual machines, containers and VPNs.
  ['Hyper-V Virtual Ethernet Adapter #2', 6, 'VMSNPXYMP', 'ethernet', 'virtual'],
  ['VirtualBox Host-Only Ethernet Adapter', 6, 'VBoxNetAdp', 'ethernet', 'virtual'],
  ['VMware Virtual Ethernet Adapter for VMnet8', 6, 'VMnetAdapter', 'ethernet', 'virtual'],
  ['Microsoft Wi-Fi Direct Virtual Adapter #2', 71, 'vwifimp', 'wifi', 'virtual'],
  ['TAP-Windows Adapter V9', 6, 'tap0901', 'other', 'virtual'],
  ['ExpressVPN TUN Driver', 53, 'expressvpntun', 'other', 'virtual'],
  ['ExpressVPN TAP Adapter', 6, 'tapexpressvpn', 'other', 'virtual'],
  ['NordLynx Tunnel', 53, 'nlwt', 'other', 'virtual'],
  ['OpenVPN Data Channel Offload', 53, 'ovpn-dco', 'other', 'virtual'],
  ['WireGuard Tunnel', 53, 'wireguard', 'other', 'virtual'],
  ['Tailscale Tunnel', 53, 'wintun', 'other', 'virtual'],
  ['Cloudflare WARP Interface Tunnel', 53, 'wintun', 'other', 'virtual'],
  ['ZeroTier Virtual Port', 6, 'zttap300', 'other', 'virtual'],
  ['Private Internet Access Network Adapter', 6, 'tap-pia-0901', 'other', 'virtual'],
  ['Windscribe Windtun420', 53, 'windtun420', 'other', 'virtual'],
  ['Kaspersky Security Data Escort Adapter', 6, 'kltap', 'other', 'virtual'],
  ['Kerio Virtual Network Adapter', 6, 'kvnet', 'other', 'virtual'],
  ['SonicWall Virtual NIC', 6, 'SWVNIC', 'other', 'virtual'],
  ['Zscaler Network Adapter 1.0.2.0', 53, 'ztap', 'other', 'virtual'],
  ['LogMeIn Hamachi Virtual Ethernet Adapter', 6, 'Hamachi', 'ethernet', 'virtual'],
  ['Famatech Radmin VPN Ethernet Adapter', 6, 'RvNetMP60', 'ethernet', 'virtual'],
  ['Cisco AnyConnect Virtual Miniport Adapter for Windows x64', 6, 'vpnva', 'other', 'virtual'],
  ['Fortinet Virtual Ethernet Adapter (NDIS 6.30)', 6, 'ftvnic', 'ethernet', 'virtual'],
  ['Microsoft KM-TEST Loopback Adapter', 6, 'kmloop', 'other', 'virtual']
]

test('Windows adapters are told apart by what they say they are, in any language', () => {
  for (const [description, type, service, kind, also] of WINDOWS_ADAPTERS) {
    assert.equal(classifyAdapter(description, { type, service }), kind, description)
    const iface = net('Ethernet 7', { kind, description })
    assert.equal(isVirtual(iface), also === 'virtual', `${description}: virtual`)
    const known = { ...iface, virtual: also === 'virtual' }
    assert.equal(isTether(known), also === 'phone', `${description}: phone`)
  }
})

test('the driver a newer phone and some Ethernet adapters share: the phone made up its address', () => {
  const ncm = { type: 6, service: 'UsbNcm' }
  const [madeUp, assigned] = ['3a:5b:42:00:0f:09', '00:0e:c6:00:0f:0a']
  const told = (facts: Parameters<typeof classifyAdapter>[1], mac: string): unknown[] => {
    const description = 'UsbNcm Host Device'
    const kind = classifyAdapter(description, { ...facts, mac })
    const iface = net('Ethernet 3', { kind, description, mac })
    return [kind, isTether(iface), friendlyName(iface)]
  }
  assert.deepEqual(told(ncm, madeUp), ['usb', true, 'Phone (USB tethering)'])
  assert.deepEqual(told(ncm, assigned), ['ethernet', false, 'Ethernet'])
  // Android says it's metered as it hands out an address; an adapter's network doesn't.
  const metered = { ...ncm, dhcpMetered: true }
  assert.deepEqual(told(metered, assigned), ['usb', true, 'Phone (USB tethering)'])
  // Without PowerShell there's no driver to go by, only the name.
  assert.deepEqual(told({}, madeUp), ['usb', true, 'Phone (USB tethering)'])
  assert.deepEqual(told({}, assigned), ['ethernet', false, 'Ethernet'])
})

test('macOS ports, and Linux names, which only the hardware address can settle', () => {
  const ports: Array<[string, NetworkInterfaceInfo['kind']]> = [
    ['Wi-Fi', 'wifi'],
    ['iPhone USB', 'usb'],
    ['USB 10/100/1000 LAN', 'ethernet'],
    ['Thunderbolt Ethernet Slot 1', 'ethernet'],
    ['Thunderbolt Bridge', 'bridge'],
    ['Bluetooth PAN', 'other'],
    ['utun3', 'other']
  ]
  for (const [port, kind] of ports) assert.equal(classifyAdapter(port), kind, port)
  const linux = (mac?: string): boolean => isTether(net('enp0s20f0u1', { kind: 'usb', mac }))
  assert.equal(linux('3a:5b:42:00:0f:09'), true)
  assert.equal(linux('00:0e:c6:00:0f:0a'), false)
  assert.equal(linux(), false)
})

test('a phone and a modem are called what they are, and a shared Hyper-V switch is a real line', () => {
  const modem = net('Ethernet 3', { kind: 'usb' })
  const named = (description: string): string => friendlyName({ ...modem, description })
  assert.equal(named('Generic Mobile Broadband Adapter'), 'Mobile broadband')
  const cellular = { ...modem, displayName: 'Cellular', description: 'Fibocom L850-GL' }
  assert.equal(friendlyName(cellular), 'Mobile broadband')
  assert.equal(named('基于远程 NDIS 的 Internet 共享设备'), 'Phone (USB tethering)')
  assert.equal(named('Устройство общего доступа к Интернету'), 'Phone (USB tethering)')
  // "vEthernet (External)" has the PC's address and router; "vEthernet (WSL)" has no router.
  assert.equal(isSharedSwitch('Hyper-V Virtual Ethernet Adapter #3', ['192.168.1.1']), true)
  assert.equal(isSharedSwitch('Hyper-V Virtual Ethernet Adapter', []), false)
  assert.equal(isSharedSwitch('TAP-Windows Adapter V9', ['10.8.0.1']), false)
})

test("Windows' answer is read whole, or with parts missing", () => {
  const [wifi, cable] = parseWindowsAdapters(
    JSON.stringify([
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
      { name: 'Ethernet', dhcpMetered: 1, dhcpGateway: 'C0-A8-01-01' }
    ])
  )
  assert.deepEqual(wifi, {
    name: 'Wi-Fi',
    description: 'Intel(R) Wi-Fi 6E AX211 160MHz',
    type: 71,
    index: 4,
    service: 'Netwtw14',
    gateways: ['192.168.1.1'],
    dnsServers: ['198.51.100.2', '198.51.100.4'],
    cost: 1,
    dhcpMetered: false,
    dhcpGateway: { address: '192.168.1.1', mac: 'a4:12:42:00:0f:01' }
  })
  assert.equal(cable.dhcpMetered, true)
  assert.equal(cable.dhcpGateway, null)
  // One adapter alone, with a byte-order mark in front.
  const [only] = parseWindowsAdapters('\uFEFF{"name":"Wi-Fi","dnsServers":"1.1.1.1","cost":null}')
  assert.deepEqual([only.dnsServers, only.gateways, only.cost], [['1.1.1.1'], [], null])
})

test('without PowerShell, a phone and a VPN are still told by their descriptions', async () => {
  const ipconfig = [
    'Windows IP Configuration',
    '',
    '   Host Name . . . . . . . . . . . . : PC',
    '',
    'Ethernet adapter Ethernet 3:',
    '',
    '   Connection-specific DNS Suffix  . : ',
    '   Description . . . . . . . . . . . : Remote NDIS based Internet Sharing Device',
    '   Physical Address. . . . . . . . . : 02-12-42-00-0F-07',
    '   IPv4 Address. . . . . . . . . . . : 10.62.7.130(Preferred) ',
    '',
    'Unknown adapter Ethernet 4:',
    '',
    '   Connection-specific DNS Suffix  . : ',
    '   Description . . . . . . . . . . . : TAP-Windows Adapter V9',
    '   Physical Address. . . . . . . . . : 00-FF-42-00-0F-04',
    '   IPv4 Address. . . . . . . . . . . : 10.8.0.6(Preferred) '
  ].join('\r\n')
  assert.equal(parseIpconfig(ipconfig).length, 3)
  const networks = [
    net('Ethernet 3', { addresses: [{ address: '10.62.7.130', family: 4 }] }),
    net('Ethernet 4', { addresses: [{ address: '10.8.0.6', family: 4 }] })
  ]
  // Blocked outright; then locked down, where the script runs and can look at nothing.
  for (const answer of [Promise.reject(new Error('blocked')), Promise.resolve('[]')]) {
    answer.catch(() => {})
    const adapters = await windowsAdapters(networks, (file) =>
      file === 'ipconfig' ? Promise.resolve(ipconfig) : answer
    )
    assert.deepEqual(
      adapters.map(({ name, description }) => [name, classifyAdapter(description)]),
      [
        ['Ethernet 3', 'usb'],
        ['Ethernet 4', 'other']
      ]
    )
    assert.equal(isVirtual(net('Ethernet 4', { description: adapters[1].description })), true)
  }
})

test(
  'Windows answers: the script runs, and knows every adapter in use here',
  { skip: process.platform !== 'win32' && 'PowerShell runs on Windows' },
  async () => {
    const networks = await listActiveInterfaces()
    const patient: CommandRunner = async (file, args) =>
      (await promisify(execFile)(file, args, { windowsHide: true, timeout: 60_000 })).stdout
    const adapters = await windowsAdapters(networks, patient)
    for (const { id } of networks) {
      const adapter = adapters.find((entry) => entry.name === id)
      // Only the script knows the type: without PowerShell it's null.
      assert.equal(typeof adapter?.type, 'number', id)
      assert.notEqual(adapter?.description, '', id)
    }
  }
)
