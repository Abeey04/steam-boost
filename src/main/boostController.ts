import { lookup } from 'node:dns/promises'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import {
  HISTORY_SECONDS,
  type Advice,
  type AppSettings,
  type BoostState,
  type BoostStatus,
  type GameDownload,
  type Hint,
  type HostsEntry,
  type NetworkRole,
  type NetworkSettings,
  type NetworkView,
  type SpeedSample,
  type SteamBoostNetworkStatus
} from '../shared/boost'
import type { NetworkInterfaceInfo } from '../shared/network'
import { adviceFor, isPluggedIn, type LostWifi } from './advice'
import { listenAddress, LOOPBACK } from './listenAddress'
import { readConnectionDetails, type ConnectionDetails } from './network/details'
import { friendlyNames, isTether } from './network/names'
import { keepBothConnections, keepsOneConnection, putBehindOthers } from './network/windowsPolicy'
import {
  findCacheSightings,
  findSteamDir,
  loggedRates,
  readContentLogTail,
  type LoggedRates
} from './steam/contentLog'
import {
  currentDownload,
  findAppManifest,
  steamLibraries,
  updateEnds,
  type LoggedDownload
} from './steam/games'
import { SpeedLimits } from './speedLimits'
import { readDefaultRoutes, type DefaultRoutes } from './steam/defaultRoutes'
import { editHostsElevated } from './steam/elevatedHosts'
import { otherEntries, readEntry, readHostsFile, withEntry, withoutEntry } from './steam/hostsFile'
import { describePortOwner, findPortOwner, type PortOwner } from './steam/portOwner'
import { ListenError, SteamBoost, type SteamBoostOptions } from './steam/steamBoost'
import { TRIGGER_HOST } from './steam/steamHosts'
import { isSteamRunning } from './steamProcess'
import type { UsageBook } from './usage'

// The engine (steam/steamBoost.ts), run the way the settings say: started, stopped, or moved to a
// new address as they change, and fed the networks that are switched on, have a way to the
// internet and are under their caps, each held to its speed limit. And watched for whether Steam
// uses it: the hosts file, what Steam's cache name resolves to, Steam's own log, and whether Steam
// is running at all.

const TICK_MS = 1000
/** The hosts file, DNS, Steam's log and process: cheap, but no need to look every second. */
const CHECK_EVERY_TICKS = 5
/** Which networks have a way to the internet: a program to run, so less often (a network that
 * comes or goes is looked at straight away, see refreshNetworks). */
const ROUTES_EVERY_TICKS = 30
/** What the connections go out through costs a PowerShell on Windows, so it's read when they change,
 * and while Steam downloads, every five minutes: whether one is metered can be changed at any time. */
const DETAILS_EVERY_TICKS = 5 * 60
/** And once more this long after a change: Windows takes a moment to make up its mind about a
 * network it has just joined. */
const DETAILS_AGAIN_TICKS = 15
/** Steamworks Common Redistributables: what Steam fetches beside games, not a game of its own. */
const REDISTRIBUTABLES = 228980
/** A download followed for less than this isn't worth a word when it's done. */
const TOLD_AFTER_MS = 60_000
/** After it couldn't start (port 80 taken, say), it tries again this often by itself. */
const RETRY_EVERY_TICKS = 30
/** How long the program found holding the port is taken as still holding it. */
const PORT_OWNER_TTL_MS = 5 * 60_000
/** Once Steam has started with the hosts line in place, how long it gets to say in its log that it
 * took the cache before the LAN address is suggested. */
const HINT_AFTER_MS = 45_000

export interface BoostControllerDeps {
  settings: () => AppSettings
  usage: UsageBook
  /** The OS's networks now (NetworkMonitor.current); null until the first look. */
  networks: () => NetworkInterfaceInfo[] | null
  /** Something the window shows changed: `current` has it. */
  onChange: () => void
  log: (line: string) => void
  /** Seams, each with the real thing as its default. Null: can't tell, and every network counts as
   * having a way to the internet. */
  defaultRoutes?: (networks: NetworkInterfaceInfo[] | null) => Promise<DefaultRoutes | null>
  connectionDetails?: (
    networks: readonly NetworkInterfaceInfo[]
  ) => Promise<ReadonlyMap<string, ConnectionDetails>>
  platform?: NodeJS.Platform
  /** Whether Windows keeps only one connection; null elsewhere. */
  keepsOneConnection?: () => Promise<boolean | null>
  /** The two changes advice can make, behind the administrator prompt (network/windowsPolicy.ts).
   * Each rejects with a sentence to show when it didn't take. */
  keepBothConnections?: (keepBoth: boolean) => Promise<void>
  putBehindOthers?: (index: number, behind: boolean) => Promise<void>
  steamRunning?: () => Promise<boolean | null>
  steamDir?: () => Promise<string | null>
  readHosts?: () => Promise<string>
  /** Points the hosts file's block at an address, or takes it out (null). */
  editHosts?: (address: string | null) => Promise<void>
  resolveTrigger?: () => Promise<string | null>
  /** Which program has a port that's taken. */
  portOwner?: (port: number) => Promise<PortOwner | null>
  /** Handed to the engine as they are: ports and test seams. */
  engine?: Partial<SteamBoostOptions>
  /** Something worth a notification happened. */
  onEvent?: (event: ControllerEvent) => void
}

