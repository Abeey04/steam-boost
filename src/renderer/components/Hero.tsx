import { averageSpeeds, colorStyle, useGameArt, type SeenNetworks } from '../api'
import {
  activityOf,
  formatBytes,
  formatCount,
  formatDuration,
  formatShare,
  formatSpeed,
  phaseOf,
  SPEED_UNITS,
  type Phase,
  type SpeedUnit
} from '../format'
import type { AppState, GameDownload, SpeedSample } from '../types'
import { Segmented } from './Segmented'
import { SpeedChart } from './SpeedChart'

const TONE: Record<Phase, 'off' | 'wait' | 'good' | 'bad'> = {
  off: 'off',
  starting: 'wait',
  error: 'bad',
  setup: 'wait',
  elsewhere: 'bad',
  restart: 'wait',
  bypassed: 'wait',
  ready: 'good',
  boosting: 'good'
}

/** MB/s is what Steam shows, Mbps what an internet plan is sold in. */
const UNITS = SPEED_UNITS.map((unit) => ({ value: unit, label: unit }))

/** Seconds of speeds the gain is averaged over, and the time left, so they don't jump about. */
const GAIN_SECONDS = 5
const LEFT_SECONDS = 20

/** The game Steam is downloading: its art, how far along it is, the time left at today's speed,
 * and the time the boost has saved on it. */
function Game({
  download,
  speed
}: {
  download: GameDownload
  /** Bytes a second, steadied. */
  speed: number
}): React.JSX.Element {
  const art = useGameArt(download.appId)
  const { downloadedBytes: done, totalBytes: total } = download
  const fraction = total > 0 ? Math.min(1, done / total) : null
  const left = total > done && speed > 0 ? (total - done) / speed : null
  return (
    <div className="game">
      {art ? (
        <img className="game-art" src={art} alt="" />
      ) : (
        <span className="game-art" aria-hidden />
      )}
      <div className="game-main">
        <div className="game-head">
          <span className="game-name">{download.name}</span>
          {fraction !== null && <span className="game-percent">{Math.floor(fraction * 100)}%</span>}
        </div>
        {fraction !== null && (
          <div className="game-progress" aria-hidden>
            <span style={{ width: `${fraction * 100}%` }} />
          </div>
        )}
        <div className="game-meta">
          {total > 0 ? `${formatBytes(done)} of ${formatBytes(total)}` : 'Downloading'}
          {left !== null && ` · ${formatDuration(left)} left`}
          {download.savedSeconds >= 60 && ` · ${formatDuration(download.savedSeconds)} saved`}
        </div>
      </div>
    </div>
  )
}

/** The speed a download's time left goes by: what it has had lately, the seconds it had nothing
 * (before it started, say) left out. */
function paceOf(samples: readonly SpeedSample[]): number {
  const totals = samples
    .slice(-LEFT_SECONDS)
    .map(({ speeds }) => Object.values(speeds).reduce((sum, speed) => sum + speed, 0))
    .filter((total) => total > 0)
  return totals.reduce((sum, total) => sum + total, 0) / Math.max(1, totals.length)
}

/** A connection the last minute shows: whether it's carrying anything now, and what it's doing. */
interface Part {
  id: string
  label: string
  color: string
  speed: number
  /** Its speed, or why it has none. */
  says: string
}

/** Each connection's speed now and its share of the whole, both from the same moment, in the
 * order of the chart's bands, top to bottom. One that stopped within the minute is still in the
 * chart, so it's still here to say which band is its own, with no share. */
function Legend({ parts, total }: { parts: Part[]; total: number }): React.JSX.Element {
  const moving = parts.filter(({ speed }) => speed > 0)
  return (
    <>
      {moving.length > 0 && (
        <div className="share-bar" aria-hidden>
          {moving.map(({ id, color, speed }) => (
            <span key={id} style={{ ...colorStyle(color), flexGrow: speed }} />
          ))}
        </div>
      )}
      <ul className="legend">
        {parts.toReversed().map(({ id, label, color, speed, says }) => (
          <li key={id} className="legend-item" style={colorStyle(color)}>
            <span className="swatch" />
            <span className="legend-name">{label}</span>
            <span className="legend-speed">{says}</span>
            {moving.length > 1 && (
              <span className="legend-share">{speed > 0 && formatShare(speed / total)}</span>
            )}
          </li>
        ))}
      </ul>
    </>
  )
}

