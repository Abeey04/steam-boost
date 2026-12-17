import { existsSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { arch, release } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  app,
  BrowserWindow,
  clipboard,
  ipcMain,
  Menu,
  nativeTheme,
  Notification,
  powerMonitor,
  screen,
  shell,
  type Rectangle
} from 'electron'
import type { AppState, NetworkPatch, SettingsPatch, UpdateInfo } from '../shared/boost'
import { IPC } from '../shared/ipc'
import { OPENABLE_PREFIXES, PROJECT } from '../shared/project'
import { WindowsUpdater } from './autoUpdate'
import { BoostController, type ControllerEvent } from './boostController'
import { diagnosticsReport } from './diagnostics'
import { initLog, log, logDirectory, recentLog } from './logger'
import { noticeFor } from './notices'
import { NetworkMonitor } from './network/interfaces'
import { speedReport, systemName } from './report'
import {
  SettingsStore,
  withDismissed,
  withNetwork,
  withSettings,
  withWindowsChange
} from './settings'
import { findSteamDir, readContentLogTail } from './steam/contentLog'
import { editHostsElevated } from './steam/elevatedHosts'
import { findGameArt } from './steam/games'
import { BEGIN_MARK, END_MARK, hasBlock, readHostsFile } from './steam/hostsFile'
import { TRIGGER_HOST } from './steam/steamHosts'
import { isSteamRunning, restartSteam } from './steamProcess'
import { allowTestSeams, usingTestNetworks } from './testSeams'
import { AppTray } from './tray'
import { taskbarProgress } from './trayText'
import { checkForUpdate } from './updates'
import { UsageBook } from './usage'

// Steam Boost's main process: one window, a tray icon, and the boost (boostController.ts),
// running for as long as the app does.

const APP_ID = 'app.steamboost.desktop'
const UPDATE_CHECK_MS = 12 * 60 * 60 * 1000
const USAGE_SAVE_MS = 15_000
/** What the uninstaller runs this app with (build/installer.nsh): take our line out of the hosts
 * file, as Undo setup does, then quit, without a window, a tray icon or the boost. */
const REMOVE_HOSTS_LINE = '--remove-hosts-line'
/** The biggest game art handed to the window: Steam's headers are tens of kilobytes. */
const MAX_ART_BYTES = 2 * 1024 * 1024

if (!app.isPackaged) {
  // A development build takes test settings from its environment (testSeams.ts); a packaged one
  // never does.
  allowTestSeams()
  const userData = process.env['STEAM_BOOST_USER_DATA']
  if (userData) app.setPath('userData', userData)
}

let settings: SettingsStore | null = null
let usage: UsageBook | null = null
let controller: BoostController | null = null
let window: BrowserWindow | null = null
let tray: AppTray | null = null
let update: UpdateInfo | null = null
let updater: WindowsUpdater | null = null
let steamDir: Promise<string | null> | null = null
let quitting = false
let cleanedUp = false
/** Where the window was when it was last closed, to open it there again. */
let lastBounds: Rectangle | null = null
let shownProgress: number | null = null

if (process.argv.includes(REMOVE_HOSTS_LINE)) {
  void app.whenReady().then(removeHostsLineAndQuit)
} else if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => showWindow())
  app.whenReady().then(main, (error: unknown) => {
    log('failed to start:', error)
    app.quit()
  })
}

/** For the uninstaller: the hosts-file line out, behind the administrator prompt only when it's
 * there. Never fails the uninstall: anything that goes wrong is logged and left. */
async function removeHostsLineAndQuit(): Promise<void> {
  initLog(join(app.getPath('userData'), 'logs'))
  try {
    if (hasBlock(await readHostsFile())) {
      await editHostsElevated(null)
      log('uninstalling: took the line out of the hosts file')
    }
  } catch (error) {
    log(`uninstalling: couldn't take the line out of the hosts file: ${String(error)}`)
  }
  app.exit(0)
}

function assets(): string {
  return join(__dirname, 'assets')
}

function isOpenable(url: string): boolean {
  return OPENABLE_PREFIXES.some((prefix) => url === prefix || url.startsWith(`${prefix}/`))
}

function currentState(): AppState | null {
  if (!settings || !controller) return null
  return {
    version: app.getVersion(),
    platform: process.platform,
    settings: settings.current,
    boost: controller.current.boost,
    networks: controller.current.networks,
    advice: controller.current.advice,
    update,
    canStartAtLogin: process.platform === 'win32' || process.platform === 'darwin'
  }
}

