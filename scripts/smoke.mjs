// Tests the real thing: the NSIS installer, installed, started, updated and uninstalled, on a
// Windows CI runner (.github/workflows/smoke.yml).
//
//   node scripts/smoke.mjs smoke  --installer dist/steam-boost-setup-x64.exe [--mode default|all-users]
//   node scripts/smoke.mjs update --old old/steam-boost-setup-x64.exe --old-version 0.2.2 \
//                                 --new-dir dist [--mode default|all-users]
//   node scripts/smoke.mjs version --latest 0.2.2     (the version a candidate build should carry)
//
// `smoke`: install silently, start the app, check it answers on 127.0.0.1:80 and its window opened
// without errors, uninstall while it runs, and check nothing is left. `update`: install the
// previous release, point its updater at a local copy of GitHub's release endpoints (smoke/feed.mjs)
// serving the new build, press Update and Restart to update in its window, and check the new
// version comes up with the settings and the hosts-file line as they were.
//
// It installs software, binds port 80 and edits the hosts file, so it refuses to run anywhere but
// a CI runner (CI=true and GITHUB_ACTIONS=true). Logs and screenshots go to out/smoke/.
import { spawn, spawnSync } from 'node:child_process'
import {
  appendFileSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { createServer, connect } from 'node:net'
import { basename, dirname, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { Cdp, listPages } from './smoke/cdp.mjs'
import { startFeed } from './smoke/feed.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const outDir = resolve(root, 'out/smoke')

const APP_EXE = 'steam-boost.exe'
const INSTALLER_X64 = 'steam-boost-setup-x64.exe'
const PRODUCT = 'Steam Boost'
const OWNER = 'Abeey04'
const REPO = 'steam-boost'
const DEBUG_PORT = 9333
const FEED_PORT = 8787
// What src/main/steam/hostsFile.ts writes, and the host it points at Steam Boost.
const HOSTS_BLOCK = [
  '# >>> Steam Boost >>>',
  '127.0.0.1 lancache.steamcontent.com',
  '# <<< Steam Boost <<<'
]
// Not what anyone has by default, so "settings survived" can't pass by everything being default.
const SEEDED_SETTINGS = {
  enabled: true,
  addressMode: 'loopback',
  httpsPassthrough: false,
  networks: { 'smoke-test': { name: 'Smoke test network', dailyCapBytes: 123456789 } },
  startAtLogin: false,
  closeToTray: true
}

// ---- Output ------------------------------------------------------------------------------------

const started = Date.now()
const results = []
let inGroup = false

function log(message) {
  const seconds = ((Date.now() - started) / 1000).toFixed(1).padStart(6)
  console.log(`[${seconds}s] ${message}`)
}

function endGroup() {
  if (inGroup) console.log('::endgroup::')
  inGroup = false
}

/** One named step: its output folds in the Actions log, and a failure stops the run. */
async function step(name, run) {
  endGroup()
  console.log(`::group::${name}`)
  inGroup = true
  const begun = Date.now()
  try {
    const detail = await run()
    results.push({ name, ok: true, seconds: (Date.now() - begun) / 1000, detail })
    log(`ok: ${name}${detail ? ` (${detail})` : ''}`)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    results.push({ name, ok: false, seconds: (Date.now() - begun) / 1000, detail: message })
    endGroup()
    console.log(`::error title=${name}::${message.split('\n')[0]}`)
    console.log(`FAILED: ${name}\n${message}`)
    throw error
  }
}

function warn(message) {
  console.log(`::warning::${message}`)
}

function writeSummary(title) {
  const lines = [`### ${title}`, '', '| Step | Result | Seconds |', '| --- | --- | ---: |']
  for (const r of results) {
    const detail = String(r.detail ?? '')
      .replace(/\|/g, '\\|')
      .replace(/\r?\n/g, ' ')
    lines.push(
      `| ${r.name} | ${r.ok ? 'ok' : 'FAILED'}${detail ? `: ${detail}` : ''} | ${r.seconds.toFixed(0)} |`
    )
  }
  const text = `${lines.join('\n')}\n\n`
  mkdirSync(outDir, { recursive: true })
  appendFileSync(join(outDir, 'summary.md'), text)
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text)
}

function fail(message) {
  console.error(message)
  process.exit(2)
}

// ---- Helpers -----------------------------------------------------------------------------------

async function waitUntil(what, check, { timeout = 60_000, interval = 500 } = {}) {
  const deadline = Date.now() + timeout
  let lastError = null
  for (;;) {
    try {
      const value = await check()
      if (value) return value
    } catch (error) {
      lastError = error
    }
    if (Date.now() > deadline) {
      throw new Error(
        `Gave up waiting for ${what} after ${timeout / 1000}s${lastError ? `: ${lastError.message}` : ''}`
      )
    }
    await sleep(interval)
  }
}

function powershell(script) {
  const run = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    timeout: 60_000
  })
  if (run.status !== 0) throw new Error(`PowerShell failed: ${run.stderr || run.stdout}`)
  return run.stdout.trim()
}