/** Where things stand, the combined speed and what the other connections add, the last minute by
 * connection, and each one's share. */
export function Hero({
  state,
  samples,
  seen,
  unit,
  onUnit
}: {
  state: AppState
  samples: SpeedSample[]
  seen: SeenNetworks
  unit: SpeedUnit
  onUnit: (unit: SpeedUnit) => void
}): React.JSX.Element {
  const { phase, title, detail } = phaseOf(state)
  const enabled = state.settings.enabled
  const running = enabled && state.boost.state === 'on'
  const speed = formatSpeed(enabled ? state.boost.speedBytesPerSec : 0, unit)
  // Every connection that carried something in the last minute, in the chart's order: the bottom
  // band first.
  const inChart = new Set(
    samples.flatMap(({ speeds }) => Object.keys(speeds).filter((id) => speeds[id] > 0))
  )
  for (const { id, speedBytesPerSec } of state.networks) if (speedBytesPerSec > 0) inChart.add(id)
  const parts = [...inChart]
    .sort((a, b) => seen.rankOf(a) - seen.rankOf(b))
    .map((id): Part => {
      const network = state.networks.find((each) => each.id === id)
      const { label, speedBytesPerSec } = network ?? {
        label: seen.labelOf(id),
        speedBytesPerSec: 0
      }
      return {
        id,
        label,
        color: seen.colorOf(id),
        speed: running ? speedBytesPerSec : 0,
        says: network ? activityOf(network, unit, running).text : 'Disconnected'
      }
    })
  const total = parts.reduce((sum, part) => sum + part.speed, 0)
  // What the others carry on top of the fastest connection's own speed, steadied.
  const lately = averageSpeeds(samples, GAIN_SECONDS)
  const speeds = parts
    .filter((part) => part.speed > 0)
    .map(({ id, label }) => ({ label, speed: lately[id] ?? 0 }))
    .sort((a, b) => b.speed - a.speed)
  const [fastest, ...others] = speeds
  const gain =
    others.length > 0 && fastest.speed > 0
      ? Math.round((others.reduce((sum, other) => sum + other.speed, 0) / fastest.speed) * 100)
      : 0
  const { sessionBytes, requests, download, savedSecondsTotal } = state.boost

  return (
    <section className={`card hero phase-${phase}`}>
      <div className="hero-status">
        <span className={`dot tone-${TONE[phase]}`} aria-hidden />
        <h2 className="hero-title" tabIndex={-1}>
          {title}
        </h2>
        {gain >= 5 && (
          <span className="gain">
            +{gain}% on top of {fastest.label}
          </span>
        )}
        <p className="hero-detail">{detail}</p>
      </div>
      {enabled && download && <Game download={download} speed={total > 0 ? paceOf(samples) : 0} />}
      <div className="speed">
        <p>
          <span className="speed-value">{enabled ? speed.value : '–'}</span>{' '}
          <span className="speed-unit">{speed.unit}</span>
        </p>
        <Segmented label="Show speeds in" options={UNITS} value={unit} onChange={onUnit} />
      </div>
      <SpeedChart
        samples={samples}
        series={parts.map(({ id }) => id)}
        colorOf={seen.colorOf}
        unit={unit}
      />
      {parts.length > 0 ? (
        <Legend parts={parts} total={total} />
      ) : (
        <p className="legend-empty">
          {enabled ? 'Nothing downloading right now.' : 'Turn it on to boost Steam downloads.'}
        </p>
      )}
      {(sessionBytes > 0 || savedSecondsTotal >= 60) && (
        <div className="hero-foot">
          {/* A piece that failed went to another connection: retried, not lost. */}
          {sessionBytes > 0 && (
            <div>
              {formatBytes(sessionBytes)} carried since it started · {formatCount(requests.done)}{' '}
              pieces
              {requests.failed > 0 ? ` · ${formatCount(requests.failed)} retried` : ''}
            </div>
          )}
          {savedSecondsTotal >= 60 && (
            <div className="hero-saved">
              {formatDuration(savedSecondsTotal)} saved in all, every download counted
            </div>
          )}
        </div>
      )}
    </section>
  )
}
