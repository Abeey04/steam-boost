import type { NetworkInterfaceInfo, NetworkInterfaceKind } from '../../shared/network'

// What the window calls each network. The OS names them after their adapters ("Ethernet 3" is
// how Windows shows a phone tethered over USB); people know them by what they plugged in.

const IPHONE = /iphone|ipad|apple mobile device/i
/** Android's USB tethering, RNDIS, which Windows names in its own language ("基于远程 NDIS 的
 * Internet 共享设备"). Not in brackets: many Ethernet cards' names end in "(NDIS VBD Client)", or in
 * "(NDIS 6.30)", their driver's version. */
const ANDROID = /(?<!\([^)]*)ndis|internet sharing|android/i
/** What newer Androids use instead. So do some USB Ethernet adapters that need no driver. */
const NCM = /usbncm/i
/** A mobile modem, built in or on a stick: a line with a data plan of its own, as a phone is. */
const MODEM = /mobile broadband|\bcellular\b|\bwwan\b|\blte\b|\b5g (modem|module|solution)/i
const WIRED = /ethernet|\blan\b|\bgbe\b|gigabit/i
/** The Windows drivers phones use, named the same in every language: usbrndis6, Netaapl. */
const PHONE_DRIVER = /^(usbrndis|usb_rndis|rndis|netaapl)/i

/** Adapters for virtual machines, containers and VPNs, from what Windows calls them (WSL and
 * Hyper-V switches, VirtualBox, VMware, TAP, WireGuard, Tailscale, ZeroTier, …). Not "Microsoft
 * Hyper-V Network Adapter", which is how Windows inside a virtual machine sees its one line. */
const VIRTUAL_DESCRIPTION =
  /hyper-v(?! network adapter)|virtualbox|vmware|parallels|docker|wsl|\btap\b|\btun\b|windtun|wintun|wireguard|tailscale|zerotier|nordlynx|mullvad|hamachi|radmin|anyconnect|globalprotect|pangp|fortinet|forticlient|zscaler|sonicwall|netextender|private internet access|data escort|npcap|loopback|virtual (ethernet|adapter|miniport|port|network|nic)|tunnel|vpn/i
/** The same on macOS and Linux, from the device's name: utun0, wg0, docker0, vboxnet0, … */
const VIRTUAL_DEVICE =
  /^(utun|ipsec|tun|tap|wg|tailscale|zt|docker|br-|veth|virbr|vboxnet|vmnet|lxcbr|lxdbr|cni|flannel|podman|awdl|llw|anpi|vethernet)/i

/** A hardware address that was made up, as a phone does for its end of the USB cable. An adapter's
 * own is assigned to its maker, which the second digit tells. */
const isMadeUp = (mac: string | undefined): boolean => /^.[26ae]:/i.test(mac ?? '')

const wordsFor = (iface: Pick<NetworkInterfaceInfo, 'displayName' | 'description'>): string =>
  `${iface.description ?? ''} ${iface.displayName}`

/** What else is known about an adapter: on Windows, its interface type (.NET's
 * NetworkInterfaceType), its driver, and whether the network it's on called itself metered. */
interface AdapterFacts {
  type?: number | null
  service?: string | null
  dhcpMetered?: boolean
  mac?: string
}

/** What kind of network an adapter is, from what Windows or macOS calls it and the `facts`. 'usb'
 * is a phone or a mobile modem, never a USB Ethernet adapter or dock: that's Ethernet like any
 * other. */