/** What's worth telling someone who isn't looking at the window. */
export type ControllerEvent =
  | {
      kind: 'download-finished'
      name: string
      /** How long it took, and what the boost saved of that: null when that isn't known for sure, as
       * for a download that started before Steam Boost did. */
      seconds: number | null
      savedSeconds: number | null
    }
  | { kind: 'cap-reached'; label: string; cappedBy: 'day' | 'month' }

interface Checks {
  hostsEntry: HostsEntry
  resolvesTo: string | null
  steamUsing: boolean | null
  steamRunning: boolean | null
}

export interface ControllerView {
  boost: BoostStatus
  networks: NetworkView[]
  advice: Advice[]
}

/** A game being downloaded, as followed from Steam's log and the game's manifest. */
interface TrackedGame {
  appId: number
  /** From its manifest; null until that's been read. */
  name: string | null
  /** From the "update started" line: what it had, and had to fetch, then. */
  startedBytes: number
  loggedTotal: number
  /** From its manifest, as last read. */
  manifestDownloaded: number
  manifestTotal: number
  /** What the boost has carried since it was first seen downloading. */
  carried: number
  savedSeconds: number
  /** When it was first seen, and whether that was when it started. */
  since: number
  sawStart: boolean
}

/** Rows stay put as networks are switched off or capped: only one without a way out goes last. */
const ROLE_ORDER: Record<NetworkRole, number> = { active: 0, capped: 0, off: 0, 'no-route': 1 }

const ROUTINE_ENGINE_LINE = / (aborted|connection closed mid-answer)$/

export class BoostController {
  private boost: SteamBoost | null = null
  private running: { address: string; https: boolean } | null = null
  private state: BoostState = 'off'
  private error: string | undefined
  private checks: Checks = {
    hostsEntry: 'unknown',
    resolvesTo: null,
    steamUsing: null,
    steamRunning: null
  }
  private routes: DefaultRoutes | null = null
  /** What each connection goes out through, with the addresses it had when that was read: it says
   * nothing about the network it joins next. */
  private readonly details = new Map<string, { at: string; details: ConnectionDetails }>()
  private readingDetails: Promise<void> | null = null
  private detailsWanted = false
  private detailsFailed = false
  /** The networks they were last read for, when that was, and when to read them once more. */
  private detailsFor = ''
  private detailsTick = 0
  private detailsAgainTick = Number.POSITIVE_INFINITY
  /** Something has been carried since they were last read. */
  private carried = false
  private keepsOne: boolean | null = null
  /** The networks of the last look, and which of them were plugged in while we watched. */
  private seen: NetworkInterfaceInfo[] | null = null
  private readonly pluggedIn = new Set<string>()
  private lostWifi: LostWifi | null = null
  private lostDetails: ConnectionDetails | undefined
  /** The networks that have had to rest since something last came over them: since when. */
  private readonly failing = new Map<string, number>()
  /** When something last came for Steam, over any network, and when the engine started. */
  private lastCarriedAt: number | null = null
  private listeningSince: number | null = null
  private portOwner: { port: number; at: number; text: string | null } | null = null
  private steamLog: {
    dir: string | null
    mtimeMs: number
    using: boolean | null
    download: LoggedDownload | null
    rates: LoggedRates | null
    ends: Map<number, boolean> | null
  } | null = null
  /** The app the log said was downloading at the last look; undefined: not looked yet. */
  private loggedBefore: number | null | undefined
  /** The game Steam's log says is downloading, and the folders its manifest may be in. */
  private game: TrackedGame | null = null
  private libraries: string[] | null = null
  /** When Steam was last seen to start (or was restarted from here). */
  private steamStartedAt: number | null = null
  private timer: NodeJS.Timeout | null = null
  private ticks = 0
  private lastJson = ''
  /** Everything carried since the engine last started, by every network it has used. */
  private sessionBytes = 0
  private readonly limits = new SpeedLimits()
  /** Each network's speed, second by second, for a window that opens later. */
  private samples: SpeedSample[] = []
  private applying: Promise<void> = Promise.resolve()
  /** What the window shows, as of the last change. */
  current: ControllerView

  constructor(private readonly deps: BoostControllerDeps) {
    this.current = this.view()
  }

  async start(): Promise<void> {
    this.lookAtConnections()
    await Promise.all([this.refreshRoutes(), this.refreshPolicy()])
    await this.apply()
    this.timer = setInterval(() => this.tick(), TICK_MS)
    this.timer.unref?.()
  }

