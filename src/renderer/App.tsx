import { useCallback, useEffect, useRef, useState } from 'react'
import { PROJECT } from '../shared/project'
import {
  api,
  errorMessage,
  AnnounceContext,
  useAction,
  useAnnounceChanges,
  useAnnouncer,
  useFocusFallback,
  useAppState,
  useSeenNetworks,
  useSpeedHistory,
  useStoredState
} from './api'
import { AdviceList } from './components/AdviceList'
import { Hero } from './components/Hero'
import { NetworkList, type Editing } from './components/NetworkList'
import { SettingsPanel } from './components/SettingsPanel'
import { SetupCard } from './components/SetupCard'
import { SetupGuide } from './components/SetupGuide'
import { Switch } from './components/Switch'
import { phaseOf, SPEED_UNITS, type Phase, type SpeedUnit } from './format'
import { CloseIcon, ExternalIcon, Logo } from './icons'
import type { AppState, UpdateInfo } from './types'

const SETTING_UP = new Set<Phase>(['starting', 'error', 'elsewhere', 'setup', 'restart'])

/** Until Steam has used Steam Boost, the window opens on what to do next (SetupGuide) rather than
 * on a speed with nothing to show. Starting counts only on a PC known not to be set up: the engine
 * starts each time the app opens or the boost is switched back on, and until the hosts file has
 * been read (main/index.ts reads it first) the window can't tell. */
function settingUp(state: AppState): boolean {
  const { phase } = phaseOf(state)
  const { hostsEntry } = state.boost
  return phase === 'starting'
    ? hostsEntry === 'missing' || hostsEntry === 'elsewhere'
    : SETTING_UP.has(phase)
}

/** A newer version: on Windows the app downloads it and installs it on a restart (two clicks);
 * elsewhere, a link to the release. */
function UpdateBanner({
  update,
  onError
}: {
  update: UpdateInfo
  onError: (message: string) => void
}): React.JSX.Element {
  const { busy, run } = useAction(onError)
  const install = (): void => void run('install', () => api().installUpdate())
  useAnnounceChanges(
    update.install === 'ready'
      ? `${PROJECT.name} ${update.version} is ready to install.`
      : update.install === 'downloading'
        ? null
        : `${PROJECT.name} ${update.version} is out.`
  )
  if (update.install === 'downloading') {
    const percent = Math.round((update.progress ?? 0) * 100)
    return (
      <div className="banner">
        <span>
          Downloading {PROJECT.name} {update.version}… {percent}%
        </span>
        <span className="banner-progress" aria-hidden>
          <span style={{ width: `${percent}%` }} />
        </span>
      </div>
    )
  }
  return (
    <div className="banner">
      <span>
        {update.install === 'ready'
          ? `${PROJECT.name} ${update.version} is ready to install.`
          : `${PROJECT.name} ${update.version} is out.`}
      </span>
      {update.install === 'ready' ? (
        <button type="button" className="link" aria-disabled={busy !== null} onClick={install}>
          Restart to update
        </button>
      ) : update.install === 'available' ? (
        <button type="button" className="link" aria-disabled={busy !== null} onClick={install}>
          Update
        </button>
      ) : (
        <ExternalLink href={update.url}>
          Download <ExternalIcon size={13} />
        </ExternalLink>
      )}
    </div>
  )
}

function ExternalLink({
  href,
  children
}: {
  href: string
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <a
      href={href}
      onClick={(event) => {
        event.preventDefault()
        void api().openUrl(href)
      }}
    >
      {children}
    </a>
  )
}

export function App(): React.JSX.Element {
  const state = useAppState()
  const samples = useSpeedHistory(state)
  const seen = useSeenNetworks(state?.networks ?? [])
  const [unit, setUnit] = useStoredState<SpeedUnit>('speed-unit', 'MB/s', SPEED_UNITS)
  const [editing, setEditing] = useState<Editing | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [toggling, setToggling] = useState(false)
  const showError = useCallback((message: string) => setError(message), [])
  const [said, announce] = useAnnouncer()
  const main = useRef<HTMLElement>(null)
  const guide = state !== null && settingUp(state)
  // Setting up done, the guide goes with the button that did it: the keyboard goes to what's there
  // in its place.
  useFocusFallback(main, () => main.current?.querySelector('h2'), guide)

  // An error stays long enough to read, then goes.
  useEffect(() => {
    if (!error) return
    const timer = setTimeout(() => setError(null), 12_000)
    return () => clearTimeout(timer)
  }, [error])

  // Where things stand, said each time it changes; while setting up, the guide says its own steps.
  // The speed, chart and shares change every second, and nobody wants those read out.
  const phase = state && phaseOf(state)
  useAnnounceChanges(phase && !guide ? `${phase.title}. ${phase.detail}` : null, 2000, announce)

  if (!state) {
    return (
      <div className="loading">
        <Logo size={44} />
      </div>
    )
  }

  const toggle = (enabled: boolean): void => {
    if (toggling) return
    setToggling(true)
    api()
      .updateSettings({ enabled })
      .catch((reason: unknown) => setError(errorMessage(reason)))
      .finally(() => setToggling(false))
  }

  return (
    <AnnounceContext.Provider value={announce}>
      <div className="app">
        <div className="sr-only" role="status">
          {said}
        </div>
        {state.update && <UpdateBanner update={state.update} onError={showError} />}
        <header className="topbar">
          <Logo size={30} />
          <div className="brand">
            <h1 className="brand-name">{PROJECT.name}</h1>
            <div className="brand-sub">Steam downloads over every connection</div>
          </div>
          <Switch
            size="lg"
            checked={state.settings.enabled}
            busy={toggling}
            label={PROJECT.name}
            onChange={toggle}
          />
        </header>

        {error && (
          <div className="toast" role="alert">
            <span>{error}</span>
            <button
              type="button"
              className="icon-button"
              aria-label="Dismiss"
              onClick={() => setError(null)}
            >
              <CloseIcon size={14} />
            </button>
          </div>
        )}

        <main ref={main}>
          {guide ? (
            <SetupGuide state={state} colorOf={seen.colorOf} onError={showError} />
          ) : (
            <Hero state={state} samples={samples} seen={seen} unit={unit} onUnit={setUnit} />
          )}
          <AdviceList
            state={state}
            onSetCap={(id) => setEditing({ id, editor: 'limits', at: 'month' })}
          />
          <SetupCard state={state} />
          <NetworkList
            networks={state.networks}
            running={state.settings.enabled && state.boost.state === 'on'}
            colorOf={seen.colorOf}
            unit={unit}
            editing={editing}
            onEdit={setEditing}
            onError={showError}
          />
          <SettingsPanel state={state} onError={showError} />
        </main>

        <footer className="footer">
          <span>
            {PROJECT.name} {state.version}
          </span>
          <ExternalLink href={PROJECT.github}>GitHub</ExternalLink>
          <ExternalLink href={PROJECT.site}>Website</ExternalLink>
          <button
            type="button"
            className="footer-link"
            onClick={() =>
              void api()
                .report()
                .catch((reason: unknown) => setError(errorMessage(reason)))
            }
          >
            Feedback
          </button>
          <span className="footer-note">Not affiliated with Valve.</span>
        </footer>
      </div>
    </AnnounceContext.Provider>
  )
}
