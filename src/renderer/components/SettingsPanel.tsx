import { useContext, useId, useState } from 'react'
import { AnnounceContext, api, useAction } from '../api'
import { ChevronIcon } from '../icons'
import type { AppState, SettingsPatch } from '../types'
import { Segmented } from './Segmented'
import { Switch } from './Switch'

/** What a change in AppSettings.windowsChanges did, in a few words. */
function changeMade(id: string, state: AppState): string {
  if (id === 'keep-both') return 'Windows keeps both connections'
  const networkId = id.slice('behind:'.length)
  const name = state.networks.find((network) => network.id === networkId)?.label ?? networkId
  return `${name} is for Steam only`
}

const LISTEN_ON = [
  { value: 'loopback', label: 'This PC' },
  { value: 'lan', label: 'LAN address' }
] as const

function ToggleRow({
  title,
  detail,
  checked,
  busy,
  onChange
}: {
  title: string
  detail: string
  checked: boolean
  busy: boolean
  onChange: (checked: boolean) => void
}): React.JSX.Element {
  const id = useId()
  return (
    <div className="setting">
      <div>
        <div className="setting-title">{title}</div>
        <div className="setting-detail" id={id}>
          {detail}
        </div>
      </div>
      <Switch
        size="sm"
        checked={checked}
        busy={busy}
        label={title}
        describedBy={id}
        onChange={onChange}
      />
    </div>
  )
}

export function SettingsPanel({
  state,
  onError
}: {
  state: AppState
  onError: (message: string) => void
}): React.JSX.Element {
  const { busy, run } = useAction(onError)
  const [copied, setCopied] = useState(false)
  const announce = useContext(AnnounceContext)
  const { settings } = state
  const change = (patch: SettingsPatch): void => {
    void run('settings', () => api().updateSettings(patch))
  }

  return (
    <details className="card settings">
      <summary>
        <h2>Settings</h2>
        <ChevronIcon size={16} className="chevron" />
      </summary>

      {state.canStartAtLogin && (
        <ToggleRow
          title={state.platform === 'darwin' ? 'Open at login' : 'Start with Windows'}
          detail="Starts in the tray, so the boost is there whenever Steam downloads."
          checked={settings.startAtLogin}
          busy={busy !== null}
          onChange={(startAtLogin) => change({ startAtLogin })}
        />
      )}
      <ToggleRow
        title="Keep running in the tray"
        detail="Closing the window leaves the boost on. Quit from the tray icon."
        checked={settings.closeToTray}
        busy={busy !== null}
        onChange={(closeToTray) => change({ closeToTray })}
      />
      <ToggleRow
        title="Notifications"
        detail="Tell me when a download finishes or a connection reaches its cap."
        checked={settings.notifications}
        busy={busy !== null}
        onChange={(notifications) => change({ notifications })}
      />

      <div className="setting stacked">
        <div>
          <div className="setting-title">Listen on</div>
          <div className="setting-detail">
            Where Steam finds Steam Boost. Try the LAN address if Steam ignores this PC&apos;s
            127.0.0.1. Changing it means setting up again.
          </div>
        </div>
        <Segmented
          label="Listen on"
          options={LISTEN_ON}
          value={settings.addressMode}
          busy={busy !== null}
          onChange={(addressMode) => change({ addressMode })}
        />
      </div>

      <ToggleRow
        title="HTTPS pass-through"
        detail="Also answers on port 443, for Steam versions that talk HTTPS to a cache (seen on Linux and the Steam Deck)."
        checked={settings.httpsPassthrough}
        busy={busy !== null}
        onChange={(httpsPassthrough) => change({ httpsPassthrough })}
      />

      {settings.windowsChanges.length > 0 && (
        <div className="setting stacked">
          <div>
            <div className="setting-title">Changes made to Windows</div>
            <div className="setting-detail">
              Made from Steam Boost&apos;s advice. Undo asks Windows for permission again, and
              undoing Keep both connections counts once Windows restarts.
            </div>
          </div>
          <ul className="windows-changes">
            {settings.windowsChanges.map((id) => {
              const what = changeMade(id, state)
              return (
                <li key={id}>
                  <span>{what}</span>
                  <button
                    type="button"
                    className="btn"
                    aria-label={`Undo: ${what}`}
                    aria-busy={busy === id}
                    disabled={busy !== null}
                    onClick={() =>
                      void run(id, async () => {
                        await api().undoChange(id)
                        announce(`Undone: ${what}.`)
                      })
                    }
                  >
                    {busy === id ? 'Undoing…' : 'Undo'}
                  </button>
                </li>
              )
            })}
          </ul>
        </div>
      )}

      <div className="settings-actions">
        <button
          type="button"
          className="btn"
          onClick={() => void run('report', () => api().report())}
        >
          Tell us how it went
        </button>
        <button
          type="button"
          className="btn"
          onClick={() =>
            void run('copy', async () => {
              await api().copyDiagnostics()
              announce('Copied the diagnostics.')
              setCopied(true)
              setTimeout(() => setCopied(false), 2000)
            })
          }
        >
          {copied ? 'Copied' : 'Copy diagnostics'}
        </button>
        <button
          type="button"
          className="btn"
          onClick={() => void run('logs', () => api().openLogs())}
        >
          Open logs
        </button>
        {state.boost.hostsEntry === 'set' && (
          <button
            type="button"
            className="btn btn-danger"
            aria-busy={busy !== null}
            onClick={() => void run('teardown', () => api().tearDown())}
          >
            {busy === 'teardown' ? 'Undoing…' : 'Undo setup'}
          </button>
        )}
      </div>
      <p className="fine">
        Tell us how it went opens the Speed reports discussion on GitHub, with a reply filled in on
        your clipboard to paste. If something didn&apos;t work, open an issue and paste in Copy
        diagnostics. Undo setup takes Steam Boost&apos;s line out of your hosts file; uninstalling
        does that too.
      </p>
    </details>
  )
}
