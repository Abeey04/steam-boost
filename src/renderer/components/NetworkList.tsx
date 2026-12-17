import { useEffect, useRef } from 'react'
import { api, colorStyle, useAction } from '../api'
import {
  dayMonth,
  formatBytes,
  formatSize,
  nextMonthStart,
  speedAmount,
  speedText,
  type SpeedUnit
} from '../format'
import { ChevronIcon, KindIcon } from '../icons'
import type { NetworkPatch, NetworkView } from '../types'
import { LimitsEditor, NameEditor } from './ConnectionEditor'
import { Switch } from './Switch'

/** The connection being edited, and what of it. The window keeps it, since advice opens one too. */
export interface Editing {
  id: string
  editor: 'limits' | 'name'
  /** Of its limits, the cap to start at; unset: the daily one. */
  at?: 'month'
}

/** What a network is doing, in a word or two. */
function activity(
  network: NetworkView,
  unit: SpeedUnit,
  running: boolean
): { text: string; tone?: string } {
  if (network.role === 'off') return { text: 'Off' }
  if (network.role === 'no-route') return { text: 'No internet', tone: 'muted' }
  if (network.role === 'capped') return { text: 'Cap reached', tone: 'warn' }
  // With the boost off (or not listening), nothing is carried.
  if (!running) return { text: 'Idle', tone: 'muted' }
  if (network.resting) return { text: 'Retrying', tone: 'warn' }
  if (network.speedBytesPerSec > 0) {
    return { text: speedText(network.speedBytesPerSec, unit), tone: 'live' }
  }
  return { text: 'Ready', tone: 'muted' }
}

/** What a capped connection waits for. */
function capReached(network: NetworkView): string {
  return network.cappedBy === 'month'
    ? `Reached its monthly cap, back on ${dayMonth(nextMonthStart(network.monthStartDay))}`
    : 'Reached its daily cap, back at midnight'
}

/** "31.2 GB of 50 GB this month", with a bar that fills up. */
function CapUsage({
  used,
  cap,
  when
}: {
  used: number
  cap: number
  when: 'today' | 'this month'
}): React.JSX.Element {
  const share = Math.min(1, used / cap)
  return (
    <div className="cap">
      <div>
        {formatBytes(used)} of {formatSize(cap)} {when}
      </div>
      <div className="meter" aria-hidden>
        <span
          className={share >= 1 ? 'full' : share > 0.85 ? 'near' : ''}
          style={{ width: `${share * 100}%` }}
        />
      </div>
    </div>
  )
}

function NetworkRow({
  network,
  color,
  unit,
  running,
  editing,
  busy,
  onEdit,
  onToggle
}: {
  network: NetworkView
  color: string
  unit: SpeedUnit
  running: boolean
  editing: Editing | null
  busy: boolean
  onEdit: (editing: Editing | null) => void
  onToggle: (enabled: boolean) => void
}): React.JSX.Element {
  const { id, label, dailyCapBytes, monthlyCapBytes, limitBytesPerSec } = network
  const { text, tone } = activity(network, unit, running)
  const limited = dailyCapBytes !== null || monthlyCapBytes !== null || limitBytesPerSec !== null
  const open = editing?.editor ?? null
  const buttons = { limits: useRef<HTMLButtonElement>(null), name: useRef<HTMLButtonElement>(null) }
  const toggle = (editor: Editing['editor']): void =>
    onEdit(open === editor ? null : { id, editor })
  const save = (patch: NetworkPatch): Promise<void> => api().setNetwork(id, patch)
  const close = (): void => onEdit(null)

  // Once an editor closes with the keyboard in it, the button that opens it has the keyboard.
  const { limits, name } = buttons
  const last = useRef(open)
  useEffect(() => {
    if (last.current && !open && document.activeElement === document.body) {
      ;(last.current === 'limits' ? limits : name).current?.focus()
    }
    last.current = open
  }, [open, limits, name])

  // The OS's own name, under the one shown here, when it says something that one doesn't: how to
  // find "Phone (USB tethering)" in Windows' settings, as "Ethernet 3".
  const adapter = network.adapter.toLowerCase() === label.toLowerCase() ? null : network.adapter
  const facts = [
    dailyCapBytes === null ? `${formatBytes(network.usedTodayBytes)} today` : null,
    limitBytesPerSec === null ? null : `limited to ${speedAmount(limitBytesPerSec, unit)} ${unit}`
  ].filter((fact) => fact !== null)
  return (
    <li className={`network role-${network.role}`} style={colorStyle(color)}>
      <span className="net-icon">
        <KindIcon kind={network.kind} size={18} />
      </span>
      <div className="net-main">
        <div className="net-title">
          <span
            className="net-name"
            title={network.address ? `${network.adapter} · ${network.address}` : network.adapter}
          >
            {label}
          </span>
          {network.metered && <span className="net-mark">Metered</span>}
        </div>
        {adapter && <div className="net-meta">{adapter}</div>}
        {dailyCapBytes !== null && (
          <CapUsage used={network.usedTodayBytes} cap={dailyCapBytes} when="today" />
        )}
        {monthlyCapBytes !== null && (
          <CapUsage used={network.usedThisMonthBytes} cap={monthlyCapBytes} when="this month" />
        )}
        {network.role === 'capped' && <div className="net-capped">{capReached(network)}</div>}
        <div className="net-usage">
          {facts.length > 0 && <span>{facts.join(' · ')}</span>}
          <span className="net-links">
            {network.role !== 'no-route' && (
              <button
                ref={limits}
                type="button"
                className="link"
                aria-expanded={open === 'limits'}
                aria-label={`${limited ? 'Change' : 'Set'} limits for ${label}`}
                onClick={() => toggle('limits')}
              >
                {limited ? 'Change limits' : 'Set limits'}
              </button>
            )}
            <button
              ref={name}
              type="button"
              className="link"
              aria-expanded={open === 'name'}
              aria-label={`Rename ${label}`}
              onClick={() => toggle('name')}
            >
              Rename
            </button>
          </span>
        </div>
      </div>
      <div className="net-side">
        <span className={`net-activity ${tone ?? ''}`}>{text}</span>
        <Switch
          size="sm"
          checked={network.enabled}
          disabled={busy}
          label={`Use ${label}`}
          onChange={onToggle}
        />
      </div>
      {open === 'limits' && (
        <LimitsEditor
          network={network}
          unit={unit}
          at={editing?.at ?? 'day'}
          onSave={save}
          onClose={close}
        />
      )}
      {open === 'name' && <NameEditor network={network} onSave={save} onClose={close} />}
    </li>
  )
}