/** PowerShell whose output is JSON (an array, whatever number of items there are). */
function powershellJson(script) {
  const out = powershell(`$r = @(${script}); ConvertTo-Json -InputObject $r -Compress -Depth 4`)
  return JSON.parse(out || '[]')
}

function parseArgs(argv) {
  const [command, ...rest] = argv
  const options = {}
  for (let i = 0; i < rest.length; i++) {
    if (!rest[i].startsWith('--')) fail(`Unexpected argument ${rest[i]}`)
    options[rest[i].slice(2)] = rest[++i]
  }
  return { command, options }
}

function parseVersion(text) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(text ?? '')
  if (!match) throw new Error(`Not a plain version: ${text}`)
  return match.slice(1).map(Number)
}

function compareVersions(a, b) {
  const [x, y] = [parseVersion(a), parseVersion(b)]
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i]
  return 0
}

/** JSON with keys sorted, so two objects compare by what they hold, not the order it's written in. */
/** Whether settings still hold everything a person had set. A newer version may add its own. */
function keepsSeeded(settings) {
  return Object.entries(SEEDED_SETTINGS).every(
    ([key, value]) => canonical(settings?.[key]) === canonical(value)
  )
}

function canonical(value) {
  return JSON.stringify(value, (_key, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1)))
      : item
  )
}

function readYamlField(file, field) {
  const match = new RegExp(`^${field}:\\s*['"]?([^'"\\r\\n]+)`, 'm').exec(
    readFileSync(file, 'utf8')
  )
  if (!match) throw new Error(`No ${field} in ${file}`)
  return match[1].trim()
}

// ---- The machine -------------------------------------------------------------------------------

const hostsPath = join(
  process.env.SystemRoot ?? 'C:\\Windows',
  'System32',
  'drivers',
  'etc',
  'hosts'
)
const userDataCandidates = () => [
  join(process.env.APPDATA, PRODUCT),
  join(process.env.APPDATA, REPO)
]

async function ensurePort80Free() {
  await new Promise((resolvePort, reject) => {
    const probe = createServer()
    probe.once('error', (error) => {
      const owner = spawnSync('netstat', ['-ano', '-p', 'tcp'], { encoding: 'utf8' })
        .stdout.split(/\r?\n/)
        .filter((line) => /:80\s/.test(line))
        .join('\n')
      reject(
        new Error(
          `Port 80 on 127.0.0.1 isn't free (${error.code}), so the app couldn't listen there.\n${owner}`
        )
      )
    })
    probe.listen(80, '127.0.0.1', () => probe.close(() => resolvePort()))
  })
}

function answersOnPort(port) {
  return new Promise((resolveProbe) => {
    const socket = connect(port, '127.0.0.1')
    socket.once('connect', () => (socket.destroy(), resolveProbe(true)))
    socket.once('error', () => resolveProbe(false))
  })
}

