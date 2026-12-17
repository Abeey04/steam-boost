import type { AppState, NetworkView, RestartResult } from './types'

// Numbers and states in words. English ones wherever the computer is from, as the words are.

/** "1,204". */
export function formatCount(count: number): string {
  return count.toLocaleString('en')
}

export type SpeedUnit = 'MB/s' | 'Mbps'
export const SPEED_UNITS: readonly SpeedUnit[] = ['MB/s', 'Mbps']

const MiB = 1024 * 1024
const GiB = 1024 ** 3

/** Bytes a second in one of `unit`. */
const PER_SECOND: Record<SpeedUnit, number> = { 'MB/s': MiB, Mbps: 1e6 / 8 }

/** A speed as a number and its unit: MB/s (as Steam shows it) or Mbps (as a plan is sold). */
export function formatSpeed(bytesPerSec: number, unit: SpeedUnit): { value: string; unit: string } {
  const amount = bytesPerSec / PER_SECOND[unit]
  const value =
    amount === 0
      ? '0'
      : amount >= 100
        ? formatCount(Math.round(amount))
        : amount >= 10
          ? amount.toFixed(1)
          : amount.toFixed(2)
  return { value, unit }
}

/** A round top for a chart that shows speeds up to `bytesPerSec`, in `unit`: a little above the
 * fastest, so the bands fill most of it. */
export function niceTop(bytesPerSec: number, unit: SpeedUnit): number {
  const least = unit === 'MB/s' ? 1 : 10
  const amount = Math.max((bytesPerSec * 1.05) / PER_SECOND[unit], least)
  const power = 10 ** Math.floor(Math.log10(amount))
  const step = [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8].find((each) => each * power >= amount) ?? 10
  return step * power * PER_SECOND[unit]
}

export function speedText(bytesPerSec: number, unit: SpeedUnit): string {
  const { value, unit: shown } = formatSpeed(bytesPerSec, unit)
  return `${value} ${shown}`
}

/** A part of the whole: "75%". */
export function formatShare(fraction: number): string {
  return fraction < 0.005 ? '<1%' : `${Math.round(fraction * 100)}%`
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 4) return `${(bytes / 1024 ** 4).toFixed(2)} TB`
  if (bytes >= 1024 ** 3)
    return `${(bytes / 1024 ** 3).toFixed(bytes >= 10 * 1024 ** 3 ? 1 : 2)} GB`
  if (bytes >= MiB) return `${(bytes / MiB).toFixed(0)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${bytes} B`
}

/** A round size, as it was typed: "50 GB", not "50.0 GB". */
export function formatSize(bytes: number): string {
  return formatBytes(bytes).replace(/\.0+(?= )/, '')
}

/** A number as people type it: "2", "0.5", "0,5", "1,000". Null when it isn't one. */
function parseAmount(text: string): number | null {
  const compact = text.replace(/\s/g, '')
  const plain = /^\d{1,3}(?:,\d{3})+(?:\.\d*)?$/.test(compact)
    ? compact.replace(/,/g, '')
    : compact.replace(',', '.')
  return /^(?:\d+\.?\d*|\.\d+)$/.test(plain) ? Number(plain) : null
}

/** A size as typed, in bytes: "2" is 2 GB, and "500 MB" is what it says. Null when it isn't one. */
export function parseSize(text: string): number | null {
  const [, number = '', letter = 'g'] = /^(.*?)\s*(?:([mgt])b?)?$/i.exec(text.trim()) ?? []
  const amount = parseAmount(number)
  const size = { m: MiB, g: GiB, t: 1024 * GiB }[letter.toLowerCase()] ?? GiB
  return amount === null ? null : Math.round(amount * size)
}

/** A size in GB for a field, without zeros nobody typed; empty for none. */
export function sizeAmount(bytes: number | null): string {
  return bytes === null ? '' : String(Number((bytes / GiB).toFixed(bytes < GiB ? 3 : 2)))
}

/** A speed as typed, in bytes a second: in `unit`, unless it says its own ("40 Mbps"). */
export function parseSpeed(text: string, unit: SpeedUnit): number | null {
  const [, number = '', own] = /^(.*?)\s*(mb\/s|mbps|mbit\/s)?$/i.exec(text.trim()) ?? []
  const amount = parseAmount(number)
  const said = own === undefined ? unit : own.toLowerCase() === 'mb/s' ? 'MB/s' : 'Mbps'
  return amount === null ? null : Math.round(amount * PER_SECOND[said])
}

/** A speed for a field, in `unit`, without zeros nobody typed; empty for none. */
export function speedAmount(bytesPerSec: number | null, unit: SpeedUnit): string {
  return bytesPerSec === null
    ? ''
    : String(Number((bytesPerSec / PER_SECOND[unit]).toFixed(unit === 'MB/s' ? 2 : 1)))
}

/** When a month that starts on day `day` next does. A month without that day starts on its last. */
export function nextMonthStart(day: number, now = new Date()): Date {
  const startIn = (month: number): Date => {
    // The day before the next month's first.
    const days = new Date(now.getFullYear(), month + 1, 0).getDate()
    return new Date(now.getFullYear(), month, Math.min(day, days))
  }
  const thisMonth = startIn(now.getMonth())
  return thisMonth > now ? thisMonth : startIn(now.getMonth() + 1)
}

