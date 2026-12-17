import { useEffect, useId, useRef, useState } from 'react'
import { useAction } from '../api'
import {
  dayMonth,
  formatBytes,
  nextMonthStart,
  ordinal,
  parseSize,
  parseSpeed,
  sizeAmount,
  speedAmount,
  type SpeedUnit
} from '../format'
import type { NetworkPatch, NetworkView } from '../types'

// The forms that open under a connection's row: its limits, and its name. Enter saves and Escape
// closes. What's wrong with something typed is said beside it, and nothing typed is lost over it.

/** The slowest a connection can be told to go: any lower and the app raises it to this
 * (main/settings.ts), because Steam would give up waiting and go around the boost. */
const SLOWEST = 256 * 1024

/** Units as a screen reader should say them. */
const SPOKEN: Record<'GB' | SpeedUnit, string> = {
  GB: 'gigabytes',
  'MB/s': 'megabytes a second',
  Mbps: 'megabits a second'
}

type Save = (patch: NetworkPatch) => Promise<void>

/** One of these forms: its fields, then what went wrong with saving, if anything did. */
function EditorForm({
  label,
  busy,
  problem,
  extra,
  onSubmit,
  onClose,
  children
}: {
  label: string
  busy: boolean
  problem: string | null
  /** A button between Save and Cancel. */
  extra?: React.ReactNode
  onSubmit: () => void
  onClose: () => void
  children: React.ReactNode
}): React.JSX.Element {
  const form = useRef<HTMLFormElement>(null)
  // Advice opens one from further up the window: all of it comes into view, not just its field.
  useEffect(() => {
    // In braces: newer Chromium has this return a promise, which isn't an effect's clean-up.
    form.current?.scrollIntoView({ block: 'nearest' })
  }, [])
  return (
    <form
      ref={form}
      className="editor"
      aria-label={label}
      noValidate
      onSubmit={(event) => {
        event.preventDefault()
        if (!busy) onSubmit()
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') onClose()
      }}
    >
      {children}
      {problem && (
        <p className="problem" role="alert">
          {problem}
        </p>
      )}
      <div className="editor-actions">
        <button type="submit" className="btn btn-primary" aria-disabled={busy}>
          Save
        </button>
        {extra}
        <button type="button" className="link" onClick={onClose}>
          Cancel
        </button>
      </div>
    </form>
  )
}

/** A number with its unit, and a line under it: what it's for, or what's wrong with it. */
function AmountField({
  label,
  unit,
  value,
  placeholder,
  hint,
  problem,
  input,
  onChange,
  children
}: {
  label: string
  unit: 'GB' | SpeedUnit
  value: string
  /** What it means left empty. */
  placeholder: string
  hint: string
  problem: string | null
  input: React.RefObject<HTMLInputElement | null>
  onChange: (text: string) => void
  children?: React.ReactNode
}): React.JSX.Element {
  const id = useId()
  return (
    <div className="field">
      <label className="field-label" htmlFor={id}>
        {label}
        <span className="sr-only">, in {SPOKEN[unit]}</span>
      </label>
      <div className="field-entry">
        <input
          ref={input}
          id={id}
          className="field-input amount"
          inputMode="decimal"
          autoComplete="off"
          placeholder={placeholder}
          value={value}
          aria-invalid={problem !== null}
          aria-describedby={`${id}-line`}
          onChange={(event) => onChange(event.target.value)}
        />
        <span aria-hidden>{unit}</span>
        {children}
      </div>
      <p className={problem ? 'field-line problem' : 'field-line'} id={`${id}-line`}>
        {problem ?? hint}
      </p>
    </div>
  )
}

/** What's wrong with a cap as typed; null when nothing is. Empty is no cap. */
function capProblem(text: string): string | null {
  if (text.trim() === '') return null
  const bytes = parseSize(text)
  if (bytes === null) return 'Type a number, like 2 or 0.5, or leave it empty for no cap.'
  if (bytes < 1) return 'A cap has to be more than 0. To stop using a connection, switch it off.'
  return null
}

function limitProblem(text: string, unit: SpeedUnit): string | null {
  if (text.trim() === '') return null
  const bytesPerSec = parseSpeed(text, unit)
  if (bytesPerSec === null) return 'Type a number, like 5, or leave it empty for no limit.'
  if (bytesPerSec < SLOWEST) {
    const least = unit === 'MB/s' ? '0.25 MB/s' : '2.1 Mbps'
    return `Type ${least} or more. Steam gives up on anything slower.`
  }
  return null
}

const DAYS = Array.from({ length: 31 }, (_, index) => index + 1)

/** A connection's daily cap, its monthly one with the day it starts again, and its speed limit.
 * An empty field is no limit, and only what was changed here is saved. */