/** The Steam Boost installation Windows knows about (either hive), or null. */
function findInstall() {
  const [found] = powershellJson(`
    foreach ($hive in 'HKCU', 'HKLM') {
      $uninstall = "$($hive):\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall"
      if (-not (Test-Path $uninstall)) { continue }
      foreach ($key in Get-ChildItem $uninstall) {
        $p = Get-ItemProperty $key.PSPath
        if ($p.DisplayName -like '${PRODUCT}*') {
          [pscustomobject]@{ hive = $hive; guid = $key.PSChildName; version = $p.DisplayVersion; quiet = $p.QuietUninstallString }
        }
      }
    }`)
  if (!found) return null
  const uninstaller = /^"([^"]+)"/.exec(found.quiet ?? '')?.[1]
  if (!uninstaller) throw new Error(`No uninstaller in "${found.quiet}"`)
  const dir = dirname(uninstaller)
  return { ...found, dir, exe: join(dir, APP_EXE), uninstaller, quiet: found.quiet }
}

function appProcesses() {
  return powershellJson(
    `Get-CimInstance Win32_Process -Filter "Name='${APP_EXE}'" | Select-Object ProcessId, ExecutablePath, CommandLine`
  )
}

function killApp() {
  spawnSync('taskkill', ['/F', '/T', '/IM', APP_EXE], { encoding: 'utf8' })
}

function modeFlag(mode) {
  return mode === 'all-users' ? ['/allusers'] : []
}

function runInstaller(installer, mode) {
  log(`Running ${basename(installer)} /S ${modeFlag(mode).join(' ')}`)
  const run = spawnSync(installer, ['/S', ...modeFlag(mode)], {
    encoding: 'utf8',
    timeout: 300_000
  })
  if (run.status !== 0)
    throw new Error(`The installer exited with ${run.status ?? run.signal} ${run.error ?? ''}`)
}

/** Silent install of `installer`; returns what Windows then knows about the installation. */
async function install(installer, mode, expectVersion) {
  runInstaller(installer, mode)
  const found = await waitUntil('the install to be registered', () => findInstall(), {
    timeout: 60_000
  })
  const hive =
    found.hive === 'HKLM' ? 'for all users (per-machine)' : 'for the current user (per-user)'
  log(`Installed ${found.version} ${hive} in ${found.dir}`)
  if (found.version !== expectVersion)
    throw new Error(`Windows says ${found.version} is installed, not ${expectVersion}.`)
  if (!existsSync(found.exe)) throw new Error(`${found.exe} isn't there.`)
  if (mode === 'all-users' && found.hive !== 'HKLM')
    throw new Error('/allusers installed for the current user.')
  return found
}

function readHosts() {
  return readFileSync(hostsPath, 'utf8')
}

function seedHosts() {
  const text = readHosts()
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  writeFileSync(hostsPath, `${text.replace(/\s*$/, '')}${eol}${eol}${HOSTS_BLOCK.join(eol)}${eol}`)
}

function hostsHasBlock(text = readHosts()) {
  return text.includes(HOSTS_BLOCK[0]) || text.includes('lancache.steamcontent.com')
}

function seedSettings() {
  const dir = userDataCandidates()[0]
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'settings.json'), `${JSON.stringify(SEEDED_SETTINGS, null, 2)}\n`)
  return join(dir, 'settings.json')
}

/** The folder the app keeps settings and logs in: where main.log is. */
function userDataDir() {
  const dir = userDataCandidates().find((candidate) =>
    existsSync(join(candidate, 'logs', 'main.log'))
  )
  if (!dir) throw new Error(`No logs/main.log in ${userDataCandidates().join(' or ')}`)
  return dir
}

function mainLog() {
  try {
    return readFileSync(join(userDataDir(), 'logs', 'main.log'), 'utf8')
  } catch {
    return ''
  }
}

// ---- Starting the app and looking at it --------------------------------------------------------

/** Starts the installed app with DevTools on a local port; resolves once it listens on port 80. */
async function startApp(found) {
  killApp()
  const child = spawn(
    found.exe,
    [`--remote-debugging-port=${DEBUG_PORT}`, '--remote-allow-origins=*'],
    {
      stdio: 'ignore',
      detached: true
    }
  )
  child.unref()
  log(`Started ${found.exe} (pid ${child.pid})`)
  return waitForStatus()
}

