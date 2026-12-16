import { isIP } from 'node:net'
import type { NetworkInterfaceInfo } from '../../shared/network'
import { isDefaultRoute, parseRoutes } from '../steam/defaultRoutes'
import { runCommand, type CommandRunner } from './commands'

// Everything Steam Boost asks Windows about its adapters, in one PowerShell process: what each is,
// its DNS servers and gateway, and whether it's metered. It reads .NET, WinRT and the registry
// directly, under half a second in all, where Get-NetAdapter alone takes over one. It runs when the
// networks change, never on a timer, and everyone who asks about the same change shares it.

export interface WindowsAdapter {
  /** Its alias ("Ethernet 3"), which is Node's name for it. */
  name: string
  /** What it is, in Windows' language: "Remote NDIS based Internet Sharing Device". */
  description: string
  /** .NET's NetworkInterfaceType: 6 Ethernet, 71 Wi-Fi, 243 and 244 mobile broadband. */
  type: number | null
  /** Windows' number for it, which Set-NetIPInterface takes. */
  index: number | null
  /** Its driver's service ("usbrndis6"), the same whatever language Windows speaks. */
  service: string | null
  gateways: string[]
  dnsServers: string[]
  /** Windows' NetworkCostType: 0 unknown, 1 unrestricted, 2 fixed, 3 variable. */
  cost: number | null
  /** The network said it's metered as it handed out the address, which Android's hotspots do. */
  dhcpMetered: boolean
  /** The router that answered when the address was handed out: its address, and its MAC. */
  dhcpGateway: { address: string; mac: string } | null
}

const SCRIPT = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
  "$system = 'HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet'",
  "$class = $system + '\\Control\\Network\\{4D36E972-E325-11CE-BFC1-08002BE10318}\\'",
  '$cost = @{}',
  'try {',
  '  $info = [Windows.Networking.Connectivity.NetworkInformation, Windows.Networking.Connectivity, ContentType = WindowsRuntime]',
  '  foreach ($p in $info::GetConnectionProfiles()) {',
  '    if ($p.NetworkAdapter -and [int]$p.GetNetworkConnectivityLevel() -ne 0) {',
  '      $cost[[string]$p.NetworkAdapter.NetworkAdapterId] = [int]$p.GetConnectionCost().NetworkCostType',
  '    }',
  '  }',
  '} catch {}',
  '$adapters = foreach ($n in [Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()) {',
  "  if ([string]$n.OperationalStatus -ne 'Up' -or [int]$n.NetworkInterfaceType -eq 24) { continue }",
  '  $ip = $n.GetIPProperties()',
  '  $index = $null',
  '  try { $index = $ip.GetIPv4Properties().Index } catch { try { $index = $ip.GetIPv6Properties().Index } catch {} }',
  "  $pnp = [Microsoft.Win32.Registry]::GetValue($class + $n.Id + '\\Connection', 'PnPInstanceId', $null)",
  "  $service = if ($pnp) { [Microsoft.Win32.Registry]::GetValue($system + '\\Enum\\' + $pnp, 'Service', $null) }",
  "  $tcp = $system + '\\Services\\Tcpip\\Parameters\\Interfaces\\' + $n.Id",
  "  $router = [Microsoft.Win32.Registry]::GetValue($tcp, 'DhcpGatewayHardware', $null)",
  '  [ordered]@{',
  '    name = $n.Name',
  '    description = $n.Description',
  '    type = [int]$n.NetworkInterfaceType',
  '    index = $index',
  '    service = $service',
  '    gateways = @($ip.GatewayAddresses | ForEach-Object { [string]$_.Address })',
  '    dnsServers = @($ip.DnsAddresses | ForEach-Object { [string]$_ })',
  "    cost = $cost[$n.Id.Trim('{', '}')]",
  "    dhcpMetered = [Microsoft.Win32.Registry]::GetValue($tcp, 'DhcpIsMeteredDetected', 0)",
  '    dhcpGateway = if ($router) { [BitConverter]::ToString($router) }',
  '  }',
  '}',
  'ConvertTo-Json -InputObject @($adapters) -Compress -Depth 3'
].join('\n')

const text = (value: unknown): string => (typeof value === 'string' ? value : '')
const number = (value: unknown): number | null => (typeof value === 'number' ? value : null)
const texts = (value: unknown): string[] =>
  (Array.isArray(value) ? value : [value]).filter((entry): entry is string => Boolean(text(entry)))

/** DhcpGatewayHardware, as bytes: the router's address (4), how long its MAC is (4), its MAC (6). */
function parseGatewayHardware(hex: string): WindowsAdapter['dhcpGateway'] {
  const bytes = hex.split('-')
  if (bytes.length < 14 || bytes[4] !== '06') return null
  return {
    address: bytes
      .slice(0, 4)
      .map((byte) => parseInt(byte, 16))
      .join('.'),
    mac: bytes.slice(8, 14).join(':').toLowerCase()
  }
}

