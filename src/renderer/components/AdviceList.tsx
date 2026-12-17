import { useEffect, useId, useRef, useState } from 'react'
import { api, useAction } from '../api'
import { joinNames, RESTART_PROBLEM } from '../format'
import { AlertIcon, CheckIcon, ChevronIcon, InfoIcon, SpinnerIcon } from '../icons'
import type { Advice, AppState, NetworkView } from '../types'

/** What one piece of advice says, and what can be done about it from here. */
interface Words {
  /** On its own line, whether it's open or not. */
  title: string
  /** What's happening, and what that costs. */
  text: string
  /** It's costing speed or money now, rather than being worth knowing. */
  pressing: boolean
  action?: {
    label: string
    /** In the button's place while it works. */
    doing: string
    /** Resolves to what to say when it's done; nothing when there's nothing to add. */
    run: () => Promise<Done | void> | void
  }
}

/** What's said in the advice's place once it's gone for having been put right. */
interface Done {
  title: string
  text: string
}

function words(
  advice: Advice,
  networks: readonly NetworkView[],
  onSetCap: (networkId: string) => void
): Words {
  const nameOf = (id: string): string =>
    networks.find((network) => network.id === id)?.label ?? 'A connection'
  const fix = async (done: Done): Promise<Done> => {
    await api().fixAdvice(advice.id)
    return done
  }
  switch (advice.kind) {
    case 'same-line': {
      const names = joinNames(advice.networkIds.map(nameOf))
      // What would add speed, unless it's there already.
      const more = networks.some(
        ({ id, role }) => role === 'active' && !advice.networkIds.includes(id)
      )
        ? ''
        : " For more speed, add a connection with its own internet, like a phone's mobile data."
      return advice.sure
        ? {
            title: `${names} share one internet line`,
            text: `They go through the same router, so together they're usually no faster than one of them alone.${more}`,
            pressing: false
          }
        : {
            title: `${names} probably share one internet line`,
            text: `They seem to go through the same router, so using them together may add nothing.${more}`,
            pressing: false
          }
    }
    case 'windows-drops-wifi':
      return {
        title: 'Windows keeps only one connection',
        text: advice.fixable
          ? "It lets go of Wi-Fi when you plug in a cable or a phone, which leaves Steam Boost nothing to add. Windows can keep both: it asks for permission, and it counts once you've restarted Windows."
          : 'It lets go of Wi-Fi when you plug in a cable or a phone, which leaves Steam Boost nothing to add. Join Wi-Fi again from the network menu in the taskbar.',
        pressing: true,
        action: advice.fixable
          ? {
              label: 'Keep both connections',
              doing: 'Waiting for Windows…',
              run: () =>
                fix({
                  title: 'Windows will keep both connections',
                  text: 'Restart Windows for that to count.'
                })
            }
          : undefined
      }
    case 'metered-is-default': {
      const name = nameOf(advice.networkId)
      return {
        title: `Everything on this PC is using ${name}`,
        text: advice.fixable
          ? 'Not only Steam: all of it counts against that data plan. Steam Boost can put it behind your other connections and still use it for Steam. Windows asks for permission.'
          : "Not only Steam: all of it counts against that data plan. Your system's network settings can put another connection first, and Steam Boost still uses this one for Steam.",
        pressing: true,
        action: advice.fixable
          ? {
              label: 'Keep it for Steam only',
              doing: 'Waiting for Windows…',
              run: () =>
                fix({
                  title: `${name} is for Steam only now`,
                  text: 'Everything else on this PC uses your other connections.'
                })
            }
          : undefined
      }
    }
    case 'metered-no-cap':
      return {
        title: `${nameOf(advice.networkId)} has no data cap`,
        text: "Steam's downloads count against its data plan, and one game can be 50 GB or more. With a cap, Steam Boost stops using it there and carries on over the rest.",
        pressing: true,
        action: {
          label: 'Set a monthly cap',
          doing: 'Set a monthly cap',
          run: () => onSetCap(advice.networkId)
        }
      }
    case 'vpn':
      return {
        title: `A VPN is on: ${nameOf(advice.networkId)}`,
        text: "It carries everything else on this PC, and Steam's downloads go around it. If they're slow or stop, the VPN is holding them up: turn it off while you download.",
        pressing: false
      }
    case 'steam-not-using':
      return {
        title: 'Restart Steam to bring the boost back',
        text: "Its downloads have stopped coming through here, so they get only one connection's speed. Steam looks for Steam Boost when it starts.",
        pressing: true,
        action: {
          label: 'Restart Steam',
          doing: 'Restarting Steam…',
          run: async () => {
            const result = await api().restartSteam()
            const problem = RESTART_PROBLEM[result]
            if (problem) throw new Error(problem)
            return {
              title: 'Steam is starting again',
              text: "If the download doesn't carry on by itself, start it again in Steam."
            }
          }
        }
      }
  }
}