/** The boost's two endpoints on port 80, as Steam and `steam-boost-cli check` use them. */
async function waitForStatus() {
  const status = await waitUntil(
    '/steam-boost/status on 127.0.0.1:80',
    async () => {
      const response = await fetch('http://127.0.0.1/steam-boost/status')
      return response.status === 200 ? await response.json() : null
    },
    { timeout: 90_000 }
  )
  const beat = await fetch('http://127.0.0.1/lancache-heartbeat')
  const header = beat.headers.get('x-lancache-processed-by')
  if (beat.status !== 204 || header !== 'steam-boost') {
    throw new Error(`/lancache-heartbeat gave ${beat.status}, X-LanCache-Processed-By: ${header}`)
  }
  if (!String(status.listening?.http).endsWith(':80')) {
    throw new Error(`The status says it listens on ${JSON.stringify(status.listening)}, not :80.`)
  }
  log(`Answers on port 80: status ok, heartbeat 204, listening ${JSON.stringify(status.listening)}`)
  return status
}

/** The window's own page, through DevTools; null when DevTools doesn't answer. */
async function openPage() {
  let pages
  try {
    pages = await waitUntil(
      'the DevTools page list',
      async () => {
        const list = await listPages(DEBUG_PORT)
        return list.length ? list : null
      },
      { timeout: 45_000 }
    )
  } catch (error) {
    log(`DevTools didn't answer on port ${DEBUG_PORT}: ${error.message}`)
    return null
  }
  const page = pages.find((entry) => /renderer\/index\.html$/.test(entry.url)) ?? pages[0]
  log(`Window page: ${page.url} (title "${page.title}")`)
  return Cdp.connect(page.webSocketDebuggerUrl)
}

/** Windows' own view of the app's windows, for when DevTools can't be had. */
function osWindows() {
  return powershellJson(
    `Get-Process -Name 'steam-boost' -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object Id, MainWindowTitle`
  )
}

/**
 * The window opened and shows no errors: reloads its page with the console watched, then reads
 * what's on it and what the app says about itself. Returns the app's state, or null without DevTools.
 */
async function checkWindow(label, expectVersion) {
  const cdp = await openPage()
  const windows = osWindows()
  log(`Windows' own view: ${JSON.stringify(windows)}`)
  if (!cdp) {
    if (!windows.some((entry) => entry.MainWindowTitle === PRODUCT)) {
      throw new Error(`No window titled "${PRODUCT}", and no DevTools to ask the page.`)
    }
    warn(`DevTools didn't answer, so the window's content and console weren't checked (${label}).`)
    return null
  }
  try {
    const problems = []
    cdp.onEvent((method, params) => {
      if (method === 'Runtime.exceptionThrown') {
        problems.push(
          `exception: ${params.exceptionDetails.exception?.description ?? params.exceptionDetails.text}`
        )
      } else if (
        method === 'Runtime.consoleAPICalled' &&
        ['error', 'assert'].includes(params.type)
      ) {
        problems.push(
          `console.${params.type}: ${params.args.map((arg) => arg.value ?? arg.description).join(' ')}`
        )
      } else if (method === 'Log.entryAdded' && params.entry.level === 'error') {
        problems.push(`${params.entry.source}: ${params.entry.text} ${params.entry.url ?? ''}`)
      }
    })
    await cdp.send('Runtime.enable')
    await cdp.send('Log.enable')
    await cdp.send('Page.enable')
    // Reloaded so everything from loading the page is seen, not only what was kept.
    const loaded = cdp.waitForEvent('Page.loadEventFired', 30_000)
    await cdp.send('Page.reload', { ignoreCache: true })
    await loaded
    const page = await waitUntil(
      'the window to draw something',
      () =>
        cdp
          .evaluate(
            `(async () => ({
          title: document.title,
          visibility: document.visibilityState,
          bridge: typeof window.steamBoost,
          text: document.body.innerText.trim(),
          state: window.steamBoost ? await window.steamBoost.getState() : null
        }))()`
          )
          .then((value) => (value.text.length > 20 && value.state ? value : null)),
      { timeout: 30_000 }
    )
    // Anything late (an image or font that failed) is still reported.
    await sleep(2000)
    mkdirSync(outDir, { recursive: true })
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' })
    writeFileSync(join(outDir, `window-${label}.png`), Buffer.from(shot.data, 'base64'))

    const wrong = [...problems]
    if (page.title !== PRODUCT) wrong.push(`the page's title is "${page.title}"`)
    if (page.visibility !== 'visible') wrong.push(`the page is ${page.visibility}, not visible`)
    if (page.state.version !== expectVersion)
      wrong.push(`the app says it is ${page.state.version}, not ${expectVersion}`)
    if (wrong.length) throw new Error(`The window has problems:\n- ${wrong.join('\n- ')}`)
    log(
      `Window ok: "${page.title}", ${page.visibility}, ${page.text.length} characters of text, version ${page.state.version}`
    )
    return page.state
  } finally {
    cdp.close()
  }
}

