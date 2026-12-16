// Adapted from Plexo (https://github.com/anmolkapil/plexo): MIT License, Copyright (c) 2026
// Anmol Kapil. See LICENSE.

import { execFile } from 'node:child_process'
import { networkInterfaces, type NetworkInterfaceInfo as OsAddress } from 'node:os'
import { promisify } from 'node:util'
import type {
  NetworkAddress,
  NetworkInterfaceInfo,
  NetworkInterfaceKind
} from '../../shared/network'
import { testInterfaces } from '../testSeams'
import { classifyAdapter, isSharedSwitch, isVirtual } from './names'
import { windowsAdapters, type WindowsAdapter } from './windowsAdapters'

const execFileAsync = promisify(execFile)
const DISCOVERY_TIMEOUT_MS = 5000

/**
 * macOS device names (en0, en1, ...) don't say what they are. `networksetup`
 * knows the human-readable "Hardware Port" for each device (Wi-Fi, iPhone USB,
 * Thunderbolt Bridge, ...), which is what lets us label a USB-tethered phone
 * as such instead of just "en6".
 */
async function getMacHardwarePortNames(): Promise<Map<string, string>> {
  const deviceToName = new Map<string, string>()
  if (process.platform !== 'darwin') return deviceToName
  try {
    const { stdout } = await execFileAsync('networksetup', ['-listallhardwareports'], {
      timeout: DISCOVERY_TIMEOUT_MS
    })
    // Each block is "Hardware Port: Wi-Fi", "Device: en0", "Ethernet Address: …", always in that
    // order. Read by position, not by label: a Mac in another language translates the labels
    // ("Matériel") as well as the names ("WLAN"), and matching English found nothing there.
    for (const block of stdout.split(/\n\s*\n/)) {
      const [port, device] = block
        .split('\n')
        .filter((line) => line.includes(':'))
        .map((line) => line.slice(line.indexOf(':') + 1).trim())
      // A BSD device name (en0, bridge0) is how a real block is told from the trailing VLAN list.
      if (port && device && /^[a-z]+\d+$/.test(device)) deviceToName.set(device, port)
    }
  } catch {
    // networksetup missing or failed — callers fall back to raw device names.
  }
  return deviceToName
}

/** Linux names a device by what it is, in systemd's predictable names (wlp2s0, enp3s0,
 * enp0s20f0u1, enx3a5b0c1d2e4f) or the older ones (wlan0, eth0, usb0): wl is Wi-Fi; a USB port in
 * the path (…u1), a MAC-based name (enx) or usb is a USB adapter, which a tethered phone is; en and
 * eth are Ethernet. There's no name lookup to read instead, as macOS and Windows have. */
function classifyLinuxDevice(device: string): NetworkInterfaceKind {
  if (/^wl/.test(device)) return 'wifi'
  if (/^usb|^enx|^en\w*u\d/.test(device)) return 'usb'
  if (/^(en|eth)/.test(device)) return 'ethernet'
  if (/^(br|virbr)/.test(device)) return 'bridge'
  return 'other'
}

/** Computes the CIDR subnet (e.g. "192.168.1.0/24") from an IPv4 address and netmask. */
export function ipv4Subnet(address: string, netmask: string): string | null {
  const ipParts = address.split('.').map(Number)
  const maskParts = netmask.split('.').map(Number)
  if (ipParts.length !== 4 || maskParts.length !== 4) return null
  if (
    ipParts.some((p) => isNaN(p) || p < 0 || p > 255) ||
    maskParts.some((p) => isNaN(p) || p < 0 || p > 255)
  ) {
    return null
  }
  const subnetParts = ipParts.map((part, i) => part & maskParts[i])
  const maskBits =
    maskParts
      .map((b) => b.toString(2).padStart(8, '0'))
      .join('')
      .split('1').length - 1
  return `${subnetParts.join('.')}/${maskBits}`
}

/** The addresses a connection can be made from: not loopback's, nor the made-up ones an adapter has
 * until a network gives it one. */
