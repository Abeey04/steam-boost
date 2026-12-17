import type { NetworkInterfaceKind } from './network'

// Steam Boost as the window sees it. The main process keeps it (main/boostController.ts and
// main/index.ts) and sends the whole thing whenever any of it changes; the window only ever asks
// for changes through SteamBoostApi.

/** One network's part in the engine's work right now (main/steam/steamBoost.ts). */
export interface SteamBoostNetworkStatus {
  /** A NetworkInterfaceInfo id. */
  id: string
  label: string
  speedBytesPerSec: number
  /** Everything Steam received over it since the boost started. */
  bytesTotal: number
  /** Steam's requests it is carrying now. */
  inflight: number
  /** HTTPS connections passed through it now (a Steam that won't talk plain HTTP to a cache). */
  tunnels: number
  /** Its connections kept failing, so it gets nothing for a while. */
  resting: boolean
}

/** - off: switched off.
 * - starting: opening its port.
 * - on: listening; whether Steam uses it is BoostStatus.steamUsing.
 * - error: couldn't listen (`error` says why: port 80 taken, …). */
export type BoostState = 'off' | 'starting' | 'on' | 'error'

/** Whether the hosts file sends Steam here: our line is there (set), isn't (missing), or another
 * line gives the name another address first (elsewhere). */
export type HostsEntry = 'set' | 'missing' | 'elsewhere' | 'unknown'

/** How a network takes part:
 * - active: carries Steam's requests.
 * - off: switched off here.
 * - no-route: has no way to the internet (no default gateway), so it can't reach Steam.
 * - capped: has used its daily or monthly cap (`cappedBy` says which). */
export type NetworkRole = 'active' | 'off' | 'no-route' | 'capped'

export interface NetworkView {
  id: string
  /** What the window calls it: the name it was given here, else what it is ("Phone (USB
   * tethering)", main/network/names.ts). */
  label: string
  /** The OS's own name for it ("Ethernet 3"), as Windows' network settings show it. */
  adapter: string
  /** The name it was given here; null: none. */
  customName: string | null
  kind: NetworkInterfaceKind
  /** A virtual machine's, a container's or a VPN's adapter: off unless switched on, and listed
   * apart from the connections people plug in. */
  virtual: boolean
  /** Its IPv4 address, to tell two adapters apart. */
  address: string | null
  role: NetworkRole
  enabled: boolean
  dailyCapBytes: number | null
  /** What it has carried today (the computer's local day) for Steam Boost. */
  usedTodayBytes: number
  monthlyCapBytes: number | null
  /** The day its month starts on, 1 to 31 (NetworkSettings.monthStartDay). */
  monthStartDay: number
  /** What it has carried for Steam Boost since its month last started. */
  usedThisMonthBytes: number
  /** The cap that stopped it, when its role is capped. */
  cappedBy: 'day' | 'month' | null
  /** The most Steam Boost takes over it, in bytes a second; null: as fast as it goes. */
  limitBytesPerSec: number | null
  /** Whether its data may cost money: what the OS says, else true for a phone. Null: can't be
   * told. */
  metered: boolean | null
  speedBytesPerSec: number
  inflight: number
  resting: boolean
}

/** Where the boost listens: 127.0.0.1, or this computer's LAN address for a Steam that won't take
 * a cache on loopback. */
export type AddressMode = 'loopback' | 'lan'

export interface NetworkSettings {
  /** Unset: on, or off for a virtual machine's, a container's or a VPN's adapter. */
  enabled?: boolean
  /** Bytes a day; unset: no cap. */
  dailyCapBytes?: number
  /** Bytes a month, counted from `monthStartDay`; unset: no cap. */
  monthlyCapBytes?: number
  /** The day of the month its data plan starts again, 1 to 31 (the last day of a shorter month);
   * unset: the 1st. */
  monthStartDay?: number
  /** The most Steam Boost takes over it, in bytes a second; unset: as fast as it goes. */
  limitBytesPerSec?: number
  /** A name of its own ("Home fibre"); unset: what it is. */
  name?: string
}

