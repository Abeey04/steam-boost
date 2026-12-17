import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'
import {
  HISTORY_SECONDS,
  type AppState,
  type NetworkView,
  type SpeedSample,
  type SteamBoostApi
} from '../shared/boost'

// The window's side of things: the state as the main process sends it, and running its actions.

declare global {
  interface Window {
    steamBoost: SteamBoostApi
  }
}

export const api = (): SteamBoostApi => window.steamBoost

/** The latest AppState; null until the main process has one. */
export function useAppState(): AppState | null {
  const [state, setState] = useState<AppState | null>(null)
  useEffect(() => {
    let alive = true
    const stop = api().onState((next) => setState(next))
    void api()
      .getState()
      .then((first) => {
        if (alive && first) setState((current) => current ?? first)
      })
    return () => {
      alive = false
      stop()
    }
  }, [])
  return state
}

/** What a failed action says, without Electron's "Error invoking remote method …" in front. */
export function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')
}

/** Runs one action at a time per component, saying which one is busy, and hands failures to
 * `onError`. Asked for another while one runs, it does nothing: so a button can stay as it is,
 * keyboard and all, marked aria-disabled rather than disabled, which would drop the keyboard. */
export function useAction(onError: (message: string) => void): {
  busy: string | null
  run: <T>(key: string, action: () => Promise<T>) => Promise<T | undefined>
} {
  const [busy, setBusy] = useState<string | null>(null)
  const running = useRef(false)
  const run = useCallback(
    async <T>(key: string, action: () => Promise<T>): Promise<T | undefined> => {
      if (running.current) return undefined
      running.current = true
      setBusy(key)
      try {
        return await action()
      } catch (error) {
        onError(errorMessage(error))
        return undefined
      } finally {
        running.current = false
        setBusy(null)
      }
    },
    [onError]
  )
  return { busy, run }
}

/** Says something to a screen reader, once (App's Announcer). */
export const AnnounceContext = createContext<(text: string) => void>(() => undefined)

/** What's in the window's one place for announcements: what `announce` was last given, until it
 * has had time to be said. Then it's emptied, so it isn't read again with the rest. */
export function useAnnouncer(): [said: string, announce: (text: string) => void] {
  const [said, setSaid] = useState('')
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const announce = useCallback((text: string) => {
    clearTimeout(timer.current)
    setSaid(text)
    timer.current = setTimeout(() => setSaid(''), 5000)
  }, [])
  useEffect(() => () => clearTimeout(timer.current), [])
  return [said, announce]
}

/** Announces `text` each time it changes, once it has stayed so for `settleMs`: a count that
 * flickers between two values is said by nobody. Null: nothing to say. Not at first, since a
 * screen reader reads the window then anyway. */
export function useAnnounceChanges(
  text: string | null,
  settleMs = 0,
  /** Where there's no AnnounceContext above. */
  own?: (text: string) => void
): void {
  const fromAbove = useContext(AnnounceContext)
  const announce = own ?? fromAbove
  const last = useRef(text)
  useEffect(() => {
    if (text === last.current) return
    const timer = setTimeout(() => {
      last.current = text
      if (text) announce(text)
    }, settleMs)
    return () => clearTimeout(timer)
  }, [text, settleMs, announce])
}

/** When what has the keyboard in `area` goes, a button replaced by what it started, the keyboard
 * goes to `fallback` rather than back to the top of the window. Looked at each time `key`
 * changes. */
export function useFocusFallback(
  area: React.RefObject<HTMLElement | null>,
  fallback: () => HTMLElement | null | undefined,
  key: unknown
): void {
  /** The last to have the keyboard was in `area`: taking an element away moves it nowhere. */
  const had = useRef(false)
  const take = useRef(fallback)
  take.current = fallback
  useEffect(() => {
    const focusIn = (event: FocusEvent): void => {
      had.current = area.current?.contains(event.target as Node) ?? false
    }
    document.addEventListener('focusin', focusIn)
    return () => document.removeEventListener('focusin', focusIn)
  }, [area])
  useEffect(() => {
    if (had.current && document.activeElement === document.body) take.current()?.focus()
  }, [key])
}

/** `samples` from the minute up to `now`. By the time, not by how many there are: a window that was
 * minimised for a while, or a computer that slept, has a gap in them. */
const lastMinute = (samples: readonly SpeedSample[], now: number): SpeedSample[] =>
  samples.filter(({ time }) => time <= now && time > now - HISTORY_SECONDS * 1000)

/** Each network's speed, once a second, for the last minute: the chart's data. It starts from what
 * the main process kept while there was no window, and goes on here on a clock of its own, since
 * the main process only sends what changed. */
export function useSpeedHistory(state: AppState | null): SpeedSample[] {
  const latest = useRef(state)
  latest.current = state
  const [samples, setSamples] = useState<SpeedSample[]>([])
  useEffect(() => {
    let alive = true
    const catchUp = async (): Promise<void> => {
      const kept = await api()
        .getHistory()
        .catch(() => [])
      const until = kept.at(-1)?.time ?? Number.NEGATIVE_INFINITY
      if (alive) setSamples((taken) => [...kept, ...taken.filter(({ time }) => time > until)])
    }
    // Chromium slows the timers of a window that's minimised: what it missed is there to ask for.
    const shown = (): void => void (document.visibilityState === 'visible' && catchUp())
    void catchUp()
    document.addEventListener('visibilitychange', shown)
    const timer = setInterval(() => {
      const current = latest.current
      if (!current) return
      const time = Date.now()
      const speeds = Object.fromEntries(
        current.networks.map(({ id, speedBytesPerSec }) => [id, speedBytesPerSec])
      )
      setSamples((previous) => [...lastMinute(previous, time), { time, speeds }])
    }, 1000)
    return () => {
      alive = false
      clearInterval(timer)
      document.removeEventListener('visibilitychange', shown)
    }
  }, [])
  return samples
}