function usableAddresses(addresses: readonly OsAddress[]): NetworkAddress[] {
  return addresses
    .filter(
      (addr) =>
        !addr.internal &&
        (addr.family === 'IPv4' || addr.family === 'IPv6') &&
        !addr.address.startsWith('169.254.') &&
        !addr.address.toLowerCase().startsWith('fe80:')
    )
    .map((addr) => ({
      address: addr.address,
      family: addr.family === 'IPv6' ? 6 : 4,
      netmask: addr.netmask,
      subnet:
        addr.family === 'IPv4' && addr.netmask
          ? (ipv4Subnet(addr.address, addr.netmask) ?? undefined)
          : undefined
    }))
}

/** What the OS calls each device, looked up again only when the set of devices changes: it
 * takes a child process, while the addresses themselves are one cheap system call. */
let labels: {
  devices: string
  lookup: Promise<[Map<string, string>, Map<string, WindowsAdapter>]>
} | null = null

/** Windows' adapters by their aliases ("Wi-Fi", "Ethernet 2"), which are Node's interface names and
 * what Windows shows people. */
async function adaptersByName(
  active: Parameters<typeof windowsAdapters>[0]
): Promise<Map<string, WindowsAdapter>> {
  if (process.platform !== 'win32') return new Map()
  return new Map((await windowsAdapters(active)).map((adapter) => [adapter.name, adapter]))
}

/**
 * Active non-loopback interfaces, with every usable local address on each device.
 */
export async function listActiveInterfaces(): Promise<NetworkInterfaceInfo[]> {
  const overridden = testInterfaces()
  if (overridden) return overridden

  const active = Object.entries(networkInterfaces())
    .map(([id, all]) => ({ id, all: all ?? [], addresses: usableAddresses(all ?? []) }))
    .filter(({ addresses }) => addresses.length > 0)
  const devices = active
    .map(({ id }) => id)
    .sort()
    .join('\n')
  if (labels?.devices !== devices) {
    labels = { devices, lookup: Promise.all([getMacHardwarePortNames(), adaptersByName(active)]) }
  }
  const [hardwarePorts, adapters] = await labels.lookup

  return active.map(({ id, all, addresses }) => {
    const hardwareName = hardwarePorts.get(id)
    const adapter = adapters.get(id)
    const mac = all.find((addr) => addr.mac && addr.mac !== '00:00:00:00:00:00')?.mac
    const scope = all.find((addr) => addr.family === 'IPv6' && addr.scopeid > 0)
    const info: NetworkInterfaceInfo = {
      id,
      device: id,
      // What the OS shows people: macOS's hardware port ("Wi-Fi", "iPhone USB"), else the device —
      // on Windows its alias ("Wi-Fi", "Ethernet 2"), on Linux its name (wlp2s0).
      displayName: hardwareName ?? id,
      description: adapter?.description || hardwareName,
      addresses,
      kind:
        process.platform === 'linux'
          ? classifyLinuxDevice(id)
          : classifyAdapter(adapter?.description || hardwareName || id, { ...adapter, mac }),
      index: adapter?.index ?? (scope?.family === 'IPv6' ? scope.scopeid : undefined),
      mac
    }
    if (isVirtual(info) && !isSharedSwitch(adapter?.description ?? '', adapter?.gateways ?? []))
      info.virtual = true
    return info
  })
}

const POLL_MS = 1000

/**
 * The computer's networks, kept current: nothing tells a process when a network appears, drops
 * or gets a new address, so it looks every second. `onChange` hears of every change.
 */
export class NetworkMonitor {
  private list: NetworkInterfaceInfo[] | null = null
  private polling: Promise<NetworkInterfaceInfo[]> = Promise.resolve([])

  constructor(private readonly onChange: (networks: NetworkInterfaceInfo[]) => void) {
    void this.refresh()
    setInterval(() => void this.refresh(), POLL_MS).unref()
  }

  /** Null until the first look has finished. */
  get current(): NetworkInterfaceInfo[] | null {
    return this.list
  }

  find(id: string): NetworkInterfaceInfo | undefined {
    return this.list?.find((iface) => iface.id === id)
  }

  /** Looks now, rather than at the next poll. Looks run one at a time, so the last word is
   * always the newest. */
  refresh(): Promise<NetworkInterfaceInfo[]> {
    this.polling = this.polling
      .catch(() => [])
      .then(async () => {
        const next = await listActiveInterfaces().catch(() => this.list ?? [])
        if (JSON.stringify(next) !== JSON.stringify(this.list)) {
          this.list = next
          this.onChange(next)
        }
        return next
      })
    return this.polling
  }
}