/** Clicks the window's button with this text, if it's there and enabled. */
async function clickButton(cdp, text) {
  return cdp.evaluate(`(() => {
    const button = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === ${JSON.stringify(text)})
    if (!button || button.disabled) return false
    button.click()
    return true
  })()`)
}

// ---- Uninstalling and what's left --------------------------------------------------------------

function topLevelNames() {
  const dirs = [
    process.env.LOCALAPPDATA,
    process.env.APPDATA,
    join(process.env.LOCALAPPDATA, 'Programs'),
    process.env.ProgramFiles,
    process.env.ProgramData
  ]
  return new Set(
    dirs.flatMap((dir) => (existsSync(dir) ? readdirSync(dir).map((name) => join(dir, name)) : []))
  )
}

function shortcutPaths() {
  const folders = powershellJson(
    `[Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('CommonDesktopDirectory'), [Environment]::GetFolderPath('Programs'), [Environment]::GetFolderPath('CommonPrograms')`
  )
  return folders
    .flatMap((folder) => [join(folder, `${PRODUCT}.lnk`), join(folder, PRODUCT, `${PRODUCT}.lnk`)])
    .filter(existsSync)
}

function registryKeyExists(path) {
  return spawnSync('reg', ['query', path], { encoding: 'utf8' }).status === 0
}

/** Silent uninstall (the app may still be running, as it is when someone uninstalls from the tray). */
async function uninstall(found) {
  const [, args] = /^"[^"]+"\s*(.*)$/.exec(found.quiet)
  log(`Running ${basename(found.uninstaller)} ${args}`)
  // The uninstaller copies itself to a temporary folder and exits at once, so what it has done
  // is what's looked for, not its exit.
  const run = spawnSync(found.uninstaller, args.split(/\s+/).filter(Boolean), {
    encoding: 'utf8',
    timeout: 120_000
  })
  if (run.status !== 0)
    throw new Error(`The uninstaller exited with ${run.status ?? run.signal} ${run.error ?? ''}`)
  await waitUntil('the uninstall to finish', () => !existsSync(found.dir) && !findInstall(), {
    timeout: 120_000
  })
}

/** What must be gone after an uninstall; returns the list of what isn't, plus what's allowed to stay. */
async function leftBehind(found, before) {
  const left = []
  if (existsSync(found.dir)) left.push(`the install folder ${found.dir}`)
  if (findInstall()) left.push('the Uninstall registry entry')
  const hive = found.hive
  if (registryKeyExists(`${hive}\\Software\\${found.guid}`))
    left.push(`${hive}\\Software\\${found.guid}`)
  for (const running of appProcesses()) left.push(`a running ${APP_EXE} (pid ${running.ProcessId})`)
  for (const shortcut of shortcutPaths()) left.push(`the shortcut ${shortcut}`)
  if (hostsHasBlock()) left.push("Steam Boost's line in the hosts file")
  if (await answersOnPort(80)) left.push('something still answering on port 80')
  const cache = join(process.env.LOCALAPPDATA, `${REPO}-updater`)
  if (existsSync(cache))
    left.push(`the updater's cache ${cache} (the installer's copy, kept for differential updates)`)
  const run = spawnSync(
    'reg',
    ['query', `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run`],
    { encoding: 'utf8' }
  )
  if (run.stdout?.includes(PRODUCT)) left.push('a start-at-login entry')

  // Kept on purpose: settings and logs stay for a reinstall (nsis.deleteAppDataOnUninstall is off).
  const keptOnPurpose = userDataCandidates().filter(existsSync)
  const others = [...topLevelNames()].filter(
    (path) => !before.has(path) && !keptOnPurpose.includes(path)
  )
  if (others.length)
    log(`Other new top-level entries (not checked, runners create their own): ${others.join(', ')}`)
  if (keptOnPurpose.length) log(`Kept on purpose: ${keptOnPurpose.join(', ')}`)
  return left
}

