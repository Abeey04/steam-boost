import { colorStyle } from '../api'
import { HISTORY_SECONDS } from '../../shared/boost'
import { niceTop, speedAmount, type SpeedUnit } from '../format'
import type { SpeedSample } from '../types'

// The last minute, each network's speed stacked on the ones below it: the gap between the top
// line and any one band is what the other connections add.

const WIDTH = 600
const HEIGHT = 132

export function SpeedChart({
  samples,
  series,
  colorOf,
  unit
}: {
  samples: SpeedSample[]
  /** Network ids, bottom band first. */
  series: string[]
  colorOf: (id: string) => string
  unit: SpeedUnit
}): React.JSX.Element {
  const totals = samples.map(({ speeds }) => series.reduce((sum, id) => sum + (speeds[id] ?? 0), 0))
  const top = niceTop(Math.max(0, ...totals), unit)
  // Placed by the time: less than a minute's worth sits at the right, as if it had been scrolling,
  // and a gap (the computer slept) stays one.
  const now = samples.at(-1)?.time ?? 0
  const x = samples.map(({ time }) => WIDTH * (1 - (now - time) / ((HISTORY_SECONDS - 1) * 1000)))
  const point = (value: number, index: number): string =>
    `${x[index].toFixed(1)},${(HEIGHT - (value / top) * (HEIGHT - 4)).toFixed(1)}`

  let below = samples.map(() => 0)
  const bands = series.map((id) => {
    const under = below
    const above = samples.map(({ speeds }, index) => under[index] + (speeds[id] ?? 0))
    below = above
    // Drawn only while it carried something, with the second either side to rise from and fall to:
    // the rest of the minute, its line would lie on the band under it.
    const stretches = runs(samples.map(({ speeds }) => (speeds[id] ?? 0) > 0)).map(([from, to]) => {
      const part = (values: number[]): string[] =>
        values.slice(from, to + 1).map((value, index) => point(value, from + index))
      const upper = part(above).join('L')
      return { line: `M${upper}`, area: `M${upper}L${part(under).reverse().join('L')}Z` }
    })
    return {
      id,
      area: stretches.map(({ area }) => area).join(''),
      line: stretches.map(({ line }) => line).join('')
    }
  })

  return (
    <div className="chart">
      {series.length > 0 && (
        <span className="chart-scale">
          {speedAmount(top, unit)} {unit}
        </span>
      )}
      <svg
        viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
        preserveAspectRatio="none"
        role="img"
        aria-label="Download speed over the last minute, by connection"
      >
        <line className="chart-grid" x1="0" x2={WIDTH} y1={HEIGHT / 2} y2={HEIGHT / 2} />
        <line className="chart-base" x1="0" x2={WIDTH} y1={HEIGHT - 0.5} y2={HEIGHT - 0.5} />
        {bands.map((band) => (
          <g key={band.id} style={colorStyle(colorOf(band.id))}>
            <path className="chart-band" d={band.area} />
            <path className="chart-edge" d={band.line} />
          </g>
        ))}
      </svg>
    </div>
  )
}

/** The stretches of `on`, from the first index to the last, each with its neighbours. */
function runs(on: boolean[]): Array<[from: number, to: number]> {
  const found: Array<[number, number]> = []
  on.forEach((is, index) => {
    if (!is) return
    const last = found.at(-1)
    const to = Math.min(index + 1, on.length - 1)
    if (last && on[index - 1]) last[1] = to
    else found.push([Math.max(index - 1, 0), to])
  })
  return found
}