export function classifyAdapter(
  description: string,
  { type = null, service = null, dhcpMetered = false, mac }: AdapterFacts = {}
): NetworkInterfaceKind {
  if (PHONE_DRIVER.test(service ?? '') || IPHONE.test(description) || ANDROID.test(description))
    return 'usb'
  if (NCM.test(service ?? '') || NCM.test(description))
    return dhcpMetered || isMadeUp(mac) ? 'usb' : 'ethernet'
  // Before Wi-Fi: "Dell Wireless 5811e … 4G LTE Mobile Broadband Card" is a modem.
  if (type === 243 || type === 244 || MODEM.test(description)) return 'usb'
  if (type === 71 || /wi-?fi|wireless|wlan|802\.11|airport/i.test(description)) return 'wifi'
  if (/bluetooth/i.test(description) || /^bthpan$/i.test(service ?? '')) return 'other'
  // macOS's bridges have no line of their own. One on Windows has taken over its adapters' address
  // and way out, so it's the line.
  if (/bridge/i.test(description)) return type === null ? 'bridge' : 'ethernet'
  if (WIRED.test(description)) return 'ethernet'
  return type === 6 && !VIRTUAL_DESCRIPTION.test(description) ? 'ethernet' : 'other'
}

/** Whether `iface` is a phone or a mobile modem: on mobile data, so metered unless something says
 * otherwise. */
export function isTether(
  iface: Pick<NetworkInterfaceInfo, 'kind' | 'displayName' | 'description' | 'virtual' | 'mac'>
): boolean {
  if (iface.virtual) return false
  const words = wordsFor(iface)
  if (IPHONE.test(words) || ANDROID.test(words) || MODEM.test(words)) return true
  if (iface.kind !== 'usb') return false
  // Linux names a phone and a USB Ethernet adapter alike, and describes neither. The description,
  // not the name it goes by: Windows calls a phone "Ethernet 3".
  return iface.description === undefined ? isMadeUp(iface.mac) : !WIRED.test(iface.description)
}

/** Whether `iface` reaches a virtual machine, a container or a VPN rather than a line of its own.
 * Those start switched off: a VPN with a way to the internet would otherwise carry Steam's
 * downloads too, slowly. */
export function isVirtual(
  iface: Pick<NetworkInterfaceInfo, 'device' | 'displayName' | 'description'>
): boolean {
  return VIRTUAL_DESCRIPTION.test(wordsFor(iface)) || VIRTUAL_DEVICE.test(iface.device)
}

/** A Hyper-V switch that shares a real adapter takes over its address and its way out, so it is this
 * computer's own line. One that only joins virtual machines has no router. */
export function isSharedSwitch(description: string, gateways: readonly string[]): boolean {
  return /^hyper-v virtual ethernet/i.test(description) && gateways.length > 0
}

/** The name to show for `iface` until someone gives it one of their own. */
export function friendlyName(iface: NetworkInterfaceInfo): string {
  // A WSL or Hyper-V switch says it's Ethernet; its own name ("vEthernet (WSL)") says more.
  if (iface.virtual || isVirtual(iface)) return iface.displayName
  const words = wordsFor(iface)
  if (IPHONE.test(words)) return 'iPhone (USB)'
  if (MODEM.test(words)) return 'Mobile broadband'
  if (isTether(iface)) return 'Phone (USB tethering)'
  if (iface.kind === 'usb') {
    // Linux names a device without saying what it is: there, a tethered phone and a USB
    // Ethernet adapter look alike.
    return iface.description === undefined ? 'Phone or USB adapter' : 'USB network adapter'
  }
  if (iface.kind === 'wifi') return 'Wi-Fi'
  if (iface.kind === 'ethernet') return 'Ethernet'
  return iface.displayName
}

/** Each network's name, by id. Two that would share one keep the OS's names instead, which tell
 * them apart ("Wi-Fi" and "Wi-Fi 2"). */
export function friendlyNames(ifaces: readonly NetworkInterfaceInfo[]): Map<string, string> {
  const names = new Map(ifaces.map((iface) => [iface.id, friendlyName(iface)]))
  const counts = new Map<string, number>()
  for (const name of names.values()) counts.set(name, (counts.get(name) ?? 0) + 1)
  for (const iface of ifaces) {
    if ((counts.get(friendlyName(iface)) ?? 0) > 1) names.set(iface.id, iface.displayName)
  }
  return names
}