// ---- Diagnostics -------------------------------------------------------------------------------

function collectDiagnostics(extra = {}) {
  mkdirSync(outDir, { recursive: true })
  try {
    const dir = userDataDir()
    cpSync(join(dir, 'logs'), join(outDir, 'app-logs'), { recursive: true })
    const log = mainLog().split(/\r?\n/).slice(-60).join('\n')
    console.log(`::group::The app's main.log, last 60 lines\n${log}\n::endgroup::`)
  } catch (error) {
    console.log(`No app log to collect: ${error.message}`)
  }
  try {
    console.log(`::group::Processes\n${JSON.stringify(appProcesses(), null, 2)}\n::endgroup::`)
    copyFileSync(hostsPath, join(outDir, 'hosts.txt'))
  } catch (error) {
    console.log(`Couldn't collect everything: ${error.message}`)
  }
  for (const [name, value] of Object.entries(extra)) {
    writeFileSync(
      join(outDir, name),
      typeof value === 'string' ? value : JSON.stringify(value, null, 2)
    )
  }
}

// ---- Scenarios ---------------------------------------------------------------------------------

async function smokeScenario(options) {
  const installer = resolve(options.installer ?? fail('--installer is needed'))
  const mode = options.mode ?? 'default'
  const version =
    options.version ?? readYamlField(join(dirname(installer), 'latest.yml'), 'version')
  const hostsBefore = readHosts()
  const before = topLevelNames()
  let found = null
  try {
    await step('Port 80 is free', async () => {
      await ensurePort80Free()
      if (findInstall()) throw new Error('Steam Boost is installed on this machine already.')
    })
    found = await installStep('Install silently', installer, mode, version)
    await step('Start the installed app; it answers on port 80', async () => {
      await startApp(found)
      return 'status 200, heartbeat 204'
    })
    await step('The window opened and shows no errors', async () => {
      const state = await checkWindow('smoke', version)
      return state
        ? `version ${state.version}, ${state.boost?.phase ?? 'state read'}`
        : 'DevTools unavailable: window title only'
    })
    await step('Uninstall silently, with the app running', async () => {
      seedHosts()
      await uninstall(found)
    })
    await step('Nothing is left behind', async () => {
      const left = await leftBehind(found, before)
      if (left.length) throw new Error(`Left behind:\n- ${left.join('\n- ')}`)
    })
  } catch {
    process.exitCode = 1
  } finally {
    cleanUp(hostsBefore)
    collectDiagnostics()
    writeSummary(`Smoke test (${mode})`)
  }
}

