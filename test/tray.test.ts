import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { AppState, BoostStatus, GameDownload, NetworkView } from '../src/shared/boost'
import { DEFAULT_SETTINGS } from '../src/main/settings'
import { taskbarProgress, trayTooltip } from '../src/main/trayText'

// What the tray icon's tooltip and the taskbar button show.

const MiB = 1024 ** 2

function state(
  boost: Partial<BoostStatus>,
  speeds: number[] = [],
  download: GameDownload | null = null
): AppState {
  return {
    settings: DEFAULT_SETTINGS,
    boost: {
      state: 'on',
      hostsEntry: 'set',
      steamUsing: true,
      lastRequestAt: 1,
      speedBytesPerSec: speeds.reduce((sum, speed) => sum + speed, 0),
      download,
      ...boost
    },
    networks: speeds.map(
      (speedBytesPerSec) => ({ role: 'active', speedBytesPerSec }) as NetworkView
    )
  } as AppState
}

test("the tray's tooltip says the speed while Steam downloads, how things stand otherwise", () => {
  assert.equal(
    trayTooltip(state({}, [20 * MiB, 15 * MiB, 10 * MiB])),
    'Steam Boost: 45 MB/s over 3 connections'
  )
  assert.equal(trayTooltip(state({}, [2.54 * MiB, 0])), 'Steam Boost: 2.5 MB/s over 1 connection')
  assert.equal(trayTooltip(state({}, [0, 0])), 'Steam Boost: On, over 2 connections')
  assert.equal(trayTooltip(state({ hostsEntry: 'missing' })), 'Steam Boost: Set up needed')
})

test('the taskbar button shows how far the download is, and nothing without one', () => {
  const game = (downloadedBytes: number, totalBytes: number): GameDownload => ({
    appId: 570,
    name: 'Dota 2',
    downloadedBytes,
    totalBytes,
    savedSeconds: 0
  })
  assert.equal(taskbarProgress(state({}, [], game(25, 100))), 0.25)
  assert.equal(taskbarProgress(state({}, [], game(25, 0))), -1)
  assert.equal(taskbarProgress(state({})), -1)
})
