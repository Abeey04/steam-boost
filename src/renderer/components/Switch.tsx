/** On or off. While what it started is under way it stays where it is, keyboard and all, and
 * does nothing. */
export function Switch({
  checked,
  onChange,
  label,
  size = 'md',
  busy = false,
  describedBy
}: {
  checked: boolean
  onChange: (checked: boolean) => void
  /** What it switches, not which way: whether it's on is said with it. */
  label: string
  size?: 'sm' | 'md' | 'lg'
  busy?: boolean
  /** The id of what says more about it. */
  describedBy?: string
}): React.JSX.Element {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      aria-describedby={describedBy}
      aria-disabled={busy}
      className={`switch switch-${size}${checked ? ' on' : ''}`}
      onClick={() => {
        if (!busy) onChange(!checked)
      }}
    >
      <span className="knob" />
    </button>
  )
}