async function updateScenario(options) {
  const oldInstaller = resolve(options.old ?? fail('--old is needed'))
  const newDir = resolve(options['new-dir'] ?? fail('--new-dir is needed'))
  const oldVersion = options['old-version'] ?? fail('--old-version is needed')
  const mode = options.mode ?? 'default'
  const newVersion = readYamlField(join(newDir, 'latest.yml'), 'version')
  if (compareVersions(newVersion, oldVersion) <= 0) {
    console.log(
      `::notice::The build is ${newVersion}, not newer than the previous release ${oldVersion}: no update to test.`
    )
    return
  }
  // The old release's files (its blockmap, for the differential download) as the feed's old tag.
  const oldDir = join(outDir, 'old-release')
  mkdirSync(oldDir, { recursive: true })
  for (const name of [basename(oldInstaller), `${basename(oldInstaller)}.blockmap`]) {
    const from = join(dirname(oldInstaller), name)
    if (existsSync(from)) copyFileSync(from, join(oldDir, name))
  }

  const hostsBefore = readHosts()
  const before = topLevelNames()
  let found = null
  let feed = null
  let hostsBeforeRestart = ''
  try {
    await step('Port 80 is free', async () => {
      await ensurePort80Free()
      if (findInstall()) throw new Error('Steam Boost is installed on this machine already.')
    })
    await step('Settings and a hosts-file line, as a user has them', async () => {
      seedSettings()
      seedHosts()
    })
    found = await installStep(
      `Install ${oldVersion}, the previous release`,
      oldInstaller,
      mode,
      oldVersion
    )

    await step('Point the old app at a local copy of the release feed', async () => {
      const file = join(found.dir, 'resources', 'app-update.yml')
      const text = readFileSync(file, 'utf8')
      if (!/^provider:\s*github\s*$/m.test(text))
        throw new Error(`app-update.yml isn't a GitHub feed:\n${text}`)
      feed = await startFeed({
        owner: readYamlField(file, 'owner'),
        repo: readYamlField(file, 'repo'),
        tags: { [`v${newVersion}`]: newDir, [`v${oldVersion}`]: oldDir },
        port: FEED_PORT
      })
      // Only where the GitHub provider looks changes: host and protocol (see feed.mjs).
      writeFileSync(file, `${text.replace(/\s*$/, '')}\nhost: ${feed.host}\nprotocol: http\n`)
      return `feed on ${feed.host}`
    })

    await step(`Start ${oldVersion}; its window shows the update`, async () => {
      await startApp(found)
      const cdp = await openPage()
      if (!cdp) throw new Error("DevTools doesn't answer, so the window can't be driven.")
      try {
        await cdp.send('Runtime.enable')
        const state = await cdp.evaluate('window.steamBoost.getState()')
        if (state.version !== oldVersion)
          throw new Error(`The old app says it is ${state.version}.`)
        if (canonical(state.settings) !== canonical(SEEDED_SETTINGS)) {
          throw new Error(
            `It didn't read the seeded settings (${userDataDir()}): ${JSON.stringify(state.settings)}`
          )
        }
        // It looks for an update 10 seconds after starting.
        await waitUntil(
          'the "Update" button',
          async () =>
            (await cdp.evaluate(`document.body.textContent`)).includes(
              `Steam Boost ${newVersion} is out.`
            ),
          { timeout: 120_000 }
        )
        if (!(await clickButton(cdp, 'Update')))
          throw new Error('The window has no enabled Update button.')
        log('Clicked Update')
        await waitUntil(
          'the "Restart to update" button',
          () => clickable(cdp, 'Restart to update'),
          { timeout: 300_000 }
        )
        const asked = feed.requests.map(
          (r) => `${r.status} ${r.method} ${r.path}${r.range ? ` [${r.range}]` : ''}`
        )
        for (const needed of ['latest.yml', INSTALLER_X64]) {
          if (!asked.some((line) => /^20[06] /.test(line) && line.includes(needed))) {
            throw new Error(`The updater never got ${needed} from the feed:\n${asked.join('\n')}`)
          }
        }
        const served = feed.requests
          .filter((r) => r.path.endsWith('.exe'))
          .reduce((sum, r) => sum + r.bytes, 0)
        log(
          `Downloaded ${(served / 1048576).toFixed(1)} MB of installer ${asked.some((l) => l.includes('.blockmap')) ? '(blockmaps were asked for)' : ''}`
        )
        // Whether it fell back to a whole download, for the log.
        const fallback = mainLog()
          .split(/\r?\n/)
          .find((line) => line.includes('Cannot download differentially'))
        if (fallback)
          warn(`Differential download fell back to a full one: ${fallback.slice(0, 300)}`)
        // Nothing but the button changes the hosts file or the settings: noted before the restart.
        hostsBeforeRestart = readHosts()
        log('Clicking Restart to update')
        await clickButton(cdp, 'Restart to update')
      } finally {
        cdp.close()
      }
    })

    await step(`Updated to ${newVersion} and started again`, async () => {
      // The installer replaces the app and starts it (--force-run); neither has DevTools yet.
      const now = await waitUntil(
        `the install to read ${newVersion}`,
        () => {
          const current = findInstall()
          return current?.version === newVersion ? current : null
        },
        { timeout: 300_000 }
      )
      found = now
      if (mode !== 'all-users' && found.hive !== 'HKCU')
        throw new Error('The update moved the install to another hive.')
      await waitUntil(
        'the new app to start itself',
        () =>
          appProcesses().some(
            (entry) => entry.ExecutablePath?.toLowerCase() === found.exe.toLowerCase()
          ),
        { timeout: 120_000 }
      )
      await waitForStatus()
      const starts = [...mainLog().matchAll(/Steam Boost (\S+) on win32/g)].map((m) => m[1])
      if (starts.at(-1) !== newVersion)
        throw new Error(`main.log's last start is ${starts.at(-1)}; all: ${starts.join(', ')}`)
      return `the log shows ${starts.join(' > ')}`
    })

    await step('Settings and the hosts-file line survived', async () => {
      const settings = JSON.parse(readFileSync(join(userDataDir(), 'settings.json'), 'utf8'))
      if (!keepsSeeded(settings)) {
        throw new Error(`settings.json changed: ${JSON.stringify(settings)}`)
      }
      if (readHosts() !== hostsBeforeRestart)
        throw new Error('The hosts file changed during the update.')
      if (!hostsHasBlock()) throw new Error("Steam Boost's line is gone from the hosts file.")
    })

    await step(`The updated app's window (a fresh start with DevTools)`, async () => {
      await startApp(found)
      const state = await checkWindow('updated', newVersion)
      if (state && !keepsSeeded(state.settings)) {
        throw new Error(`The window shows other settings: ${JSON.stringify(state.settings)}`)
      }
    })

    await step('Uninstall silently', async () => {
      await uninstall(found)
    })
    await step('Nothing is left behind', async () => {
      const left = await leftBehind(found, before)
      if (left.length) throw new Error(`Left behind:\n- ${left.join('\n- ')}`)
    })
  } catch {
    process.exitCode = 1
  } finally {
    const requests = feed?.requests ?? []
    if (feed) {
      console.log(
        `::group::What the feed was asked\n${requests.map((r) => `${r.status} ${r.method} ${r.path} ${r.range} ${r.bytes} bytes`).join('\n')}\n::endgroup::`
      )
      await feed.close()
    }
    cleanUp(hostsBefore)
    collectDiagnostics({ 'feed-requests.json': requests })
    writeSummary(`Update test (${mode}: ${oldVersion} to ${newVersion})`)
  }
}

