import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { runCommand, type CommandRunner } from './commands'

// Two things Windows does by itself that get in the way of using two connections, whether it's
// doing them here, and how to change each. Looking takes a small program and no permission;
// changing takes an administrator's, which Windows asks the person for.
//
// It keeps one connection. With a cable in, or a phone (to Windows, a phone on USB is a cable), it
// lets go of Wi-Fi and won't join it again by itself. Unless it's told not to, by a policy.
//
// And it sends everything over the connection with the lowest metric, which goes by how fast the
// adapter claims to be. A phone on USB claims a lot, so the whole PC moves over to its data plan.

const POLICY = 'SOFTWARE\\Policies\\Microsoft\\Windows\\WcmSvc\\GroupPolicy'
const VALUE = 'fMinimizeConnections'
/** Behind any metric Windows picks by itself: those stay under 100. */
const BEHIND = 500

/** Runs a PowerShell script as administrator. Rejects when that's declined, or the script fails. */
export type ElevatedRunner = (script: string) => Promise<void>

export const runElevated: ElevatedRunner = async (script) => {
  const encoded = Buffer.from(`$ErrorActionPreference = 'Stop'\n${script}`, 'utf16le')
  const ask = [
    "$ErrorActionPreference = 'Stop'",
    "$p = Start-Process -FilePath powershell.exe -Verb RunAs -Wait -PassThru -WindowStyle Hidden -ArgumentList '-NoProfile','-NonInteractive','-EncodedCommand'," +
      `'${encoded.toString('base64')}'`,
    'exit $p.ExitCode'
  ].join('; ')
  await promisify(execFile)(
    'powershell.exe',
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', ask],
    { windowsHide: true, timeout: 5 * 60_000 }
  )
}

/** `reg query` for the policy: "    fMinimizeConnections    REG_DWORD    0x0". */
export function parsePolicy(text: string): number | null {
  const match = /^\s*fMinimizeConnections\s+REG_DWORD\s+0x([0-9a-f]+)\s*$/im.exec(text)
  return match ? parseInt(match[1], 16) : null
}

/** Whether Windows keeps only the connection it likes best. It does when nobody has said: only a
 * policy of 0 stops it. Null: it couldn't be read, or this isn't Windows. */
export async function keepsOneConnection(
  run: CommandRunner = runCommand,
  platform: NodeJS.Platform = process.platform
): Promise<boolean | null> {
  if (platform !== 'win32') return null
  try {
    return parsePolicy(await run('reg', ['query', `HKLM\\${POLICY}`, '/v', VALUE])) !== 0
  } catch (error) {
    // What reg exits with when there's no such value.
    return (error as { code?: unknown }).code === 1 ? true : null
  }
}

/** The change itself. The key is made only when it's missing: making it again would empty it of an
 * organisation's other policies. */
export function policyScript(keepBoth: boolean): string {
  const key = `$key = 'HKLM:\\${POLICY}'`
  return keepBoth
    ? [
        key,
        'if (-not (Test-Path -LiteralPath $key)) { $null = New-Item -Path $key -Force }',
        `$null = New-ItemProperty -LiteralPath $key -Name ${VALUE} -PropertyType DWord -Value 0 -Force`
      ].join('\n')
    : [
        key,
        `if ($null -ne (Get-ItemProperty -LiteralPath $key -Name ${VALUE} -ErrorAction SilentlyContinue)) { Remove-ItemProperty -LiteralPath $key -Name ${VALUE} }`
      ].join('\n')
}

/** Lets Windows keep Wi-Fi along with a cable or a phone; `false` takes that back. It counts from
 * the next time Windows starts. Rejects when it didn't take. */
export async function keepBothConnections(
  keepBoth: boolean,
  elevate: ElevatedRunner = runElevated,
  run: CommandRunner = runCommand
): Promise<void> {
  const unchanged =
    "Windows' setting wasn't changed: the administrator prompt was declined or failed."
  await elevate(policyScript(keepBoth)).catch((cause: unknown) => {
    throw new Error(unchanged, { cause })
  })
  if ((await keepsOneConnection(run, 'win32')) === keepBoth) throw new Error(unchanged)
}

/** `netsh interface ipv4 show interfaces`: each adapter's metric, by its number
 * (NetworkInterfaceInfo.index). The first two columns, whatever the language. */
export function parseMetrics(text: string): Map<number, number> {
  const metrics = new Map<number, number>()
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s+\d+\s+\S/.exec(line)
    if (match) metrics.set(Number(match[1]), Number(match[2]))
  }
  return metrics
}

/** The change itself. By the adapter's number: its name is the person's to choose, and has no
 * business in a script that runs as administrator. */
export function metricScript(index: number, behind: boolean): string {
  if (!Number.isSafeInteger(index) || index <= 0) throw new Error(`Not an adapter: ${index}`)
  return `Set-NetIPInterface -InterfaceIndex ${index} ${
    behind ? `-InterfaceMetric ${BEHIND}` : '-AutomaticMetric Enabled'
  }`
}

/** Puts an adapter (a phone, by its NetworkInterfaceInfo.index) behind the others, so that nothing
 * uses it but what chooses to, as Steam Boost does; `false` hands it back to Windows. It works at
 * once, and Windows keeps it for that adapter. Rejects when it didn't take. */
export async function putBehindOthers(
  index: number,
  behind: boolean,
  elevate: ElevatedRunner = runElevated,
  run: CommandRunner = runCommand
): Promise<void> {
  const script = metricScript(index, behind)
  const unchanged =
    "The phone's place wasn't changed: the administrator prompt was declined or failed."
  await elevate(script).catch((cause: unknown) => {
    throw new Error(unchanged, { cause })
  })
  const metric = parseMetrics(
    await run('netsh', ['interface', 'ipv4', 'show', 'interfaces']).catch(() => '')
  ).get(index)
  if (metric === undefined || metric >= BEHIND !== behind) throw new Error(unchanged)
}