export interface AppSettings {
  /** The boost runs while the app does. */
  enabled: boolean
  addressMode: AddressMode
  /** Passes HTTPS to the cache through on port 443, for a Steam that won't talk HTTP to it. */
  httpsPassthrough: boolean
  /** By NetworkInterfaceInfo id. */
  networks: Record<string, NetworkSettings>
  /** Starts with the computer, in the tray (Windows and macOS). */
  startAtLogin: boolean
  /** Closing the window keeps the boost running in the tray. */
  closeToTray: boolean
  /** Says so when a download finishes or a connection reaches its cap, while the window isn't
   * showing. */
  notifications: boolean
  /** Advice waved away for good, by id (Advice.id). */
  dismissedAdvice: string[]
  /** Changes to Windows made through fixAdvice, which Settings offers to undo: 'keep-both' (Windows
   * keeps both connections), or 'behind:' and a network id (that connection put behind the
   * others, for Steam only). */
  windowsChanges: string[]
}

/** Something in the way of a faster download, or of a phone's data, that the person at the PC can
 * do something about. The window says each in a sentence, with what to do about it:
 * - same-line: these connections go through one router, so they share one internet line and add
 *   nothing to each other. `sure`: known by the router itself (its MAC address), not only by
 *   matching addresses.
 * - windows-drops-wifi: Windows keeps one internet connection, as it does by default, and drops
 *   Wi-Fi when a cable or a phone is plugged in. Fixable here.
 * - metered-is-default: everything this PC does goes over this metered connection, not only
 *   Steam's downloads. Fixable here.
 * - metered-no-cap: a metered connection is in use, and nothing limits what it may cost.
 * - vpn: a VPN has this PC's traffic, which slows Steam's downloads or stops the other
 *   connections.
 * - steam-not-using: Steam is downloading, but its requests aren't coming here any more. */
export type Advice = {
  /** The same for the same thing about the same connections: what dismissing it is kept by. */
  id: string
  /** Whether fixAdvice can put it right, behind the administrator prompt. */
  fixable: boolean
} & (
  | { kind: 'same-line'; networkIds: string[]; sure: boolean }
  | { kind: 'windows-drops-wifi' }
  | { kind: 'metered-is-default'; networkId: string }
  | { kind: 'metered-no-cap'; networkId: string }
  | { kind: 'vpn'; networkId: string }
  | { kind: 'steam-not-using' }
)

/** A second of the chart: each connection's speed then, by network id. */
export interface SpeedSample {
  time: number
  speeds: Record<string, number>
}

/** How much of the past the main process keeps for the chart, so a window opened later still
 * shows it. */
export const HISTORY_SECONDS = 60

/** The game Steam is downloading, from Steam's own files (main/steam/games.ts). */
export interface GameDownload {
  /** Steam's id for it, which its art is asked for by (SteamBoostApi.gameArt). */
  appId: number
  name: string
  /** How far along it is, as far as can be told: what Steam's manifest says, or what it had when
   * the download started plus what the boost has carried since, whichever is more. A total of 0:
   * not known. */
  downloadedBytes: number
  totalBytes: number
  /** The time the other connections have saved on it so far, against the fastest one alone. */
  savedSeconds: number
}

/** Something worth suggesting:
 * - try-lan: Steam has started since the hosts line went in, and still didn't take the cache at
 *   127.0.0.1. Some Steam builds won't use a loopback cache; the LAN address may work. */
export type Hint = 'try-lan' | null

export interface BoostStatus {
  state: BoostState
  error?: string
  /** Where it listens, and where the hosts line points Steam. Null until it knows. */
  address: string | null
  /** Listening on 443 too. */
  httpsPassthrough: boolean
  hostsEntry: HostsEntry
  /** What lancache.steamcontent.com resolves to on this computer now; null: nothing. */
  resolvesTo: string | null
  /** From Steam's own log: true once it says it enabled the cache at this address since it last
   * started, false when it didn't, null when there's no log to read. */
  steamUsing: boolean | null
  /** Null when it can't be told. */
  steamRunning: boolean | null
  /** When Steam last sent a request, in ms since the epoch. */
  lastRequestAt: number | null
  speedBytesPerSec: number
  /** Everything carried since the boost started. */
  sessionBytes: number
  requests: { active: number; waiting: number; done: number; failed: number }
  hint: Hint
  /** The game Steam is downloading now; null: none, or it can't be told. */
  download: GameDownload | null
  /** All the time the boost has saved, every download on this computer counted. */
  savedSecondsTotal: number
}