  /** On quit. The hosts line stays: with nothing listening, Steam uses its own servers. */
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    await this.applying.catch(() => undefined)
    await this.stopEngine()
  }

  /** Brings the engine in line with the settings, one change at a time. `force` starts it again
   * even when nothing changed (after it couldn't start). */
  apply(force = false): Promise<void> {
    this.applying = this.applying
      .catch(() => undefined)
      .then(() => this.applyNow(force))
      .catch((error: unknown) => this.deps.log(`couldn't apply the settings: ${String(error)}`))
    return this.applying
  }

  /** The networks changed (or a network's settings did): look again now, not within the second. */
  async refreshNetworks(): Promise<void> {
    this.lookAtConnections()
    await this.refreshRoutes()
    this.boost?.refreshNetworks()
    // The LAN address can move with the networks.
    await this.apply()
  }

  /** Points Steam here: our line in the hosts file, behind the OS's administrator prompt. */
  async setUp(): Promise<void> {
    const address = this.running?.address
    if (!address) {
      throw new Error("Steam Boost isn't running yet, so there's nothing to point Steam at.")
    }
    const text = await this.readHosts()
    if (withEntry(text, address) !== text) await this.editHosts(address)
    this.deps.log(`hosts file: ${TRIGGER_HOST} -> ${address}`)
    await this.runChecks()
    this.emit(true)
  }

  /** Takes our line out of the hosts file again. */
  async tearDown(): Promise<void> {
    const text = await this.readHosts()
    if (withoutEntry(text) !== text) await this.editHosts(null)
    this.deps.log('hosts file: line removed')
    await this.runChecks()
    this.emit(true)
  }

  /** Steam was just restarted from here: its log should show it taking the cache soon. */
  noteSteamRestart(now = Date.now()): void {
    this.steamStartedAt = now
  }

  /** Where the engine listens now ("127.0.0.1:80"), if it's running. */
  listening(): { http: string | null; tls: string | null } | null {
    return this.boost?.listening() ?? null
  }

  /** The last HISTORY_SECONDS of speeds, oldest first. By the time, not by how many there are: a
   * computer that slept has a gap in them, and one whose clock was set back has some ahead of it. */
  history(now = Date.now()): SpeedSample[] {
    return this.samples.filter(({ time }) => time <= now && time > now - HISTORY_SECONDS * 1000)
  }

  /** Puts right what advice `id` is about, behind the administrator prompt, then looks again: the
   * advice goes once it's so, not before. Rejects with a sentence to show when it couldn't, a
   * prompt that was declined included, as setUp does. Advice that has gone meanwhile: nothing to
   * do. `made` hears of each change to Windows (AppSettings.windowsChanges) as soon as Windows
   * has it, so that it can be undone even if the advice still holds after it. */
  async fixAdvice(id: string, made?: (change: string) => Promise<void>): Promise<void> {
    const advice = this.current.advice.find((one) => one.id === id)
    if (!advice) return
    if (!advice.fixable) throw new Error("That can't be changed from Steam Boost.")
    this.deps.log(`advice: changing what ${id} is about`)
    try {
      if (advice.kind === 'windows-drops-wifi') {
        await this.keepBoth(true)
        await made?.('keep-both')
      } else if (advice.kind === 'metered-is-default') {
        const { networkId } = advice
        const index = this.deps.networks()?.find((iface) => iface.id === networkId)?.index
        if (index === undefined) throw new Error('That connection has gone.')
        await this.putBehind(index, true)
        await made?.(`behind:${networkId}`)
      }
    } catch (error) {
      this.deps.log(`advice: ${id} wasn't changed: ${String(error)}`)
      throw error instanceof Error ? error : new Error(String(error))
    } finally {
      await Promise.all([this.refreshPolicy(), this.refreshRoutes()])
      this.emit(true)
    }
    if (this.current.advice.some((one) => one.id === id)) {
      this.deps.log(`advice: ${id} was changed, and still holds`)
      throw new Error('That was changed, but Windows still does it.')
    }
    this.deps.log(`advice: ${id} changed`)
  }

  /** Takes back change `id`, as fixAdvice made it (AppSettings.windowsChanges), behind the
   * administrator prompt. Rejects with a sentence to show when it couldn't. */
  async undoChange(id: string): Promise<void> {
    this.deps.log(`advice: undoing ${id}`)
    try {
      if (id === 'keep-both') {
        await this.keepBoth(false)
      } else if (id.startsWith('behind:')) {
        // By name: Windows may have numbered the adapter differently since.
        const networkId = id.slice('behind:'.length)
        const index = this.deps.networks()?.find((iface) => iface.id === networkId)?.index
        if (index === undefined) {
          throw new Error('Connect it again to undo this: Windows keeps the setting with it.')
        }
        await this.putBehind(index, false)
      } else {
        throw new Error("That isn't a change Steam Boost made.")
      }
    } catch (error) {
      this.deps.log(`advice: ${id} wasn't undone: ${String(error)}`)
      throw error instanceof Error ? error : new Error(String(error))
    } finally {
      await Promise.all([this.refreshPolicy(), this.refreshRoutes()])
      this.emit(true)
    }
    this.deps.log(`advice: ${id} undone`)
  }

  private keepBoth(keepBoth: boolean): Promise<void> {
    return (this.deps.keepBothConnections ?? keepBothConnections)(keepBoth)
  }

  private putBehind(index: number, behind: boolean): Promise<void> {
    return (this.deps.putBehindOthers ?? putBehindOthers)(index, behind)
  }

  /** The computer has woken up: what the engine had under way went to sleep with the networks. */
  wake(): void {
    this.boost?.wake()
  }

  /** Tells the window about a setting that nothing but what it shows goes by. */
  showAgain(): void {
    this.emit(true)
  }

  /** Looks at everything again now and tells the window. */
  async refresh(): Promise<void> {
    await this.runChecks()
    this.emit(true)
  }

  private async applyNow(force: boolean): Promise<void> {
    const settings = this.deps.settings()
    if (!settings.enabled) {
      await this.stopEngine()
      this.state = 'off'
      this.error = undefined
    } else {
      const address = this.desiredAddress()
      const https = settings.httpsPassthrough
      if (!address) {
        await this.stopEngine()
        this.state = 'error'
        this.error =
          'No LAN address to listen on. Connect to a network, or switch "Listen on" back to this PC.'
      } else if (
        force ||
        !this.boost ||
        this.running?.address !== address ||
        this.running.https !== https
      ) {
        await this.stopEngine()
        await this.startEngine(address, https)
      }
    }
    await this.runChecks()
    this.emit(true)
  }

  private desiredAddress(): string | null {
    const { addressMode } = this.deps.settings()
    return listenAddress(addressMode, this.deps.networks() ?? [], this.routes?.routed ?? null)
  }

  private async startEngine(address: string, https: boolean): Promise<void> {
    this.state = 'starting'
    this.error = undefined
    this.emit(true)
    const boost = new SteamBoost({
      address,
      tlsPort: https ? 443 : null,
      networks: () => this.activeNetworks(),
      take: (networkId, bytes) => this.take(networkId, bytes),
      onLog: (line) => {
        // A race that was won elsewhere, or a network let go of, cancels requests: routine.
        if (!ROUTINE_ENGINE_LINE.test(line)) this.deps.log(`engine: ${line}`)
      },
      ...this.deps.engine
    })
    try {
      await boost.start()
      this.boost = boost
      this.sessionBytes = 0
      this.lastCarriedAt = null
      this.listeningSince = Date.now()
      this.failing.clear()
      this.running = { address, https }
      this.state = 'on'
      const { http, tls } = boost.listening()
      this.deps.log(`listening on ${http}${tls ? ` and ${tls}` : ''}`)
    } catch (error) {
      await boost.stop().catch(() => undefined)
      this.state = 'error'
      this.error = error instanceof Error ? error.message : String(error)
      if (error instanceof ListenError && error.code === 'EADDRINUSE') {
        this.error = (await this.portTaken(error.port)) ?? this.error
      }
      this.deps.log(`couldn't start: ${this.error}`)
    }
  }

  /** Which program has `port`, in the window's words; looked up again only every few minutes
   * while it keeps the port, since it takes a PowerShell call on Windows. */
  private async portTaken(port: number, now = Date.now()): Promise<string | null> {
    const known = this.portOwner
    if (known?.port === port && now - known.at < PORT_OWNER_TTL_MS) return known.text
    const owner = await (this.deps.portOwner ?? findPortOwner)(port).catch(() => null)
    if (owner) this.deps.log(`port ${port} is held by ${JSON.stringify(owner)}`)
    const text = owner ? describePortOwner(owner, port) : null
    this.portOwner = { port, at: now, text }
    return text
  }

  private async stopEngine(): Promise<void> {
    const boost = this.boost
    this.boost = null
    this.running = null
    await boost?.stop()
  }

  private role(iface: NetworkInterfaceInfo): NetworkRole {
    const own = this.deps.settings().networks[iface.id]
    if (!enabledFor(iface, own)) return 'off'
    if (this.routes && !this.routes.routed.has(iface.id)) return 'no-route'
    return this.cappedBy(iface.id) ? 'capped' : 'active'
  }

  /** The cap a network has used up; null: none. The month's before the day's: it's what keeps the
   * network from carrying on tomorrow. */
  private cappedBy(id: string): NetworkView['cappedBy'] {
    const own = this.deps.settings().networks[id]
    const { usage } = this.deps
    if (own?.monthlyCapBytes !== undefined) {
      if (usage.usedThisMonth(id, own.monthStartDay) >= own.monthlyCapBytes) return 'month'
    }
    if (own?.dailyCapBytes !== undefined) {
      if (usage.usedToday(id) >= own.dailyCapBytes) return 'day'
    }
    return null
  }

  /** For the engine, which asks every second: each with its own DNS servers, where they're known. */
  private activeNetworks(): NetworkInterfaceInfo[] {
    return (this.deps.networks() ?? [])
      .filter((iface) => iface.kind !== 'bridge' && this.role(iface) === 'active')
      .map((iface) => {
        const dnsServers = this.detailsOf(iface)?.dnsServers ?? []
        return dnsServers.length > 0 ? { ...iface, dnsServers } : iface
      })
  }

  private detailsOf(iface: NetworkInterfaceInfo): ConnectionDetails | undefined {
    const known = this.details.get(iface.id)
    return known?.at === addressKey(iface) ? known.details : undefined
  }

  /** A phone's is known before Windows has been asked. */
  private meteredOf(iface: NetworkInterfaceInfo): boolean | null {
    return this.detailsOf(iface)?.metered ?? (isTether(iface) ? true : null)
  }

  /** Reads what the connections go out through if they've changed since the last time. */
  private lookAtConnections(): void {
    const networks = this.deps.networks()
    if (!networks) return
    const key = JSON.stringify(networks.map((iface) => [iface.id, addressKey(iface)]))
    if (key === this.detailsFor) return
    this.detailsFor = key
    this.noteComingsAndGoings(networks)
    // What failed over one of them may have been to do with another: a VPN that's gone now.
    this.failing.clear()
    this.detailsAgainTick = this.ticks + DETAILS_AGAIN_TICKS
    void this.readDetails()
  }

  /** Notices Wi-Fi going once something has been plugged in, as Windows sees to. */
  private noteComingsAndGoings(networks: NetworkInterfaceInfo[]): void {
    const before = this.seen
    this.seen = networks
    const isHere = (id: string): boolean => networks.some((iface) => iface.id === id)
    for (const id of this.pluggedIn) if (!isHere(id)) this.pluggedIn.delete(id)
    if (!before) return
    for (const iface of networks) {
      const isNew = !before.some((other) => other.id === iface.id)
      if (isNew && isPluggedIn(iface)) this.pluggedIn.add(iface.id)
    }
    const gone = before.find(
      (iface) =>
        iface.kind === 'wifi' &&
        !iface.virtual &&
        !isHere(iface.id) &&
        enabledFor(iface, this.deps.settings().networks[iface.id])
    )
    const beside = [...this.pluggedIn].at(-1)
    if (gone && beside !== undefined) {
      this.lostWifi = { info: gone, beside }
      this.lostDetails = this.detailsOf(gone)
    } else if (
      this.lostWifi &&
      (!isHere(this.lostWifi.beside) || networks.some((iface) => iface.kind === 'wifi'))
    ) {
      this.lostWifi = null
    }
  }

  /** One reading at a time. Asked for in the middle of one, another follows it: by then the first
   * may be about networks that have gone. */
  private readDetails(): Promise<void> {
    this.detailsWanted = true
    this.readingDetails ??= this.readWhileWanted().finally(() => {
      this.readingDetails = null
    })
    return this.readingDetails
  }

  private async readWhileWanted(): Promise<void> {
    while (this.detailsWanted) {
      this.detailsWanted = false
      await this.readDetailsNow()
    }
  }

  private async readDetailsNow(): Promise<void> {
    const networks = this.deps.networks() ?? []
    this.detailsTick = this.ticks
    this.carried = false
    try {
      const read = await (this.deps.connectionDetails ?? readConnectionDetails)(networks)
      const before = new Map(this.details)
      this.details.clear()
      for (const iface of networks) {
        const details = read.get(iface.id)
        const at = addressKey(iface)
        const known = before.get(iface.id)
        const last = known?.at === at ? known.details : undefined
        const now = details && last ? withLast(details, last) : (details ?? last)
        if (now) this.details.set(iface.id, { at, details: now })
      }
      this.detailsFailed = false
    } catch (error) {
      // What was known still holds, for the networks that are still the same.
      if (!this.detailsFailed) this.deps.log(`couldn't look at the connections: ${String(error)}`)
      this.detailsFailed = true
    }
    this.emit(false)
  }

  /** Every byte that arrives over a network is counted against its day and its month. Answers how
   * long to leave it be, for its speed limit. */
  private take(networkId: string, bytes: number): number {
    this.sessionBytes += bytes
    this.carried = true
    this.lastCarriedAt = Date.now()
    this.failing.delete(networkId)
    if (this.game) this.game.carried += bytes
    const before = this.cappedBy(networkId)
    this.deps.usage.add(networkId, bytes)
    const reached = this.cappedBy(networkId)
    if (reached && !before) {
      this.deps.log(`${networkId} has used its ${reached === 'day' ? 'daily' : 'monthly'} cap`)
      // Outside the data handler that counted it: what it was fetching moves to the others.
      setImmediate(() => {
        this.boost?.refreshNetworks()
        this.emit(true)
        const label = this.current.networks.find((network) => network.id === networkId)?.label
        this.deps.onEvent?.({ kind: 'cap-reached', label: label ?? networkId, cappedBy: reached })
      })
    }
    // Looked up each time: a limit that's changed counts from the next piece on.
    const limit = this.deps.settings().networks[networkId]?.limitBytesPerSec
    return this.limits.take(networkId, bytes, limit)
  }

  /** A second's worth of time saved: what the other connections carried, at the fastest one's
   * speed, is how much longer the download would have taken on that one alone. */
  private countSaved(networks: readonly SteamBoostNetworkStatus[]): void {
    const speeds = networks.map((network) => network.speedBytesPerSec).filter((speed) => speed > 0)
    if (speeds.length < 2) return
    const total = speeds.reduce((sum, speed) => sum + speed, 0)
    const seconds = (total / Math.max(...speeds) - 1) * (TICK_MS / 1000)
    this.deps.usage.addSaved(seconds)
    if (this.game) this.game.savedSeconds += seconds
  }

  private tick(): void {
    this.ticks++
    const now = Date.now()
    const networks = this.boost?.stats(now).networks ?? []
    this.countSaved(networks)
    for (const { id, resting } of networks) {
      if (resting && !this.failing.has(id)) this.failing.set(id, now)
    }
    this.samples = this.history(now)
    this.samples.push({
      time: now,
      speeds: Object.fromEntries(networks.map(({ id, speedBytesPerSec }) => [id, speedBytesPerSec]))
    })
    if (this.ticks % ROUTES_EVERY_TICKS === 0) void this.refreshRoutes()
    if (
      this.ticks >= this.detailsAgainTick ||
      (this.carried && this.ticks - this.detailsTick >= DETAILS_EVERY_TICKS)
    ) {
      this.detailsAgainTick = Number.POSITIVE_INFINITY
      void this.readDetails()
    }
    if (this.ticks % CHECK_EVERY_TICKS === 0) void this.runChecks().then(() => this.emit(false))
    else this.emit(false)
    if (
      this.state === 'error' &&
      this.deps.settings().enabled &&
      this.ticks % RETRY_EVERY_TICKS === 0
    ) {
      void this.apply(true)
    }
  }

  private async refreshRoutes(): Promise<void> {
    try {
      this.routes = await (this.deps.defaultRoutes ?? readDefaultRoutes)(this.deps.networks())
    } catch {
      this.routes = null
    }
  }

  private async refreshPolicy(): Promise<void> {
    this.keepsOne = await (this.deps.keepsOneConnection ?? keepsOneConnection)().catch(() => null)
  }

  private readHosts(): Promise<string> {
    return (this.deps.readHosts ?? (() => readHostsFile()))()
  }

  private editHosts(address: string | null): Promise<void> {
    return (this.deps.editHosts ?? ((to: string | null) => editHostsElevated(to)))(address)
  }

  private async runChecks(): Promise<void> {
    const address = this.running?.address ?? this.desiredAddress()
    let hostsEntry: HostsEntry = 'unknown'
    // With no address yet (a LAN address, before the first look at the networks) there's nothing
    // to hold the file against: unknown.
    if (address !== null) {
      try {
        const text = await this.readHosts()
        // The OS takes the first line for a name, and ours goes in last.
        const others = otherEntries(text)
        hostsEntry =
          others.length > 0 && others[0] !== address
            ? 'elsewhere'
            : readEntry(text) === address || others[0] === address
              ? 'set'
              : 'missing'
      } catch {
        // Unreadable: unknown.
      }
    }
    const [resolvesTo, steamUsing, steamRunning] = await Promise.all([
      (this.deps.resolveTrigger ?? resolveTrigger)().catch(() => null),
      address ? this.steamUsing(address) : Promise.resolve(null),
      (this.deps.steamRunning ?? isSteamRunning)().catch(() => null)
    ])
    if (this.checks.steamRunning === false && steamRunning === true)
      this.steamStartedAt = Date.now()
    this.checks = { hostsEntry, resolvesTo, steamUsing, steamRunning }
    await this.refreshGame()
  }

  /** Follows the game Steam's log says is downloading: named, and its progress read, from its
   * manifest, which is small and read again on every check. */
  private async refreshGame(): Promise<void> {
    const dir = this.steamLog?.dir
    const logged = this.steamLog?.download ?? null
    const before = this.loggedBefore
    this.loggedBefore = logged?.appId ?? null
    if (this.game && this.game.appId !== logged?.appId) this.gameEnded(this.game)
    if (!dir || !logged) {
      this.game = null
      return
    }
    const game = this.game
    if (game?.appId !== logged.appId) {
      this.game = {
        since: Date.now(),
        // Seen to start from nothing: what it took, and saved, is known for all of it.
        sawStart: before !== undefined && before !== logged.appId && logged.startedBytes === 0,
        appId: logged.appId,
        name: null,
        startedBytes: logged.startedBytes ?? 0,
        loggedTotal: logged.totalBytes ?? 0,
        manifestDownloaded: 0,
        manifestTotal: 0,
        carried: 0,
        savedSeconds: 0
      }
      // A game can be installed into a library added since the last look.
      this.libraries = await steamLibraries(dir)
    } else if (
      logged.totalBytes !== null &&
      (logged.totalBytes !== game.loggedTotal || logged.startedBytes !== game.startedBytes)
    ) {
      // Paused and started again: counted afresh from what Steam says it had, time saved kept.
      game.startedBytes = logged.startedBytes ?? 0
      game.loggedTotal = logged.totalBytes
      game.carried = 0
    }
    const found = await findAppManifest(this.libraries ?? [dir], logged.appId)
    const tracked = this.game
    if (found && tracked?.appId === logged.appId) {
      tracked.name = found.manifest.name
      tracked.manifestDownloaded = found.manifest.bytesDownloaded
      tracked.manifestTotal = found.manifest.bytesToDownload
    }
  }

  /** Tells of a game that Steam's log says finished, not one it paused. */
  private gameEnded(game: TrackedGame, now = Date.now()): void {
    const finished = this.steamLog?.ends?.get(game.appId) === true
    if (!finished || !game.name || game.appId === REDISTRIBUTABLES) return
    if (now - game.since < TOLD_AFTER_MS) return
    const seconds = game.sawStart ? Math.round((now - game.since) / 1000) : null
    const saved = Math.round(game.savedSeconds)
    this.deps.log(`${game.name} (${game.appId}) finished downloading`)
    this.deps.onEvent?.({
      kind: 'download-finished',
      name: game.name,
      seconds,
      savedSeconds: seconds !== null && saved >= 60 ? saved : null
    })
  }

  private gameView(): GameDownload | null {
    const game = this.game
    if (!game?.name) return null
    const totalBytes = game.manifestTotal || game.loggedTotal
    const downloaded = Math.max(game.manifestDownloaded, game.startedBytes + game.carried)
    return {
      appId: game.appId,
      name: game.name,
      downloadedBytes: totalBytes > 0 ? Math.min(downloaded, totalBytes) : downloaded,
      totalBytes,
      savedSeconds: Math.round(game.savedSeconds)
    }
  }

  /** What Steam's log says, read again only when the log has changed. */
  private async steamUsing(address: string): Promise<boolean | null> {
    this.steamLog ??= {
      dir: await (this.deps.steamDir ?? findSteamDir)().catch(() => null),
      mtimeMs: -1,
      using: null,
      download: null,
      rates: null,
      ends: null
    }
    const { dir } = this.steamLog
    if (!dir) return null
    try {
      const { mtimeMs } = await stat(join(dir, 'logs', 'content_log.txt'))
      if (mtimeMs !== this.steamLog.mtimeMs) {
        const text = await readContentLogTail(dir)
        const sightings = text ? findCacheSightings(text) : []
        this.steamLog.mtimeMs = mtimeMs
        this.steamLog.using =
          text === null ? null : sightings[sightings.length - 1]?.address === address
        this.steamLog.download = text ? currentDownload(text) : null
        this.steamLog.rates = text ? loggedRates(text) : null
        this.steamLog.ends = text ? updateEnds(text) : null
      }
      return this.steamLog.using
    } catch {
      return null
    }
  }

  private hint(lastRequestAt: number | null, now: number): Hint {
    const { hostsEntry, steamUsing, steamRunning } = this.checks
    const waitedLongEnough =
      this.steamStartedAt !== null && now - this.steamStartedAt >= HINT_AFTER_MS
    return this.running?.address === LOOPBACK &&
      hostsEntry === 'set' &&
      steamUsing === false &&
      steamRunning === true &&
      lastRequestAt === null &&
      waitedLongEnough
      ? 'try-lan'
      : null
  }

  private view(now = Date.now()): ControllerView {
    const stats = this.boost?.stats(now)
    const perNetwork = new Map((stats?.networks ?? []).map((network) => [network.id, network]))
    const settings = this.deps.settings()
    const lastRequestAt = stats?.lastRequestAt ?? null
    const shown = (this.deps.networks() ?? []).filter((iface) => iface.kind !== 'bridge')
    const names = friendlyNames(shown)
    const networks = shown
      .map((iface): NetworkView => {
        const own = settings.networks[iface.id] ?? {}
        const live = perNetwork.get(iface.id)
        const role = this.role(iface)
        return {
          id: iface.id,
          label: own.name ?? names.get(iface.id) ?? iface.displayName,
          adapter: iface.displayName,
          customName: own.name ?? null,
          kind: iface.kind,
          virtual: iface.virtual === true,
          address:
            iface.addresses.find((entry) => entry.family === 4)?.address ??
            iface.addresses[0]?.address ??
            null,
          role,
          enabled: enabledFor(iface, own),
          dailyCapBytes: own.dailyCapBytes ?? null,
          usedTodayBytes: this.deps.usage.usedToday(iface.id),
          monthlyCapBytes: own.monthlyCapBytes ?? null,
          monthStartDay: own.monthStartDay ?? 1,
          usedThisMonthBytes: this.deps.usage.usedThisMonth(iface.id, own.monthStartDay),
          cappedBy: role === 'capped' ? this.cappedBy(iface.id) : null,
          limitBytesPerSec: own.limitBytesPerSec ?? null,
          metered: this.meteredOf(iface),
          speedBytesPerSec: live?.speedBytesPerSec ?? 0,
          inflight: live?.inflight ?? 0,
          resting: live?.resting ?? false
        }
      })
      .sort((a, b) => ROLE_ORDER[a.role] - ROLE_ORDER[b.role] || a.label.localeCompare(b.label))
    const boost: BoostStatus = {
      state: this.state,
      error: this.error,
      address: this.running?.address ?? this.desiredAddress(),
      httpsPassthrough: Boolean(this.boost?.listening().tls),
      ...this.checks,
      lastRequestAt,
      speedBytesPerSec: stats?.speedBytesPerSec ?? 0,
      sessionBytes: this.boost ? this.sessionBytes : 0,
      requests: {
        active: stats?.requests.active ?? 0,
        waiting: stats?.requests.waiting ?? 0,
        done: stats?.requests.done ?? 0,
        failed: stats?.requests.failed ?? 0
      },
      hint: this.hint(lastRequestAt, now),
      download: this.gameView(),
      savedSecondsTotal: Math.round(this.deps.usage.savedSeconds)
    }
    return { boost, networks, advice: this.advice(shown, perNetwork, boost, now) }
  }

  /** The facts there is something to say about, or not: advice.ts decides. */
  private advice(
    shown: readonly NetworkInterfaceInfo[],
    live: ReadonlyMap<string, SteamBoostNetworkStatus>,
    boost: BoostStatus,
    now: number
  ): Advice[] {
    const settings = this.deps.settings()
    const details = new Map<string, ConnectionDetails>()
    for (const iface of shown) {
      const known = this.detailsOf(iface)
      if (known) details.set(iface.id, known)
    }
    if (this.lostWifi && this.lostDetails) details.set(this.lostWifi.info.id, this.lostDetails)
    const { lastRequestAt } = boost
    return adviceFor({
      now,
      platform: this.deps.platform ?? process.platform,
      networks: shown.map((iface) => {
        const own = settings.networks[iface.id]
        return {
          info: iface,
          role: this.role(iface),
          metered: this.meteredOf(iface),
          hasCap: own?.dailyCapBytes !== undefined || own?.monthlyCapBytes !== undefined,
          failingForMs: live.get(iface.id)?.resting ? now - (this.failing.get(iface.id) ?? now) : 0
        }
      }),
      details,
      routes: this.routes,
      keepsOne: this.keepsOne,
      lostWifi: this.lostWifi,
      boost,
      lastHereAt:
        this.listeningSince === null
          ? null
          : Math.max(this.listeningSince, lastRequestAt ?? 0, this.lastCarriedAt ?? 0),
      usedHere: lastRequestAt !== null,
      steam: this.steamLog?.rates ?? null,
      dismissed: settings.dismissedAdvice
    })
  }

  /** Takes a fresh look and tells the window if anything changed (or `always`). */
  private emit(always: boolean): void {
    const view = this.view()
    const json = JSON.stringify(view)
    if (!always && json === this.lastJson) return
    this.lastJson = json
    this.current = view
    this.deps.onChange()
  }
}

