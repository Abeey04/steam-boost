import type { Advice, BoostStatus, NetworkRole } from '../shared/boost'
import type { NetworkInterfaceInfo } from '../shared/network'
import type { ConnectionDetails } from './network/details'
import { sharedLines } from './network/lines'
import { isTether } from './network/names'
import type { LoggedRates } from './steam/contentLog'
import { vpnInCharge, type DefaultRoutes } from './steam/defaultRoutes'

// What's worth telling the person at the PC: something is in the way of a faster download, or is
// using up their phone's data, and they can do something about it. Worked out from facts that
// boostController.ts gathers, so each can be tried here without being so on this computer.
//
// Nothing is said on a guess. Where a fact isn't known there's no advice, and where one could have
// another reason it takes more than one sign: an advice that turns out wrong is read once, and then
// none of them are.

/** A speed in Steam's log that's a download, not the odds and ends around one. */
const DOWNLOADING_BYTES_PER_SEC = 125_000
/** How many of them in a row, with nothing coming here, before it's no coincidence. Steam logs one
 * a minute. */
const RATES_ELSEWHERE = 3
/** What each is the speed of: the minute before it, and some. */
const RATE_COVERS_MS = 75_000
/** Older than this, the latest says nothing about now. */
const RATE_LASTS_MS = 100_000
/** How long a network has to have been failing before it's called blocked: longer than a line is
 * down for, now and then. */
const BLOCKED_AFTER_MS = 30_000

/** A network, as far as advice goes. */
export interface AdviceNetwork {
  info: NetworkInterfaceInfo
  role: NetworkRole
  /** What it carries counts against a data plan; null: can't be told. */
  metered: boolean | null
  /** It has a cap, for a day or a month, used up or not. */
  hasCap: boolean
  /** How long it has been failing: resting now, with nothing come over it since it first had to.
   * 0: it isn't. */
  failingForMs: number
}

/** Wi-Fi that went after a cable or a phone came in, which is still there: `beside`, by its id. */
export interface LostWifi {
  info: NetworkInterfaceInfo
  beside: string
}

export interface AdviceFacts {
  now: number
  platform: NodeJS.Platform
  networks: readonly AdviceNetwork[]
  /** By network id. `lostWifi`'s too, as they were. */
  details: ReadonlyMap<string, ConnectionDetails>
  routes: DefaultRoutes | null
  /** Whether Windows keeps only one connection; null: not known, or not Windows. */
  keepsOne: boolean | null
  lostWifi: LostWifi | null
  boost: Pick<BoostStatus, 'state' | 'hostsEntry' | 'steamUsing' | 'steamRunning' | 'hint'>
  /** When Steam last sent something here, or something came for it, or the boost started. */
  lastHereAt: number | null
  /** Steam has sent something here since the boost started. */
  usedHere: boolean
  /** The speeds in Steam's log; null: there's no log. */
  steam: LoggedRates | null
  /** Advice waved away for good, by id. */
  dismissed: readonly string[]
}

/** What there is to say now, the most pressing first. */
export function adviceFor(facts: AdviceFacts): Advice[] {
  return [
    ...steamNotUsing(facts),
    ...vpn(facts),
    ...meteredIsDefault(facts),
    ...meteredNoCap(facts),
    ...windowsDropsWifi(facts),
    ...sameLine(facts)
  ].filter((advice) => !facts.dismissed.includes(advice.id))
}

const isActive = (network: AdviceNetwork): boolean => network.role === 'active'
/** Switched on, with a way to the internet. One that's used up its cap is back tomorrow. */
const isUsed = (network: AdviceNetwork): boolean => isActive(network) || network.role === 'capped'
const isOwnLine = (network: AdviceNetwork): boolean => !network.info.virtual

/** Every connection the boost could use has only failed lately. */
const allBlocked = (networks: readonly AdviceNetwork[]): boolean =>
  networks.length > 0 && networks.every((network) => network.failingForMs >= BLOCKED_AFTER_MS)

/** Steam says it's downloading, and nothing has come here all that time. Not when it couldn't have
 * come here, when Steam never did use the boost, or when what came was turned down here: starting
 * Steam again wouldn't help with any of those. */