/** The JSON the script above prints. */
export function parseWindowsAdapters(json: string): WindowsAdapter[] {
  const raw: unknown = JSON.parse(json.trim().replace(/^\uFEFF/, ''))
  return (Array.isArray(raw) ? raw : [raw])
    .filter((entry): entry is Record<string, unknown> => Boolean(text(entry?.name)))
    .map((entry) => ({
      name: text(entry['name']),
      description: text(entry['description']),
      type: number(entry['type']),
      index: number(entry['index']),
      service: text(entry['service']) || null,
      gateways: texts(entry['gateways']),
      dnsServers: texts(entry['dnsServers']),
      cost: number(entry['cost']),
      dhcpMetered: entry['dhcpMetered'] === 1,
      dhcpGateway: parseGatewayHardware(text(entry['dhcpGateway']))
    }))
}

/** `ipconfig /all`, an adapter at a time: its addresses (with its router's among them), what it is,
 * and its DNS servers. Windows translates the labels, so it goes by where things are: a block starts
 * at a line with no indent, and the description is right above the hardware address. "DNS" is in
 * the servers' label in every language, and more of them follow on lines of their own. (The DNS
 * suffix's label has it too, but its value is a name.) */
export function parseIpconfig(
  text: string
): Array<Pick<WindowsAdapter, 'description' | 'dnsServers'> & { addresses: string[] }> {
  const blocks: ReturnType<typeof parseIpconfig> = []
  let label = ''
  let above = ''
  for (const line of text.split(/\r?\n/)) {
    if (/^\S/.test(line)) blocks.push({ description: '', dnsServers: [], addresses: [] })
    const block = blocks.at(-1)
    if (!block) continue
    const alone = line.trim().replace(/%\d+$/, '')
    const pair = isIP(alone) ? null : /^\s+(.+?)[\s.]*:\s*(.*?)\s*$/.exec(line)
    if (pair) label = pair[1]
    const value = pair ? pair[2] : alone
    if (/^[0-9a-f]{2}(-[0-9a-f]{2}){5}$/i.test(value)) block.description ||= above
    const address = value.replace(/(%\d+)?(\(.*)?$/, '')
    if (isIP(address)) (/dns/i.test(label) ? block.dnsServers : block.addresses).push(address)
    above = value
  }
  return blocks
}

type Addressed = Pick<NetworkInterfaceInfo, 'id' | 'addresses'>
const addressesOf = (network: Addressed): string[] => network.addresses.map((own) => own.address)

/** For a PC where PowerShell is blocked, or too busy to answer: two small programs still say what
 * each adapter is, its router and its DNS servers. */
async function withoutPowerShell(
  networks: readonly Addressed[],
  run: CommandRunner
): Promise<WindowsAdapter[]> {
  const [blocks, routes] = await Promise.all([
    run('ipconfig', ['/all']).then(parseIpconfig, () => []),
    run('route', ['print', '-4']).then(parseRoutes, () => [])
  ])
  return networks.map((network) => {
    const own = addressesOf(network)
    const block = blocks.find(({ addresses }) => addresses.some((each) => own.includes(each)))
    return {
      name: network.id,
      description: block?.description ?? '',
      type: null,
      index: null,
      service: null,
      gateways: routes
        .filter((route) => isDefaultRoute(route) && own.includes(route.address))
        .flatMap((route) => route.gateway ?? []),
      dnsServers: block?.dnsServers ?? [],
      cost: null,
      dhcpMetered: false,
      dhcpGateway: null
    }
  })
}

async function askWindows(
  networks: readonly Addressed[],
  run: CommandRunner
): Promise<WindowsAdapter[]> {
  if (!networks.length) return []
  try {
    const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', SCRIPT]
    const adapters = parseWindowsAdapters(await run('powershell.exe', args))
    if (adapters.length) return adapters
    // Nothing at all: a PowerShell locked down to a few commands.
  } catch {
    // Blocked, or no answer in time.
  }
  return withoutPowerShell(networks, run)
}

/** How long an answer is shared. Long enough for everyone who asks when a network comes or goes,
 * short enough that asking later (is it set as metered now?) asks Windows anew. */
const SHARED_MS = 10_000
let last: { at: number; asked: Map<string, string>; answer: Promise<WindowsAdapter[]> } | null =
  null

/** What Windows says about the adapters these `networks` are on. Never rejects; what isn't known is
 * null or empty. */
export function windowsAdapters(
  networks: readonly Addressed[],
  run: CommandRunner = runCommand
): Promise<WindowsAdapter[]> {
  // A test's own runner is always asked.
  if (run !== runCommand) return askWindows(networks, run)
  const key = (network: Addressed): string => addressesOf(network).join(' ')
  const recent = last && Date.now() - last.at < SHARED_MS ? last : null
  if (recent && networks.every((network) => recent.asked.get(network.id) === key(network)))
    return recent.answer
  last = {
    at: Date.now(),
    asked: new Map(networks.map((network) => [network.id, key(network)])),
    answer: askWindows(networks, run)
  }
  return last.answer
}
