// The networks the OS reports (main/network/interfaces.ts), as the app passes them around.

/** 'usb' is a phone tethered over USB, or a mobile modem: a line with a data plan of its own. A USB
 * Ethernet adapter is 'ethernet', except on Linux, whose names don't tell the two apart. 'bridge'
 * has no line of its own. */
export type NetworkInterfaceKind = 'wifi' | 'usb' | 'ethernet' | 'bridge' | 'other'
export type IpFamily = 4 | 6

export interface NetworkAddress {
  address: string
  family: IpFamily
  netmask?: string
  subnet?: string
}

export interface NetworkInterfaceInfo {
  /** Stable identifier: the OS device name. On Windows that's the adapter's alias ("Wi-Fi",
   * "Ethernet 3"), on macOS en0, on Linux wlp2s0. */
  id: string
  device: string
  /** What the OS shows people: the alias on Windows, the hardware port on macOS ("iPhone USB"). */
  displayName: string
  /** What the adapter is, where the OS says: Windows' description ("Remote NDIS based Internet
   * Sharing Device"), macOS's hardware port. Linux has none. */
  description?: string
  addresses: NetworkAddress[]
  kind: NetworkInterfaceKind
  /** For a virtual machine, a container or a VPN (main/network/names.ts): off until switched on. */
  virtual?: boolean
  /** The DNS servers the OS uses on it, when known: the engine asks them, over it, where its
   * downloads should come from. */
  dnsServers?: string[]
  mac?: string
  /** The OS's number for it, which a change to its settings names it by (windowsPolicy.ts). */
  index?: number
}