/** Says what happened, if the settings say to and the window isn't there to show it. A click opens
 * the window. */
function notify(event: ControllerEvent): void {
  if (!settings?.current.notifications || !Notification.isSupported()) return
  if (window && !window.isDestroyed() && window.isVisible() && !window.isMinimized()) return
  const notice = new Notification(noticeFor(event))
  notice.on('click', () => showWindow())
  notice.show()
}

function broadcast(): void {
  const state = currentState()
  if (!state) return
  if (window && !window.isDestroyed()) {
    window.webContents.send(IPC.state, state)
    const progress = taskbarProgress(state)
    if (progress !== shownProgress) window.setProgressBar(progress)
    shownProgress = progress
  }
  tray?.update(state)
}

async function main(): Promise<void> {
  const userData = app.getPath('userData')
  initLog(join(userData, 'logs'))
  log(`${PROJECT.name} ${app.getVersion()} on ${process.platform} ${process.arch}`)
  app.setAppUserModelId(APP_ID)
  const theme = app.isPackaged ? undefined : process.env['STEAM_BOOST_THEME']
  if (theme === 'dark' || theme === 'light') nativeTheme.themeSource = theme
  Menu.setApplicationMenu(
    process.platform === 'darwin'
      ? Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }])
      : null
  )

  const store = (settings = await SettingsStore.load(join(userData, 'settings.json')))
  const book = (usage = await UsageBook.load(join(userData, 'usage.json')))
  const monitor = new NetworkMonitor(() => void controller?.refreshNetworks())
  const boost = (controller = new BoostController({
    settings: () => store.current,
    usage: book,
    networks: () => monitor.current,
    onChange: broadcast,
    log: (line) => log(line),
    // Made-up test networks have no routes, routers or data plans to look up.
    defaultRoutes: usingTestNetworks() ? async () => null : undefined,
    connectionDetails: usingTestNetworks() ? async () => new Map() : undefined,
    onEvent: notify
  }))

  registerIpc(store, boost)
  // Asleep, the networks went, and the engine's timers stood still: it looks at everything afresh.
  powerMonitor.on('resume', () => {
    log('woke up')
    boost.wake()
    void monitor.refresh()
  })
  tray = new AppTray(assets(), {
    show: () => showWindow(),
    setEnabled: (enabled) => void changeSettings(store, boost, { enabled }),
    quit: () => app.quit()
  })

  const startHidden =
    process.argv.includes('--hidden') ||
    (process.platform === 'darwin' && app.getLoginItemSettings().wasOpenedAtLogin)
  if (!startHidden) showWindow()

  // The hosts file, Steam's log and a DNS lookup answer in milliseconds, the network lookups below
  // in a second or more each: looked at first, so a window that opens on a set-up PC doesn't show
  // setup steps until those finish.
  void boost.refresh()
  await monitor.refresh()
  await boost.start()
  broadcast()

  setInterval(() => {
    book.save().catch((error: unknown) => log(`couldn't write usage.json: ${String(error)}`))
  }, USAGE_SAVE_MS).unref()
  setTimeout(() => void lookForUpdate(), 10_000).unref()
  setInterval(() => void lookForUpdate(), UPDATE_CHECK_MS).unref()
}

async function changeSettings(
  store: SettingsStore,
  boost: BoostController,
  patch: SettingsPatch
): Promise<void> {
  const before = store.current
  await store.set(withSettings(before, patch))
  if (store.current.startAtLogin !== before.startAtLogin) applyLoginItem(store.current.startAtLogin)
  await boost.apply()
  broadcast()
}