async function installStep(name, installer, mode, version) {
  let found = null
  await step(name, async () => {
    found = await install(installer, mode, version)
    return `${found.hive === 'HKLM' ? 'per-machine' : 'per-user'}, ${found.dir}`
  })
  return found
}

function clickable(cdp, text) {
  return cdp.evaluate(
    `[...document.querySelectorAll('button')].some((b) => b.textContent.trim() === ${JSON.stringify(text)} && !b.disabled)`
  )
}

/** The runner is thrown away, but a failed run is read, and this leaves it as it was found. */
function cleanUp(hostsBefore) {
  killApp()
  try {
    if (readHosts() !== hostsBefore) writeFileSync(hostsPath, hostsBefore)
  } catch (error) {
    log(`Couldn't put the hosts file back: ${error.message}`)
  }
}

// ---- Entry -------------------------------------------------------------------------------------

const { command, options } = parseArgs(process.argv.slice(2))

if (command === 'version') {
  // The version a candidate build carries: package.json's if it's newer than the latest release
  // (a release build is), else the latest's next patch, so the updater has something to offer.
  const own = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version
  const latest = options.latest ?? fail('--latest is needed')
  const [major, minor, patch] = parseVersion(latest)
  console.log(compareVersions(own, latest) > 0 ? own : `${major}.${minor}.${patch + 1}`)
} else if (command === 'smoke' || command === 'update') {
  if (process.env.CI !== 'true' || process.env.GITHUB_ACTIONS !== 'true') {
    fail(
      `Refusing to run: this installs ${PRODUCT} for real, uses port 80 and edits the hosts file. ` +
        'It runs only on a CI runner (CI=true and GITHUB_ACTIONS=true), never on a PC someone uses.'
    )
  }
  if (process.platform !== 'win32') fail('It tests the Windows installer, so it runs on Windows.')
  rmSync(outDir, { recursive: true, force: true })
  mkdirSync(outDir, { recursive: true })
  await (command === 'smoke' ? smokeScenario(options) : updateScenario(options))
  endGroup()
  console.log(process.exitCode ? 'FAILED' : 'Passed.')
} else {
  fail('Usage: node scripts/smoke.mjs smoke|update|version (see the top of the file)')
}