export interface UpdateInfo {
  version: string
  /** The release's page, to download it from by hand. */
  url: string
  /** Where installing it from the window stands, on Windows, where the app can fetch the new
   * installer and run it itself (main/autoUpdate.ts): available to download, downloading
   * (`progress` from 0 to 1), ready to install on a restart. Null: only the page link. */
  install: 'available' | 'downloading' | 'ready' | null
  progress?: number
}

export interface AppState {
  version: string
  platform: string
  settings: AppSettings
  boost: BoostStatus
  networks: NetworkView[]
  /** What's worth doing something about, the most important first, without what was dismissed. */
  advice: Advice[]
  update: UpdateInfo | null
  /** Whether "start with the computer" can be offered here (not on Linux). */
  canStartAtLogin: boolean
}

export interface NetworkPatch {
  enabled?: boolean
  /** Null removes the cap. */
  dailyCapBytes?: number | null
  /** Null removes the cap. */
  monthlyCapBytes?: number | null
  /** Null goes back to the 1st. */
  monthStartDay?: number | null
  /** Null removes the limit. */
  limitBytesPerSec?: number | null
  /** Null goes back to the name it has by default. */
  name?: string | null
}

export type SettingsPatch = Partial<
  Omit<AppSettings, 'networks' | 'dismissedAdvice' | 'windowsChanges'>
>

/** - restarted: Steam exited and was started again.
 * - started: Steam wasn't running; it was started.
 * - timeout: Steam didn't exit in time; exit it by hand.
 * - failed: Steam couldn't be reached (not installed?). */
export type RestartResult = 'restarted' | 'started' | 'timeout' | 'failed'

/** What the window can do: preload/index.ts hands it over as window.steamBoost. */
export interface SteamBoostApi {
  getState(): Promise<AppState>
  /** Called with every new state. Returns a function that stops it. */
  onState(listener: (state: AppState) => void): () => void
  updateSettings(patch: SettingsPatch): Promise<void>
  setNetwork(id: string, patch: NetworkPatch): Promise<void>
  /** The last HISTORY_SECONDS of speeds, oldest first, for a window that has just opened. */
  getHistory(): Promise<SpeedSample[]>
  /** Doesn't show this advice again. */
  dismissAdvice(id: string): Promise<void>
  /** Puts right what a fixable advice is about, behind the OS's administrator prompt. Rejects with
   * a message to show when it couldn't. */
  fixAdvice(id: string): Promise<void>
  /** Takes back a change in AppSettings.windowsChanges, behind the OS's administrator prompt.
   * Rejects with a message to show when it couldn't. */
  undoChange(id: string): Promise<void>
  /** Starts the boost again after it couldn't (port 80 was taken, say). */
  retry(): Promise<void>
  /** Points Steam here: one hosts-file line, behind the OS's administrator prompt. Rejects with a
   * message to show when it couldn't. */
  setUp(): Promise<void>
  /** Takes the hosts-file line out again. */
  tearDown(): Promise<void>
  /** Exits Steam and starts it again, so it looks for the cache. */
  restartSteam(): Promise<RestartResult>
  /** Puts a report on the clipboard: versions, settings, status, logs. */
  copyDiagnostics(): Promise<void>
  /** "Tell us how it went": a reply for the Speed reports discussion, filled in from what the app
   * knows, on the clipboard, and the discussion opened in the browser to paste it into. */
  report(): Promise<void>
  openLogs(): Promise<void>
  /** Opens one of the project's links in the browser. */
  openUrl(url: string): Promise<void>
  /** A game's header art from Steam's library cache, as a data: URL; null when there's none. */
  gameArt(appId: number): Promise<string | null>
  /** Downloads the update (AppState.update.install 'available'), or once it's 'ready', quits
   * and installs it. */
  installUpdate(): Promise<void>
}