export function LimitsEditor({
  network,
  unit,
  at,
  onSave,
  onClose
}: {
  network: NetworkView
  /** The unit speeds are shown in, which a limit is typed in too. */
  unit: SpeedUnit
  /** The cap to start at. */
  at: 'day' | 'month'
  onSave: Save
  onClose: () => void
}): React.JSX.Element {
  /** What was changed here. A limit keeps the unit it was typed in. */
  const [typed, setTyped] = useState<{
    daily?: string
    monthly?: string
    startDay?: number
    limit?: { text: string; unit: SpeedUnit }
  }>({})
  /** Save was pressed with something wrong: from then on, what's wrong is said as it's typed. */
  const [checked, setChecked] = useState(false)
  const [failed, setFailed] = useState<string | null>(null)
  const { busy, run } = useAction(setFailed)
  const fields = {
    daily: useRef<HTMLInputElement>(null),
    monthly: useRef<HTMLInputElement>(null),
    limit: useRef<HTMLInputElement>(null)
  }
  const start = at === 'month' ? fields.monthly : fields.daily
  useEffect(() => {
    start.current?.focus()
  }, [start])

  const daily = typed.daily ?? sizeAmount(network.dailyCapBytes)
  const monthly = typed.monthly ?? sizeAmount(network.monthlyCapBytes)
  const startDay = typed.startDay ?? network.monthStartDay
  const limit = typed.limit ?? { text: speedAmount(network.limitBytesPerSec, unit), unit }
  const problems = {
    daily: capProblem(daily),
    monthly: capProblem(monthly),
    limit: limitProblem(limit.text, limit.unit)
  }

  const submit = (): void => {
    setFailed(null)
    const wrong = (['daily', 'monthly', 'limit'] as const).find((key) => problems[key] !== null)
    if (wrong) {
      setChecked(true)
      fields[wrong].current?.focus()
      return
    }
    const patch: NetworkPatch = {}
    if (typed.daily !== undefined) patch.dailyCapBytes = parseSize(daily)
    if (typed.monthly !== undefined) patch.monthlyCapBytes = parseSize(monthly)
    if (typed.startDay !== undefined) patch.monthStartDay = startDay === 1 ? null : startDay
    if (typed.limit !== undefined) patch.limitBytesPerSec = parseSpeed(limit.text, limit.unit)
    void run('save', async () => {
      if (Object.keys(patch).length > 0) await onSave(patch)
      onClose()
    })
  }

  const againOn = `Starts again on ${dayMonth(nextMonthStart(startDay))}.`
  return (
    <EditorForm
      label={`Limits for ${network.label}`}
      busy={busy !== null}
      problem={failed}
      onSubmit={submit}
      onClose={onClose}
    >
      <AmountField
        label="Daily cap"
        unit="GB"
        value={daily}
        placeholder="No cap"
        hint={`${formatBytes(network.usedTodayBytes)} used today. Starts again at midnight.`}
        problem={checked ? problems.daily : null}
        input={fields.daily}
        onChange={(text) => setTyped({ ...typed, daily: text })}
      />
      <AmountField
        label="Monthly cap"
        unit="GB"
        value={monthly}
        placeholder="No cap"
        // What was used is counted from the day that's saved, not from one just picked.
        hint={
          startDay === network.monthStartDay
            ? `${formatBytes(network.usedThisMonthBytes)} used so far. ${againOn}`
            : againOn
        }
        problem={checked ? problems.monthly : null}
        input={fields.monthly}
        onChange={(text) => setTyped({ ...typed, monthly: text })}
      >
        <span className="field-from">
          from the
          <select
            className="field-input"
            aria-label="Day the month starts"
            value={startDay}
            onChange={(event) => setTyped({ ...typed, startDay: Number(event.target.value) })}
          >
            {DAYS.map((day) => (
              <option key={day} value={day}>
                {ordinal(day)}
              </option>
            ))}
          </select>
        </span>
      </AmountField>
      <AmountField
        label="Speed limit"
        unit={limit.unit}
        value={limit.text}
        placeholder="No limit"
        hint="Keeps the rest of this connection free for everything else."
        problem={checked ? problems.limit : null}
        input={fields.limit}
        onChange={(text) => setTyped({ ...typed, limit: { text, unit: limit.unit } })}
      />
      <p className="editor-note">
        {network.metered
          ? 'Caps count only what Steam downloads here, so leave room for what else uses the plan. At a cap, downloads carry on over your other connections.'
          : 'Caps count only what Steam downloads here. At a cap, downloads carry on over your other connections.'}
      </p>
    </EditorForm>
  )
}

/** A connection's name in Steam Boost. */
export function NameEditor({
  network,
  onSave,
  onClose
}: {
  network: NetworkView
  onSave: Save
  onClose: () => void
}): React.JSX.Element {
  const id = useId()
  const input = useRef<HTMLInputElement>(null)
  const [text, setText] = useState(network.label)
  const [missing, setMissing] = useState(false)
  const [failed, setFailed] = useState<string | null>(null)
  const { busy, run } = useAction(setFailed)
  useEffect(() => {
    input.current?.select()
  }, [])

  /** Null: back to the name it has by default. */
  const save = (name: string | null): void => {
    setFailed(null)
    void run('save', async () => {
      if (name !== network.label) await onSave({ name })
      onClose()
    })
  }
  const empty = text.trim() === ''
  const problem = missing && empty ? 'Type a name for it.' : null
  return (
    <EditorForm
      label={`Name for ${network.label}`}
      busy={busy !== null}
      problem={failed}
      onSubmit={() => {
        if (!empty) return save(text.trim())
        setMissing(true)
        input.current?.focus()
      }}
      onClose={onClose}
      extra={
        network.customName !== null && (
          <button
            type="button"
            className="btn"
            aria-disabled={busy !== null}
            onClick={() => {
              if (!busy) save(null)
            }}
          >
            Reset name
          </button>
        )
      }
    >
      <div className="field">
        <label className="field-label" htmlFor={id}>
          Name
        </label>
        <div className="field-entry">
          <input
            ref={input}
            id={id}
            className="field-input name"
            value={text}
            maxLength={40}
            aria-invalid={problem !== null}
            aria-describedby={`${id}-line`}
            onChange={(event) => setText(event.target.value)}
          />
        </div>
        <p className={problem ? 'field-line problem' : 'field-line'} id={`${id}-line`}>
          {problem ?? `Only Steam Boost uses this name. Your system calls it ${network.adapter}.`}
        </p>
      </div>
    </EditorForm>
  )
}