function registerIpc(store: SettingsStore, boost: BoostController): void {
  ipcMain.handle(IPC.getState, () => currentState())
  ipcMain.handle(IPC.updateSettings, (_event, patch: unknown) =>
    changeSettings(store, boost, (patch ?? {}) as SettingsPatch)
  )
  ipcMain.handle(IPC.setNetwork, async (_event, id: unknown, patch: unknown) => {
    if (typeof id !== 'string' || !id) return
    await store.set(withNetwork(store.current, id, (patch ?? {}) as NetworkPatch))
    await boost.refreshNetworks()
    broadcast()
  })
  ipcMain.handle(IPC.getHistory, () => boost.history())
  ipcMain.handle(IPC.dismissAdvice, async (_event, id: unknown) => {
    if (typeof id !== 'string' || !id) return
    await store.set(withDismissed(store.current, id))
    boost.showAgain()
  })
  ipcMain.handle(IPC.fixAdvice, async (_event, id: unknown) => {
    if (typeof id !== 'string' || !id) return
    // Kept as soon as Windows has it, so that Settings can undo it even if the advice stays.
    await boost.fixAdvice(id, async (change) => {
      await store.set(withWindowsChange(store.current, change, true))
    })
  })
  ipcMain.handle(IPC.undoChange, async (_event, id: unknown) => {
    if (typeof id !== 'string' || !store.current.windowsChanges.includes(id)) return
    await boost.undoChange(id)
    await store.set(withWindowsChange(store.current, id, false))
    boost.showAgain()
  })
  ipcMain.handle(IPC.retry, () => boost.apply(true))
  ipcMain.handle(IPC.setUp, () => boost.setUp())
  ipcMain.handle(IPC.tearDown, () => boost.tearDown())
  ipcMain.handle(IPC.restartSteam, async () => {
    boost.noteSteamRestart()
    const result = await restartSteam({
      openUrl: (url) => shell.openExternal(url),
      isRunning: () => isSteamRunning()
    })
    log(`restarting Steam: ${result}`)
    boost.noteSteamRestart()
    void boost.refresh()
    return result
  })
  ipcMain.handle(IPC.copyDiagnostics, async () => {
    clipboard.writeText(await collectDiagnostics())
  })
  ipcMain.handle(IPC.report, async () => {
    const state = currentState()
    if (state)
      clipboard.writeText(speedReport(state, systemName(process.platform, release(), arch())))
    await shell.openExternal(PROJECT.speedReports)
  })
  ipcMain.handle(IPC.gameArt, async (_event, appId: unknown) => {
    if (typeof appId !== 'number' || !Number.isInteger(appId) || appId <= 0) return null
    steamDir ??= findSteamDir().catch(() => null)
    const dir = await steamDir
    const path = dir ? await findGameArt(dir, appId) : null
    if (!path) return null
    const data = await readFile(path).catch(() => null)
    if (!data || data.length > MAX_ART_BYTES) return null
    return `data:${path.endsWith('.png') ? 'image/png' : 'image/jpeg'};base64,${data.toString('base64')}`
  })
  ipcMain.handle(IPC.installUpdate, () => installUpdate())
  ipcMain.handle(IPC.openLogs, async () => {
    const dir = logDirectory()
    if (dir) await shell.openPath(dir)
  })
  ipcMain.handle(IPC.openUrl, async (_event, url: unknown) => {
    if (typeof url === 'string' && isOpenable(url)) await shell.openExternal(url)
  })
}

async function collectDiagnostics(): Promise<string> {
  const state = currentState()
  if (!state) return `${PROJECT.name} is still starting.`
  let hostsLines: string[] = []
  try {
    hostsLines = (await readHostsFile())
      .split(/\r?\n/)
      .filter(
        (line) =>
          line.includes(TRIGGER_HOST) || line.includes(BEGIN_MARK) || line.includes(END_MARK)
      )
  } catch (error) {
    hostsLines = [`(couldn't read the hosts file: ${String(error)})`]
  }
  const steamDir = await findSteamDir().catch(() => null)
  const steamLog = steamDir ? await readContentLogTail(steamDir).catch(() => null) : null
  return diagnosticsReport({ state, hostsLines, steamLog, recentLog: recentLog() })
}

