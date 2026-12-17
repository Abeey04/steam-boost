import type { AppSettings, NetworkPatch, NetworkSettings, SettingsPatch } from '../shared/boost'
import { readJson, writeJson } from './jsonStore'

// settings.json in the app's data folder: what the user chose. Whatever is read back is checked
// field by field, so a hand-edited or older file can't put the app in a state it doesn't expect.

export const DEFAULT_SETTINGS: AppSettings = {
  enabled: true,
  addressMode: 'loopback',
  httpsPassthrough: true,
  networks: {},
  startAtLogin: false,
  closeToTray: true,
  notifications: true,
  dismissedAdvice: [],
  windowsChanges: []
}

const MAX_NETWORKS = 64
const MAX_ID_LENGTH = 256
/** A petabyte a day: anything above is a typo, not a cap. */
const MAX_CAP_BYTES = 1024 ** 5
/** The slowest a connection can be told to go, 2 Mbit/s. Steam waits for each piece of a game, about
 * a megabyte, only so long: any slower and it would give up on the boost and go around it, limit and
 * all. */
const MIN_LIMIT_BYTES_PER_SEC = 256 * 1024
/** A terabyte a second: no connection gets there, so it's no limit at all. */
const MAX_LIMIT_BYTES_PER_SEC = 1024 ** 4
/** Characters in a name given to a network: enough for "Mum's phone hotspot", short enough to fit. */
const MAX_NAME_LENGTH = 40
/** Advice waved away, by id: one per connection or pair of them, so a few dozen is plenty. */
const MAX_DISMISSED = 100
/** An advice names the connections it's about (main/advice.ts), so its id can hold several of theirs. */
const MAX_ADVICE_ID_LENGTH = 4 * MAX_ID_LENGTH

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

export function sanitizeCap(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1
    ? Math.min(Math.round(value), MAX_CAP_BYTES)
    : undefined
}

/** A speed limit, in bytes a second. One too low to work is raised to the lowest that does, rather
 * than dropped, which would let the connection go as fast as it can. */
export function sanitizeLimit(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.round(Math.min(Math.max(value, MIN_LIMIT_BYTES_PER_SEC), MAX_LIMIT_BYTES_PER_SEC))
    : undefined
}

/** The day a month starts on. Undefined for the 1st, which is what it is when nothing says. */
function sanitizeMonthStart(value: unknown): number | undefined {
  const day = typeof value === 'number' && Number.isInteger(value) ? value : 1
  return day > 1 && day <= 31 ? day : undefined
}

/** A name for a network, on one line and trimmed; undefined when nothing is left of it. */
export function sanitizeName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const oneLine = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ')
  // By character, not UTF-16 unit, so an emoji at the end isn't cut in half.
  const name = [...oneLine.trim()].slice(0, MAX_NAME_LENGTH).join('').trim()
  return name || undefined
}

function sanitizeNetworks(value: unknown): Record<string, NetworkSettings> {
  const networks: Record<string, NetworkSettings> = {}
  for (const [id, raw] of Object.entries(record(value)).slice(0, MAX_NETWORKS)) {
    if (!id || id.length > MAX_ID_LENGTH) continue
    const input = record(raw)
    const entry: NetworkSettings = {}
    // Kept either way: a virtual adapter is off unless it was switched on.
    if (typeof input['enabled'] === 'boolean') entry.enabled = input['enabled']
    const daily = sanitizeCap(input['dailyCapBytes'])
    if (daily !== undefined) entry.dailyCapBytes = daily
    const monthly = sanitizeCap(input['monthlyCapBytes'])
    if (monthly !== undefined) entry.monthlyCapBytes = monthly
    const monthStart = sanitizeMonthStart(input['monthStartDay'])
    if (monthStart !== undefined) entry.monthStartDay = monthStart
    const limit = sanitizeLimit(input['limitBytesPerSec'])
    if (limit !== undefined) entry.limitBytesPerSec = limit
    const name = sanitizeName(input['name'])
    if (name !== undefined) entry.name = name
    // Only what differs from the defaults is kept.
    if (Object.keys(entry).length > 0) networks[id] = entry
  }
  return networks
}

function sanitizeIds(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const ids = value.filter(
    (id): id is string =>
      typeof id === 'string' && id.length > 0 && id.length <= MAX_ADVICE_ID_LENGTH
  )
  return [...new Set(ids)].slice(-MAX_DISMISSED)
}

export function sanitizeSettings(raw: unknown): AppSettings {
  const input = record(raw)
  const bool = (key: keyof AppSettings): boolean =>
    typeof input[key] === 'boolean' ? (input[key] as boolean) : (DEFAULT_SETTINGS[key] as boolean)
  return {
    enabled: bool('enabled'),
    addressMode: input['addressMode'] === 'lan' ? 'lan' : 'loopback',
    httpsPassthrough: bool('httpsPassthrough'),
    networks: sanitizeNetworks(input['networks']),
    startAtLogin: bool('startAtLogin'),
    closeToTray: bool('closeToTray'),
    notifications: bool('notifications'),
    dismissedAdvice: sanitizeIds(input['dismissedAdvice']),
    windowsChanges: sanitizeIds(input['windowsChanges'])
  }
}

/** `settings` with `patch` taken in; anything in it that doesn't belong is dropped. */
export function withSettings(settings: AppSettings, patch: SettingsPatch): AppSettings {
  const { networks: _ignored, ...rest } = record(patch) as SettingsPatch & { networks?: unknown }
  const { networks, dismissedAdvice, windowsChanges } = settings
  return sanitizeSettings({ ...settings, ...rest, networks, dismissedAdvice, windowsChanges })
}

/** `settings` with advice `id` waved away. */
export function withDismissed(settings: AppSettings, id: string): AppSettings {
  return sanitizeSettings({ ...settings, dismissedAdvice: [...settings.dismissedAdvice, id] })
}

/** `settings` with change `id` to Windows made, or undone (AppSettings.windowsChanges). */
export function withWindowsChange(settings: AppSettings, id: string, made: boolean): AppSettings {
  const others = settings.windowsChanges.filter((one) => one !== id)
  return sanitizeSettings({ ...settings, windowsChanges: made ? [...others, id] : others })
}

/** What a patch takes back to its default with null. */
const CLEARABLE = [
  'dailyCapBytes',
  'monthlyCapBytes',
  'monthStartDay',
  'limitBytesPerSec',
  'name'
] as const

/** `settings` with network `id` changed by `patch`. */
export function withNetwork(settings: AppSettings, id: string, patch: NetworkPatch): AppSettings {
  const current: Record<string, unknown> = { ...settings.networks[id] }
  if (typeof patch.enabled === 'boolean') current['enabled'] = patch.enabled
  for (const key of CLEARABLE) {
    if (patch[key] === null) delete current[key]
    else if (patch[key] !== undefined) current[key] = patch[key]
  }
  return sanitizeSettings({ ...settings, networks: { ...settings.networks, [id]: current } })
}

export class SettingsStore {
  private constructor(
    private readonly path: string,
    private value: AppSettings
  ) {}

  static async load(path: string): Promise<SettingsStore> {
    return new SettingsStore(path, sanitizeSettings(await readJson(path)))
  }

  get current(): AppSettings {
    return this.value
  }

  async set(next: AppSettings): Promise<void> {
    this.value = next
    await writeJson(this.path, next)
  }
}