/** Every connection the computer has, what each is carrying, and its switch and limits. */
export function NetworkList({
  networks,
  running,
  colorOf,
  unit,
  editing,
  onEdit,
  onError
}: {
  networks: NetworkView[]
  /** The boost is on and listening. */
  running: boolean
  colorOf: (id: string) => string
  unit: SpeedUnit
  editing: Editing | null
  onEdit: (editing: Editing | null) => void
  onError: (message: string) => void
}): React.JSX.Element {
  const { busy, run } = useAction(onError)
  const active = networks.filter((network) => network.role === 'active').length
  // Virtual machines', containers' and VPNs' adapters go in a fold of their own, off unless
  // switched on: most people never need them, and a VPN would only slow Steam down.
  const plugged = networks.filter((network) => !network.virtual)
  const others = networks.filter((network) => network.virtual)
  const othersOn = others.filter((network) => network.enabled).length
  // Ones switched off or capped are still there to use: the tip is for when there's no second.
  const usable = plugged.filter((network) => network.role !== 'no-route').length
  const rows = (list: NetworkView[]): React.JSX.Element => (
    <ul className="network-list">
      {list.map((network) => (
        <NetworkRow
          key={network.id}
          network={network}
          color={colorOf(network.id)}
          unit={unit}
          running={running}
          editing={editing?.id === network.id ? editing : null}
          busy={busy === network.id}
          onEdit={onEdit}
          onToggle={(enabled) =>
            void run(network.id, () => api().setNetwork(network.id, { enabled }))
          }
        />
      ))}
    </ul>
  )
  return (
    <section className="card networks">
      <header className="card-head">
        <h2>Connections</h2>
        <span className="muted">
          {active} {running ? 'in use' : 'ready'}
        </span>
      </header>
      {networks.length === 0 ? (
        <p className="empty">Looking for connections…</p>
      ) : (
        plugged.length > 0 && rows(plugged)
      )}
      {others.length > 0 && (
        <details className="others">
          <summary>
            <span className="others-title">Other adapters</span>
            <span className="muted">
              {others.length}
              {othersOn > 0 ? ` · ${othersOn} on` : ''}
            </span>
            <ChevronIcon size={16} className="chevron" />
          </summary>
          <p className="others-note">
            For virtual machines, containers and VPNs. Off unless you switch one on: a VPN would
            slow Steam&apos;s downloads down.
          </p>
          {rows(others)}
        </details>
      )}
      {usable < 2 && networks.length > 0 && (
        <p className="tip">
          Steam Boost adds speed when there&apos;s a second connection with its own internet: tether
          your phone over USB, or plug in a line from another provider. Wi-Fi and Ethernet to the
          same router share one line.
        </p>
      )}
      <p className="fine">
        Each piece of a download goes to whichever connection will finish it first.
      </p>
    </section>
  )
}