/** What tells the network an adapter is on from the next one it joins: its IPv4 address. Not the IPv6
 * ones, which come and go by themselves, unless there are no others. */
function addressKey(iface: NetworkInterfaceInfo): string {
  const v4 = iface.addresses.filter((entry) => entry.family === 4)
  return (v4.length > 0 ? v4 : iface.addresses).map((entry) => entry.address).join(' ')
}

/** `details`, with what they don't say as it was `last`, on the same network. A program that was too
 * slow to answer once leaves gaps, not news. */
function withLast(details: ConnectionDetails, last: ConnectionDetails): ConnectionDetails {
  const gateway = details.gateway ?? last.gateway
  return {
    gateway,
    gatewayMac: details.gatewayMac ?? (gateway === last.gateway ? last.gatewayMac : null),
    dnsServers: details.dnsServers.length > 0 ? details.dnsServers : last.dnsServers,
    metered: details.metered ?? last.metered
  }
}

/** Whether a network is switched on: as it was set here, else on, but off for a virtual one. */
function enabledFor(iface: NetworkInterfaceInfo, own: NetworkSettings | undefined): boolean {
  return own?.enabled ?? !iface.virtual
}

async function resolveTrigger(): Promise<string | null> {
  try {
    return (await lookup(TRIGGER_HOST, { family: 4 })).address
  } catch {
    return null
  }
}