function AdviceItem({
  advice,
  open,
  networks,
  onToggle,
  onSetCap,
  onDone
}: {
  advice: Advice
  open: boolean
  networks: readonly NetworkView[]
  onToggle: () => void
  onSetCap: (networkId: string) => void
  onDone: (id: string, done: Done) => void
}): React.JSX.Element {
  const panel = useId()
  const [problem, setProblem] = useState<string | null>(null)
  const { busy, run } = useAction(setProblem)
  const { title, text, pressing, action } = words(advice, networks, onSetCap)
  const act = (): void => {
    if (!action || busy) return
    setProblem(null)
    void run('act', async () => {
      const done = await action.run()
      if (done) onDone(advice.id, done)
    })
  }
  return (
    <li className={`advice-item${open ? ' open' : ''}`}>
      <h3 className="advice-heading">
        <button
          type="button"
          className="advice-head"
          aria-expanded={open}
          aria-controls={panel}
          onClick={onToggle}
        >
          <span className={`advice-icon${pressing ? ' pressing' : ''}`}>
            {pressing ? <AlertIcon size={18} /> : <InfoIcon size={18} />}
          </span>
          <span className="advice-title">{title}</span>
          <ChevronIcon size={16} className="chevron" />
        </button>
      </h3>
      <div className="advice-body" id={panel} hidden={!open}>
        <p>{text}</p>
        {problem && (
          <p className="problem" role="alert">
            {problem}
          </p>
        )}
        <div className="advice-actions">
          {action && (
            <button type="button" className="btn" aria-disabled={busy !== null} onClick={act}>
              {busy === 'act' && <SpinnerIcon size={14} />}
              {busy === 'act' ? action.doing : action.label}
            </button>
          )}
          <button
            type="button"
            className="link quiet"
            aria-disabled={busy !== null}
            onClick={() => {
              if (!busy) void run('dismiss', () => api().dismissAdvice(advice.id))
            }}
          >
            Don&apos;t show this again
          </button>
        </div>
      </div>
    </li>
  )
}

/** Once a fix is through, how long its advice gets to go before it's taken as still there: the
 * administrator prompt was turned down, say. */
const FIXED_WITHIN_MS = 3000

/** What's in the way of a faster download, or of a phone's data, and what to do about it: the most
 * important one open, the others a line each. */
export function AdviceList({
  state,
  onSetCap
}: {
  state: AppState
  /** Opens a connection's limits, at its monthly cap. */
  onSetCap: (networkId: string) => void
}): React.JSX.Element | null {
  const { advice, networks } = state
  /** The one opened here; null: all closed. Until one is, the first is. */
  const [opened, setOpened] = useState<string | null | undefined>(undefined)
  const [done, setDone] = useState<(Done & { id: string }) | null>(null)
  const list = useRef<HTMLUListElement>(null)
  const open = advice.some(({ id }) => id === opened)
    ? opened
    : opened === null
      ? null
      : advice[0]?.id

  // Put right means gone: the main process looks again after a fix, and leaves out what's fixed.
  const gone = done !== null && !advice.some(({ id }) => id === done.id)
  useEffect(() => {
    if (!done || gone) return
    const timer = setTimeout(() => setDone(null), FIXED_WITHIN_MS)
    return () => clearTimeout(timer)
  }, [done, gone])

  // When one goes while it has the keyboard, the next one takes it.
  const ids = advice.map(({ id }) => id).join()
  const hadFocus = useRef(false)
  useEffect(() => {
    if (hadFocus.current && document.activeElement === document.body) {
      list.current?.querySelector<HTMLElement>('.advice-head')?.focus()
    }
  }, [ids])

  if (advice.length === 0 && !gone) return null
  return (
    <section
      className="card advice"
      onFocus={() => (hadFocus.current = true)}
      onBlur={(event) => {
        // Not when the element that has it is being taken away: nothing takes it over then.
        if (event.relatedTarget) hadFocus.current = false
      }}
    >
      <h2 className="sr-only">Worth knowing</h2>
      {done && gone && (
        <div className="advice-done" role="status">
          <span className="step-mark" aria-hidden>
            <CheckIcon size={14} />
          </span>
          <div>
            <div className="advice-title">{done.title}</div>
            <p>{done.text}</p>
          </div>
          <button type="button" className="link" onClick={() => setDone(null)}>
            OK
          </button>
        </div>
      )}
      {advice.length > 0 && (
        <ul className="advice-list" ref={list}>
          {advice.map((each) => (
            <AdviceItem
              key={each.id}
              advice={each}
              open={each.id === open}
              networks={networks}
              onToggle={() => setOpened(each.id === open ? null : each.id)}
              onSetCap={onSetCap}
              onDone={(id, said) => setDone({ id, ...said })}
            />
          ))}
        </ul>
      )}
    </section>
  )
}