function createWindow(show: boolean): BrowserWindow {
  // Tall enough for everything on a big screen; no taller than a small laptop's.
  const { height: available } = screen.getPrimaryDisplay().workAreaSize
  const last = lastBounds
  const onScreen =
    last !== null &&
    screen
      .getAllDisplays()
      .some(
        ({ workArea: area }) =>
          last.x < area.x + area.width &&
          last.x + last.width > area.x &&
          last.y < area.y + area.height &&
          last.y + last.height > area.y
      )
  const win = new BrowserWindow({
    width: 480,
    height: Math.max(560, Math.min(820, available - 40)),
    // Where it was, unless that screen has gone.
    ...(onScreen ? last : {}),
    minWidth: 400,
    minHeight: 560,
    show: false,
    title: PROJECT.name,
    // The window's --bg (docs/theme.css), so nothing flashes before the page draws.
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0b0d11' : '#f6f7f9',
    autoHideMenuBar: true,
    icon: process.platform === 'linux' ? join(assets(), 'icon.png') : undefined,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false
    }
  })
  // Links go to the browser (only the project's own); the window never navigates away.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isOpenable(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (event) => event.preventDefault())
  win.once('ready-to-show', () => {
    if (show) win.show()
  })
  // Closed, it's gone, and the memory it took with it; it opens again from the tray where it was.
  win.on('close', () => {
    lastBounds = win.getNormalBounds()
    if (quitting || !settings?.current.closeToTray) return
    // Said the first time ever, not every time.
    const said = join(app.getPath('userData'), 'tray-notice-shown')
    if (!existsSync(said) && Notification.isSupported()) {
      try {
        writeFileSync(said, '')
      } catch {
        // Then it's said again next time.
      }
      new Notification({
        title: PROJECT.name,
        body: 'Still running in the tray, so Steam downloads keep their boost. Quit it from the tray icon.'
      }).show()
    }
  })
  win.on('closed', () => {
    if (window === win) window = null
  })
  void win.loadFile(join(__dirname, '../renderer/index.html'))
  return win
}

function showWindow(): void {
  if (!app.isReady()) return
  if (!window || window.isDestroyed()) {
    window = createWindow(true)
    shownProgress = null
    return
  }
  if (window.isMinimized()) window.restore()
  window.show()
  window.focus()
}

function applyLoginItem(openAtLogin: boolean): void {
  // A development build would register Electron itself.
  if (!app.isPackaged || (process.platform !== 'win32' && process.platform !== 'darwin')) return
  // Windows passes the args; macOS says wasOpenedAtLogin instead (see main()).
  app.setLoginItemSettings({ openAtLogin, args: ['--hidden'] })
}

async function lookForUpdate(): Promise<void> {
  if (!app.isPackaged) return
  // Once one is downloading or downloaded, that's the one.
  if (update?.install === 'downloading' || update?.install === 'ready') return
  if (process.platform === 'win32') {
    try {
      updater ??= new WindowsUpdater(log, (progress) => {
        if (update?.install !== 'downloading') return
        update = { ...update, progress }
        broadcast()
      })
      const installable = await updater.check(app.getVersion())
      if (installable) {
        log(`update available: ${installable.version}, installable from the window`)
        update = {
          version: installable.version,
          url: `${PROJECT.github}/releases/tag/v${installable.version}`,
          install: 'available'
        }
        broadcast()
        return
      }
    } catch (error) {
      // An older release has no latest.yml to read, say: the page link is still offered.
      log(`installable update check failed: ${String(error)}`)
    }
  }
  try {
    update = await checkForUpdate(app.getVersion())
    if (update) log(`update available: ${update.version}`)
    broadcast()
  } catch (error) {
    log(`update check failed: ${String(error)}`)
  }
}

/** The window's Update button: downloads the update, then (clicked again) installs it. */
async function installUpdate(): Promise<void> {
  if (!update || !updater) return
  if (update.install === 'ready') {
    log(`installing ${update.version}`)
    quitting = true
    updater.installNow()
    return
  }
  if (update.install !== 'available') return
  update = { ...update, install: 'downloading', progress: 0 }
  broadcast()
  try {
    await updater.download()
    update = { ...update, install: 'ready', progress: 1 }
    log(`downloaded ${update.version}`)
  } catch (error) {
    log(`update download failed: ${String(error)}`)
    update = { ...update, install: null, progress: undefined }
    throw new Error("Couldn't download the update. Download it from the release page instead.", {
      cause: error
    })
  } finally {
    broadcast()
  }
}

app.on('before-quit', (event) => {
  quitting = true
  if (cleanedUp) return
  event.preventDefault()
  const cleanup = Promise.allSettled([controller?.stop(), usage?.save()])
  void Promise.race([cleanup, sleep(3000)]).finally(() => {
    cleanedUp = true
    tray?.destroy()
    tray = null
    app.quit()
  })
})

// With "keep running in the tray" off, closing the window quits.
app.on('window-all-closed', () => {
  if (!settings?.current.closeToTray) app.quit()
})

// macOS: a click on the Dock icon opens the window again.
app.on('activate', () => showWindow())