function steamNotUsing(facts: AdviceFacts): Advice[] {
  const { boost, steam, lastHereAt, now } = facts
  const active = facts.networks.filter(isActive)
  const couldUse =
    boost.state === 'on' &&
    boost.hostsEntry === 'set' &&
    boost.steamRunning === true &&
    boost.hint === null &&
    (boost.steamUsing === true || facts.usedHere) &&
    active.length > 0 &&
    !allBlocked(active)
  // From another computer of theirs, it's faster than anything here, and not over the internet.
  if (!couldUse || lastHereAt === null || !steam || steam.fromPeer) return []
  const latest = steam.rates.slice(-RATES_ELSEWHERE)
  const elsewhere =
    latest.length === RATES_ELSEWHERE &&
    now - latest[latest.length - 1].at < RATE_LASTS_MS &&
    latest.every(
      (rate) =>
        rate.bytesPerSec >= DOWNLOADING_BYTES_PER_SEC && rate.at - RATE_COVERS_MS > lastHereAt
    )
  return elsewhere ? [{ id: 'steam-not-using', kind: 'steam-not-using', fixable: false }] : []
}

/** A VPN that everything goes through, while nothing gets through around it: it blocks what does,
 * as many do by a setting called "kill switch". One that doesn't is in nobody's way, as the boost's
 * downloads go around it, and one that's switched on here is meant to be used. */
function vpn({ networks, routes, boost }: AdviceFacts): Advice[] {
  const id = vpnInCharge(
    networks.map((network) => network.info),
    routes
  )?.id
  const inCharge = networks.find((network) => network.info.id === id)
  const around = networks.filter((network) => isActive(network) && isOwnLine(network))
  return inCharge?.role === 'off' && boost.state === 'on' && allBlocked(around)
    ? [{ id: `vpn:${id}`, kind: 'vpn', fixable: false, networkId: inCharge.info.id }]
    : []
}

/** Everything on this computer goes over a phone's data, with another way out that costs nothing. */
function meteredIsDefault({ networks, routes, platform }: AdviceFacts): Advice[] {
  const main = networks.find((network) => network.info.id === routes?.main)
  if (!main || main.metered !== true || !isOwnLine(main)) return []
  const another = networks.some(
    (network) =>
      network !== main &&
      isOwnLine(network) &&
      network.metered === false &&
      routes?.routed.has(network.info.id)
  )
  if (!another) return []
  const { id, index } = main.info
  return [
    {
      id: `metered-is-default:${id}`,
      kind: 'metered-is-default',
      fixable: platform === 'win32' && index !== undefined,
      networkId: id
    }
  ]
}

/** A phone's data goes on Steam's downloads with no end to it. Only with another connection to
 * take over: alone, a cap would only hand the download back to Steam, over the same phone. */
function meteredNoCap({ networks }: AdviceFacts): Advice[] {
  const active = networks.filter(isActive)
  if (active.length < 2) return []
  return active
    .filter((network) => network.metered === true && !network.hasCap)
    .map(({ info }) => ({
      id: `metered-no-cap:${info.id}`,
      kind: 'metered-no-cap',
      fixable: false,
      networkId: info.id
    }))
}

/** Windows keeps one connection, on nearly every PC. It matters to whoever has Wi-Fi and something
 * else that it lets go of it for, or had until a moment ago, and would have two lines by it. */
function windowsDropsWifi({ networks, details, keepsOne, lostWifi }: AdviceFacts): Advice[] {
  if (keepsOne !== true) return []
  const here = networks
    .filter((network) => isUsed(network) && isOwnLine(network))
    .map((network) => network.info)
  const plugged = here.filter(isPluggedIn)
  const twoNow = here.some(
    (info) => info.kind === 'wifi' && plugged.some((other) => areApart(info, other, details))
  )
  const twoBefore = plugged.some(
    (other) => other.id === lostWifi?.beside && areApart(lostWifi.info, other, details)
  )
  return twoNow || twoBefore
    ? [{ id: 'windows-drops-wifi', kind: 'windows-drops-wifi', fixable: true }]
    : []
}

/** Connections that go through one router: more of them add nothing, or close to it. */
function sameLine({ networks, details }: AdviceFacts): Advice[] {
  const used = networks.filter(isUsed).map((network) => network.info)
  return sharedLines(used, details).map(({ ids, sure }) => ({
    id: `same-line:${[...ids].sort().join('+')}`,
    kind: 'same-line',
    fixable: false,
    networkIds: ids,
    sure
  }))
}

/** A cable or a phone: what Windows prefers to Wi-Fi. */
export const isPluggedIn = (info: NetworkInterfaceInfo): boolean =>
  !info.virtual && (info.kind === 'ethernet' || info.kind === 'usb')

/** Known to be two lines: a phone is one of its own, and two routers are two. */
function areApart(
  one: NetworkInterfaceInfo,
  two: NetworkInterfaceInfo,
  details: ReadonlyMap<string, ConnectionDetails>
): boolean {
  if (isTether(one) || isTether(two)) return true
  const known = [one, two].every((info) => details.get(info.id)?.gateway)
  return known && sharedLines([one, two], details).length === 0
}