/** Each network's average over the last `seconds` of samples, a second without it counting as
 * nothing: steadier than one second's speeds, for the gain and the time left. */
export function averageSpeeds(
  samples: readonly SpeedSample[],
  seconds: number
): Record<string, number> {
  const recent = samples.slice(-seconds)
  const sums: Record<string, number> = {}
  for (const sample of recent) {
    for (const [id, speed] of Object.entries(sample.speeds)) sums[id] = (sums[id] ?? 0) + speed
  }
  for (const id of Object.keys(sums)) sums[id] /= recent.length
  return sums
}

/** Each kind's colour, as on the website and in the logo: Wi-Fi blue, a phone orange, Ethernet
 * purple (docs/theme.css). */
const KIND_COLORS: Partial<Record<NetworkView['kind'], string>> = {
  wifi: 'var(--wifi)',
  usb: 'var(--phone)',
  ethernet: 'var(--ethernet)'
}
/** For a second network of a kind, and kinds without a colour of their own (styles.css). */
const EXTRA_COLORS = ['var(--teal)', 'var(--pink)', 'var(--gold)']

/** What the window has seen of each connection: the last minute's chart still shows one that has
 * gone, under the colour and the name it had. */
export interface SeenNetworks {
  /** A colour that stays put for the session: its kind's, unless a network seen earlier has that
   * one, and then the first spare. */
  colorOf: (id: string) => string
  /** The order they were first seen in, for anything that should keep it (the chart's bands). */
  rankOf: (id: string) => number
  /** Its own id when the window never saw it: unplugged just before it opened. On Windows that's
   * the adapter's name. */
  labelOf: (id: string) => string
}

export function useSeenNetworks(networks: readonly NetworkView[]): SeenNetworks {
  const seen = useRef(new Map<string, { color: string; label: string }>())
  const [lookUp] = useState<SeenNetworks>(() => {
    const find = (id: string): { color: string; label: string } => {
      const known = seen.current.get(id)
      if (known) return known
      const made = { color: spareColor(seen.current), label: id }
      seen.current.set(id, made)
      return made
    }
    return {
      colorOf: (id) => find(id).color,
      rankOf: (id) => [...seen.current.keys()].indexOf(id),
      labelOf: (id) => find(id).label
    }
  })
  for (const { id, label, kind, virtual } of networks) {
    // A WSL switch says it's Ethernet: the colour stays the real Ethernet's.
    const own = virtual ? undefined : KIND_COLORS[kind]
    const color = seen.current.get(id)?.color ?? spareColor(seen.current, own)
    seen.current.set(id, { color, label })
  }
  return lookUp
}

/** `own`, or the first spare when another network has it. */
function spareColor(seen: ReadonlyMap<string, { color: string }>, own?: string): string {
  const taken = new Set([...seen.values()].map(({ color }) => color))
  const free = [own, ...EXTRA_COLORS].find((color) => color !== undefined && !taken.has(color))
  return free ?? EXTRA_COLORS[seen.size % EXTRA_COLORS.length]
}

/** Each game's art, asked for once per window. */
const artFor = new Map<number, Promise<string | null>>()

/** The header art Steam keeps for a game, as a data: URL; null while it loads, or if there's
 * none. */
export function useGameArt(appId: number | null): string | null {
  const [art, setArt] = useState<{ appId: number; url: string | null } | null>(null)
  useEffect(() => {
    if (appId === null) return
    let alive = true
    let pending = artFor.get(appId)
    if (!pending) {
      pending = api()
        .gameArt(appId)
        .catch(() => null)
      artFor.set(appId, pending)
    }
    void pending.then((url) => {
      if (alive) setArt({ appId, url })
    })
    return () => {
      alive = false
    }
  }, [appId])
  return art && art.appId === appId ? art.url : null
}

/** `text` for a screen reader to say each time it changes, for as long as that takes: what's on
 * screen says it to everyone else. Nothing at first, since it reads the window then anyway. */
export function useAnnounced(text: string): string {
  const [said, setSaid] = useState('')
  const last = useRef(text)
  useEffect(() => {
    if (text === last.current) return
    last.current = text
    setSaid(text)
    const timer = setTimeout(() => setSaid(''), 5000)
    return () => clearTimeout(timer)
  }, [text])
  return said
}

/** Sets --c, the colour styles.css draws a connection's marks in, on an element. */
export function colorStyle(color: string): React.CSSProperties {
  return { '--c': color } as React.CSSProperties
}

/** A value kept in localStorage: only for this window's own conveniences (the speed unit). */
export function useStoredState<T extends string>(
  key: string,
  fallback: T,
  allowed: readonly T[]
): [T, (value: T) => void] {
  const [value, setValue] = useState<T>(() => {
    try {
      const stored = localStorage.getItem(key) as T | null
      return stored && allowed.includes(stored) ? stored : fallback
    } catch {
      return fallback
    }
  })
  const set = useCallback(
    (next: T) => {
      setValue(next)
      try {
        localStorage.setItem(key, next)
      } catch {
        // Not kept, then.
      }
    },
    [key]
  )
  return [value, set]
}
