/** One of a few, side by side, all in sight. */
export function Segmented<T extends string>({
  label,
  options,
  value,
  busy = false,
  onChange
}: {
  label: string
  options: ReadonlyArray<{ value: T; label: string }>
  value: T
  busy?: boolean
  onChange: (value: T) => void
}): React.JSX.Element {
  return (
    <div className="segmented" role="group" aria-label={label}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={option.value === value}
          aria-disabled={busy}
          onClick={() => {
            if (!busy && option.value !== value) onChange(option.value)
          }}
        >
          {option.label}
        </button>
      ))}
    </div>
  )
}