/** "1 January". */
export function dayMonth(date: Date): string {
  return date.toLocaleDateString('en-GB', { day: 'numeric', month: 'long' })
}

/** "1st", "2nd", "3rd", "11th". */
export function ordinal(day: number): string {
  const ending = day % 100 > 10 && day % 100 < 14 ? 'th' : ['th', 'st', 'nd', 'rd'][day % 10]
  return `${day}${ending ?? 'th'}`
}

/** A span of time as people say it: "under a minute", "12 min", "1 h 5 min". */
export function formatDuration(seconds: number): string {
  const minutes = Math.round(seconds / 60)
  if (minutes < 1) return 'under a minute'
  if (minutes < 60) return `${minutes} min`
  const hours = Math.floor(minutes / 60)
  return minutes % 60 === 0 ? `${hours} h` : `${hours} h ${minutes % 60} min`
}

/** Names in a sentence: "Wi-Fi", "Wi-Fi and Ethernet", "Wi-Fi, Ethernet and Phone". */
export function joinNames(names: readonly string[]): string {
  return names.length < 2
    ? (names[0] ?? '')
    : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
}

/** What to do when Steam couldn't be restarted; nothing when it could. */
export const RESTART_PROBLEM: Partial<Record<RestartResult, string>> = {
  timeout: "Steam didn't close. Exit it from its menu (Steam > Exit), then open it again.",
  failed: "Couldn't reach Steam. Is it installed? Open it yourself, then start a download."
}

export function secondsAgo(time: number, now = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - time) / 1000))
  if (seconds < 60) return `${seconds} s ago`
  const minutes = Math.round(seconds / 60)
  return minutes < 60 ? `${minutes} min ago` : `${Math.round(minutes / 60)} h ago`
}

/** What a network is doing, in a word or two. `tone` says how it's shown; unset: plainly. */
export function activityOf(
  network: NetworkView,
  unit: SpeedUnit,
  /** The boost is on and listening: with it off, nothing is carried. */
  running: boolean
): { text: string; tone?: 'live' | 'warn' | 'muted' } {
  if (network.role === 'off') return { text: 'Off' }
  if (network.role === 'no-route') return { text: 'No internet', tone: 'muted' }
  if (network.role === 'capped') return { text: 'Cap reached', tone: 'warn' }
  if (!running) return { text: 'Idle', tone: 'muted' }
  if (network.resting) return { text: 'Retrying', tone: 'warn' }
  if (network.speedBytesPerSec > 0) {
    return { text: speedText(network.speedBytesPerSec, unit), tone: 'live' }
  }
  return { text: 'Ready', tone: 'muted' }
}

export type Phase =
  | 'off'
  | 'starting'
  | 'error'
  | 'setup'
  | 'elsewhere'
  | 'restart'
  | 'bypassed'
  | 'ready'
  | 'boosting'

/** Where things stand, as the top of the window says it. */
export function phaseOf(
  state: AppState,
  now = Date.now()
): {
  phase: Phase
  title: string
  detail: string
} {
  const { boost, settings } = state
  const active = state.networks.filter((network) => network.role === 'active').length
  const over = `${active} ${active === 1 ? 'connection' : 'connections'}`
  if (!settings.enabled) {
    return { phase: 'off', title: 'Off', detail: 'Steam downloads the usual way.' }
  }
  // Switched on but not started yet counts as starting: the app has just opened, or was just
  // switched back on.
  if (boost.state === 'starting' || boost.state === 'off') {
    return { phase: 'starting', title: 'Starting…', detail: 'Opening port 80 for Steam.' }
  }
  if (boost.state === 'error') {
    return {
      phase: 'error',
      title: "Couldn't start",
      detail: "It couldn't listen for Steam. The first step below says why."
    }
  }
  if (boost.hostsEntry === 'elsewhere') {
    return {
      phase: 'elsewhere',
      title: 'Steam is pointed elsewhere',
      detail: 'Another line in your hosts file sends Steam to a different cache.'
    }
  }
  if (boost.hostsEntry !== 'set') {
    return { phase: 'setup', title: 'One step to go', detail: 'Point Steam at Steam Boost below.' }
  }
  if (boost.lastRequestAt === null && boost.steamUsing !== true) {
    return {
      phase: 'restart',
      title: 'Restart Steam',
      detail: 'Steam looks for Steam Boost only when it starts.'
    }
  }
  if (
    boost.speedBytesPerSec > 0 ||
    (boost.lastRequestAt !== null && now - boost.lastRequestAt < 5000)
  ) {
    const moving = state.networks.filter((network) => network.speedBytesPerSec > 0).length
    return {
      phase: 'boosting',
      title: moving > 1 ? 'Boosting' : 'Downloading',
      detail: `Steam is downloading over ${over}.`
    }
  }
  if (state.advice.some(({ kind }) => kind === 'steam-not-using')) {
    return {
      phase: 'bypassed',
      title: 'Not in use',
      detail: 'Steam is downloading, but not through Steam Boost.'
    }
  }
  return { phase: 'ready', title: 'Ready', detail: `Downloads in Steam go over ${over}.` }
}
