import type { AppState } from '../shared/boost'
import { PROJECT } from '../shared/project'

// What the tray icon and the taskbar button say, apart from Electron so that it can be tested.

export type Tone = 'off' | 'attention' | 'ready' | 'error'

/** How things stand, in a colour and a few words. */
export function toneOf(state: AppState): { tone: Tone; label: string } {
  const { boost } = state
  if (!state.settings.enabled) return { tone: 'off', label: 'Off' }
  if (boost.state === 'error') return { tone: 'error', label: "Couldn't start" }
  // Switched on but not started yet: the app has just opened, or was just switched back on.
  if (boost.state === 'starting' || boost.state === 'off') {
    return { tone: 'attention', label: 'Starting…' }
  }
  if (boost.hostsEntry !== 'set') return { tone: 'attention', label: 'Set up needed' }
  if (boost.lastRequestAt === null && boost.steamUsing !== true) {
    return { tone: 'attention', label: 'Restart Steam to use it' }
  }
  const active = state.networks.filter((network) => network.role === 'active').length
  return {
    tone: 'ready',
    label: `On, over ${active} ${active === 1 ? 'connection' : 'connections'}`
  }
}

const MiB = 1024 ** 2

/** The tray's tooltip: the speed while Steam downloads, else how things stand. */
export function trayTooltip(state: AppState): string {
  const speed = state.boost.speedBytesPerSec
  const carrying = state.networks.filter((network) => network.speedBytesPerSec > 0).length
  if (state.boost.state !== 'on' || speed <= 0 || carrying === 0) {
    return `${PROJECT.name}: ${toneOf(state).label}`
  }
  const mbs = speed >= 10 * MiB ? Math.round(speed / MiB) : (speed / MiB).toFixed(1)
  return `${PROJECT.name}: ${mbs} MB/s over ${carrying} ${carrying === 1 ? 'connection' : 'connections'}`
}

/** How far the download is, for the taskbar button; -1: no bar. */
export function taskbarProgress(state: AppState): number {
  const download = state.boost.download
  if (!download || download.totalBytes <= 0) return -1
  return Math.min(1, download.downloadedBytes / download.totalBytes)
}
