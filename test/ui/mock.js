// A stand-in for the preload API (window.steamBoost), so the built window runs in a plain browser
// on made-up data: `npm run ui` serves it (scripts/ui.mjs), the screenshot tests look at it
// (window.spec.ts), and the website's demo is the window on this data (scripts/site-demo.mjs).
// ?scenario= picks the state it starts in (SCENARIOS below). The speeds follow the clock and
// nothing else, so a test that sets the clock gets the same window every time.
;(() => {
  const MB = 1024 * 1024
  const GB = 1024 ** 3
  const HISTORY_SECONDS = 60
  const params = new URLSearchParams(location.search)
  const scenario = params.get('scenario') || 'boosting'
  const started = Date.now()

  /** Noise from 0 to 1 that only depends on `t`. */
  const noise = (t) => {
    const x = Math.sin(t * 12.9898) * 43758.5453
    return x - Math.floor(x)
  }

  const net = (over) => ({
    customName: null,
    virtual: false,
    role: 'active',
    enabled: true,
    dailyCapBytes: null,
    usedTodayBytes: 0,
    monthlyCapBytes: null,
    monthStartDay: 1,
    usedThisMonthBytes: 0,
    cappedBy: null,
    limitBytesPerSec: null,
    metered: false,
    speedBytesPerSec: 0,
    inflight: 0,
    resting: false,
    ...over
  })

  const state = {
    version: '0.3.0',
    platform: 'win32',
    settings: {
      enabled: true,
      addressMode: 'loopback',
      httpsPassthrough: true,
      networks: {},
      startAtLogin: false,
      closeToTray: true,
      notifications: true,
      dismissedAdvice: [],
      windowsChanges: []
    },
    boost: {
      state: 'on',
      address: '127.0.0.1',
      httpsPassthrough: true,
      hostsEntry: 'set',
      resolvesTo: '127.0.0.1',
      steamUsing: true,
      steamRunning: true,
      lastRequestAt: started,
      speedBytesPerSec: 0,
      sessionBytes: 3.2 * GB,
      requests: { active: 12, waiting: 0, done: 3311, failed: 2 },
      hint: null,
      download: {
        appId: 1422450,
        name: 'Deadlock',
        downloadedBytes: 4.6 * GB,
        totalBytes: 7.8 * GB,
        savedSeconds: 14 * 60
      },
      savedSecondsTotal: 2 * 3600 + 10 * 60
    },
    networks: [
      net({
        id: 'Wi-Fi',
        label: 'Wi-Fi',
        adapter: 'Wi-Fi',
        kind: 'wifi',
        address: '192.168.1.23',
        usedTodayBytes: 2.3 * GB,
        usedThisMonthBytes: 61.8 * GB
      }),
      net({
        id: 'Ethernet 3',
        label: 'Phone (USB tethering)',
        adapter: 'Ethernet 3',
        kind: 'usb',
        address: '192.168.42.129',
        metered: true,
        monthlyCapBytes: 50 * GB,
        usedTodayBytes: 1.4 * GB,
        usedThisMonthBytes: 31.2 * GB
      }),
      net({
        id: 'vEthernet (WSL)',
        label: 'vEthernet (WSL)',
        adapter: 'vEthernet (WSL)',
        kind: 'ethernet',
        virtual: true,
        enabled: false,
        address: '172.28.16.1',
        role: 'off'
      }),
      net({
        id: 'Tailscale',
        label: 'Tailscale',
        adapter: 'Tailscale',
        kind: 'other',
        virtual: true,
        enabled: false,
        address: '100.101.12.7',
        role: 'off'
      })
    ],
    advice: [],
    update: null,
    canStartAtLogin: true
  }

  const phone = () => state.networks.find((n) => n.kind === 'usb')

  const ethernet = (over) =>
    net({
      id: 'Ethernet',
      label: 'Ethernet',
      adapter: 'Ethernet',
      kind: 'ethernet',
      address: '192.168.1.20',
      usedTodayBytes: 5.1 * GB,
      usedThisMonthBytes: 140 * GB,
      ...over
    })

  /** Advice the scenario starts with; metered-no-cap comes from the networks (see advise). */
  let advice = []

  /** A PC that hasn't been set up, or hasn't been seen to download yet. */
  const fresh = () => {
    Object.assign(state.boost, {
      hostsEntry: 'missing',
      resolvesTo: null,
      steamUsing: null,
      lastRequestAt: null,
      sessionBytes: 0,
      requests: { active: 0, waiting: 0, done: 0, failed: 0 },
      download: null,
      savedSecondsTotal: 0
    })
  }

  /** Set up, and Steam has used it, but nothing has downloaded for ten minutes. */
  const idle = () => {
    state.boost.download = null
    state.boost.lastRequestAt = started - 10 * 60_000
  }

  const SCENARIOS = {
    // Downloading a game over Wi-Fi and a phone.
    boosting: () => undefined,
    ready: idle,
    // The first run: nothing set up yet.
    setup: fresh,
    // The first run with one connection.
    'setup-one': () => {
      fresh()
      state.networks = state.networks.filter((n) => n.kind !== 'usb')
    },
    // Set up; Steam needs to restart to find it.
    restart: () => {
      fresh()
      Object.assign(state.boost, { hostsEntry: 'set', resolvesTo: '127.0.0.1', steamUsing: false })
    },
    // Restarted, and Steam still didn't take 127.0.0.1.
    lan: () => {
      SCENARIOS.restart()
      state.boost.hint = 'try-lan'
    },
    // Port 80 is taken.
    error: () => {
      fresh()
      state.boost.state = 'error'
      state.boost.error =
        'IIS (World Wide Web Publishing Service) is using port 80, the one port Steam looks for a cache on. Stop it in Services, or turn IIS off in Windows Features if you don’t use it, then try again.'
    },
    // Another line in the hosts file came first.
    elsewhere: () => {
      fresh()
      Object.assign(state.boost, { hostsEntry: 'elsewhere', resolvesTo: '192.168.1.50' })
    },
    // Switched off.
    off: () => {
      state.settings.enabled = false
      state.boost.state = 'off'
      state.boost.sessionBytes = 0
      state.boost.download = null
    },
    // Only Wi-Fi.
    single: () => {
      state.networks = state.networks.filter((n) => n.id === 'Wi-Fi')
      state.boost.download = null
    },
    // A new version the app can install itself.
    update: () => {
      state.update = {
        version: '0.3.1',
        url: 'https://github.com/Abeey04/steam-boost/releases/tag/v0.3.1',
        install: 'available'
      }
    },
    // The app has just opened on a PC that's set up.
    starting: () => {
      fresh()
      Object.assign(state.boost, { state: 'off', hostsEntry: 'set', steamUsing: true })
    },
    // The first download after setting up: every count starts from nothing.
    first: () => {
      fresh()
      Object.assign(state.boost, { hostsEntry: 'set', resolvesTo: '127.0.0.1', steamUsing: true })
      for (const n of state.networks) Object.assign(n, { usedTodayBytes: 0, usedThisMonthBytes: 0 })
    },
    // Four things worth knowing at once, on a PC with Wi-Fi, a cable and a phone.
    advice: () => {
      state.networks.splice(1, 0, ethernet())
      phone().monthlyCapBytes = null
      state.networks.find((n) => n.id === 'Tailscale').label = 'NordLynx'
      advice = [
        {
          id: 'metered-is-default:Ethernet 3',
          kind: 'metered-is-default',
          networkId: 'Ethernet 3',
          fixable: true
        },
        {
          id: 'same-line:Ethernet+Wi-Fi',
          kind: 'same-line',
          networkIds: ['Ethernet', 'Wi-Fi'],
          sure: true,
          fixable: false
        },
        { id: 'vpn:Tailscale', kind: 'vpn', networkId: 'Tailscale', fixable: false }
      ]
    },
    // Wi-Fi went as the cable went in.
    'drops-wifi': () => {
      state.networks = [ethernet(), ...state.networks.filter((n) => n.virtual)]
      advice = [{ id: 'windows-drops-wifi', kind: 'windows-drops-wifi', fixable: true }]
    },
    // Steam is downloading, but not through here.
    'not-using': () => {
      idle()
      state.boost.steamUsing = false
      advice = [{ id: 'steam-not-using', kind: 'steam-not-using', fixable: false }]
    },
    // Partway in, the phone stops answering: Steam Boost rests it and tries it again.
    resting: () => undefined,
    // Partway in, the phone is unplugged.
    unplugged: () => undefined,
    // Partway in, the phone reaches its monthly cap.
    capped: () => {
      phone().usedThisMonthBytes = 50 * GB - 92 * MB
    },
    // Partway in, the download is paused in Steam.
    paused: () => undefined,
    // Partway in, the download finishes.
    finished: () => {
      state.boost.download.downloadedBytes = state.boost.download.totalBytes - 340 * MB
    },
    // No connection has a way to the internet.
    offline: () => {
      idle()
      for (const n of state.networks) if (!n.virtual) n.role = 'no-route'
    },
    // A full house: long names, many adapters, big numbers.
    many: () => {
      Object.assign(state.boost, {
        sessionBytes: 1.34 * 1024 * GB,
        requests: { active: 48, waiting: 6, done: 1412337, failed: 1204 },
        download: {
          appId: 2537590,
          name: 'Microsoft Flight Simulator 2024: Premium Deluxe Edition',
          downloadedBytes: 96.4 * GB,
          totalBytes: 148.2 * GB,
          savedSeconds: 71 * 60
        },
        savedSecondsTotal: 412 * 3600 + 35 * 60
      })
      state.networks = [
        ethernet({
          label: 'Home fibre, the router in the living room',
          customName: 'Home fibre, the router in the living room',
          usedTodayBytes: 812 * GB,
          usedThisMonthBytes: 14.2 * 1024 * GB
        }),
        net({
          id: 'Wi-Fi 2',
          label: 'Wi-Fi 2',
          adapter: 'Wi-Fi 2',
          kind: 'wifi',
          address: '10.0.0.14',
          usedTodayBytes: 204.6 * GB,
          usedThisMonthBytes: 1.9 * 1024 * GB,
          limitBytesPerSec: 60 * MB
        }),
        net({
          id: 'Ethernet 7',
          label: 'iPhone (USB)',
          adapter: 'Ethernet 7',
          kind: 'usb',
          address: '172.20.10.2',
          metered: true,
          dailyCapBytes: 50 * GB,
          usedTodayBytes: 48.9 * GB,
          monthlyCapBytes: 300 * GB,
          monthStartDay: 15,
          usedThisMonthBytes: 212.4 * GB
        }),
        net({
          id: 'Ethernet 3',
          label: "Mum's old phone on the windowsill (USB)",
          customName: "Mum's old phone on the windowsill (USB)",
          adapter: 'Remote NDIS based Internet Sharing Device',
          kind: 'usb',
          address: '192.168.42.129',
          metered: true,
          usedTodayBytes: 900 * MB,
          usedThisMonthBytes: 7.3 * GB
        }),
        net({
          id: 'Ethernet 12',
          label: 'USB network adapter',
          adapter: 'Ethernet 12',
          kind: 'ethernet',
          address: '169.254.31.8',
          role: 'no-route'
        }),
        ...[
          'OpenVPN TAP-Windows6',
          'Tailscale',
          'vEthernet (Default Switch)',
          'vEthernet (WSL (Hyper-V firewall))',
          'VirtualBox Host-Only Ethernet Adapter'
        ].map((name) =>
          net({
            id: name,
            label: name,
            adapter: name,
            kind: 'other',
            virtual: true,
            enabled: false,
            address: '10.8.0.2',
            role: 'off'
          })
        )
      ]
    }
  }
  ;(SCENARIOS[scenario] ?? SCENARIOS.boosting)()

  /** The scenarios Steam downloads in, and for those that change partway, when. */
  const DOWNLOADING = new Set([
    'boosting',
    'single',
    'update',
    'first',
    'advice',
    'drops-wifi',
    'resting',
    'unplugged',
    'capped',
    'paused',
    'finished',
    'many'
  ])
  const CHANGES_AT = 40
  let moving = DOWNLOADING.has(SCENARIOS[scenario] ? scenario : 'boosting')

  /** Each network's speed at `t` seconds in, in MB/s. */
  const speedOf = (n, t) => {
    if (scenario === 'many') {
      const base = { Ethernet: 118, 'Wi-Fi 2': 46, 'Ethernet 7': 11, 'Ethernet 3': 0.4 }[n.id] ?? 0
      return base * (1 + Math.sin(t / 3 + base) * 0.08 + noise(t + base) * 0.06)
    }
    if (n.kind === 'wifi') return 5.6 + Math.sin(t / 3) * 0.6 + noise(t) * 0.4
    if (n.kind === 'usb') return 2.3 + Math.sin(t / 2 + 1) * 0.5 + noise(t + 7) * 0.3
    if (n.kind === 'ethernet') return 1.8 + Math.sin(t / 4 + 2) * 0.4 + noise(t + 3) * 0.3
    return 0
  }

  const carrying = (n, t) => {
    const on = moving && state.settings.enabled && state.boost.state === 'on'
    if (!on || n.role !== 'active' || n.resting) return 0
    return Math.min(speedOf(n, t) * MB, n.limitBytesPerSec ?? Infinity)
  }

  /** How `n` takes part, from its switch and its caps. One without internet stays without. */
  const settle = (n) => {
    if (n.role === 'no-route') return
    const month = n.monthlyCapBytes !== null && n.usedThisMonthBytes >= n.monthlyCapBytes
    const day = n.dailyCapBytes !== null && n.usedTodayBytes >= n.dailyCapBytes
    n.role = !n.enabled ? 'off' : month || day ? 'capped' : 'active'
    n.cappedBy = n.role !== 'capped' ? null : month ? 'month' : 'day'
  }

  /** What the app would say now: the scenario's own, and any phone in use without a cap. */
  const advise = () => {
    const uncapped = state.networks
      .filter(
        (n) =>
          n.metered &&
          n.role === 'active' &&
          n.dailyCapBytes === null &&
          n.monthlyCapBytes === null &&
          scenario !== 'many'
      )
      .map((n) => ({
        id: `metered-no-cap:${n.id}`,
        kind: 'metered-no-cap',
        networkId: n.id,
        fixable: false
      }))
    return [...advice.slice(0, 1), ...uncapped, ...advice.slice(1)].filter(
      (a) => !state.settings.dismissedAdvice.includes(a.id)
    )
  }

  /** What happens partway through a scenario. */
  const happen = (t) => {
    if (t < CHANGES_AT) return
    if (scenario === 'unplugged') state.networks = state.networks.filter((n) => n.kind !== 'usb')
    if (scenario === 'resting') phone().resting = true
    if (scenario === 'paused' || scenario === 'finished') {
      moving = false
      state.boost.download = null
    }
  }

  /** The last minute, as the app keeps it for a window that has just opened. */
  const history = []
  const remember = (time, speeds) => {
    history.push({ time, speeds })
    if (history.length > HISTORY_SECONDS) history.shift()
  }
  const speedsAt = (t) => {
    const speeds = {}
    for (const n of state.networks) {
      const speed = carrying(n, t)
      if (speed > 0) speeds[n.id] = speed
    }
    return speeds
  }
  if (scenario !== 'first') {
    for (let t = -HISTORY_SECONDS; t < 0; t++) remember(started + t * 1000, speedsAt(t))
  }

  const tick = () => {
    const now = Date.now()
    const t = (now - started) / 1000
    happen(t)
    let total = 0
    for (const n of state.networks) {
      const speed = carrying(n, t)
      n.speedBytesPerSec = speed
      n.inflight = speed > 0 ? Math.round(speed / MB) + 2 : 0
      n.usedTodayBytes += speed
      n.usedThisMonthBytes += speed
      total += speed
      settle(n)
    }
    remember(now, speedsAt(t))
    state.boost.speedBytesPerSec = total
    if (total > 0) {
      state.boost.sessionBytes += total
      state.boost.lastRequestAt = now
      state.boost.requests.done += Math.round(total / MB)
      if (state.boost.download) {
        const game = state.boost.download
        game.downloadedBytes = Math.min(game.totalBytes, game.downloadedBytes + total)
        game.savedSeconds += 0.4
      }
      state.boost.savedSecondsTotal += 0.4
    }
    emit()
  }

  const listeners = new Set()
  const snapshot = () => JSON.parse(JSON.stringify({ ...state, advice: advise() }))
  const emit = () => {
    const copy = snapshot()
    for (const listener of listeners) listener(copy)
  }
  const later = (fn, ms = 400) =>
    new Promise((done, fail) =>
      setTimeout(() => {
        try {
          done(fn())
        } catch (error) {
          fail(error)
        }
      }, ms)
    )

  /** Art for the game: a gradient in place of what Steam keeps. */
  const art = `data:image/svg+xml,${encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="460" height="215"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#2a3a52"/><stop offset="1" stop-color="#b5653a"/></linearGradient></defs><rect width="460" height="215" fill="url(#g)"/><circle cx="330" cy="70" r="40" fill="#f2c46b" opacity=".85"/></svg>'
  )}`

  window.steamBoost = {
    getState: async () => snapshot(),
    onState: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    getHistory: async () => JSON.parse(JSON.stringify(history)),
    updateSettings: (patch) =>
      later(() => {
        Object.assign(state.settings, patch)
        if ('enabled' in patch) state.boost.state = patch.enabled ? 'on' : 'off'
        if (patch.addressMode) {
          state.boost.address = patch.addressMode === 'lan' ? '192.168.1.23' : '127.0.0.1'
        }
        emit()
      }),
    // ?save=fail: it can't be kept.
    setNetwork: (id, patch) =>
      later(() => {
        if (params.get('save') === 'fail') {
          throw new Error("Couldn't save that: the disk is full.")
        }
        const n = state.networks.find((x) => x.id === id)
        if (!n) return
        const { name, monthStartDay, ...rest } = patch
        for (const [key, value] of Object.entries(rest)) if (value !== undefined) n[key] = value
        if (monthStartDay !== undefined) n.monthStartDay = monthStartDay ?? 1
        if (name !== undefined) {
          n.defaultLabel ??= n.customName ? n.adapter : n.label
          n.customName = name
          n.label = name ?? n.defaultLabel
        }
        settle(n)
        if (n.role !== 'active') n.speedBytesPerSec = 0
        emit()
      }),
    dismissAdvice: (id) =>
      later(() => {
        state.settings.dismissedAdvice.push(id)
        emit()
      }, 150),
    // ?fix=fail: it can't be put right. ?fix=cancel: the administrator prompt is turned down.
    fixAdvice: (id) =>
      later(() => {
        if (params.get('fix') === 'fail') {
          throw new Error(
            "Windows' setting wasn't changed: the administrator prompt was declined or failed."
          )
        }
        if (params.get('fix') !== 'cancel') {
          const fixed = advice.find((a) => a.id === id)
          advice = advice.filter((a) => a.id !== id)
          if (fixed?.kind === 'windows-drops-wifi') state.settings.windowsChanges.push('keep-both')
          if (fixed?.kind === 'metered-is-default') {
            state.settings.windowsChanges.push(`behind:${fixed.networkId}`)
          }
        }
        emit()
      }, 1500),
    undoChange: (id) =>
      later(() => {
        if (params.get('fix') === 'fail') {
          throw new Error(
            "Windows' setting wasn't changed: the administrator prompt was declined or failed."
          )
        }
        state.settings.windowsChanges = state.settings.windowsChanges.filter((c) => c !== id)
        emit()
      }, 1500),
    retry: () => later(() => emit()),
    setUp: () =>
      later(() => {
        state.boost.hostsEntry = 'set'
        state.boost.resolvesTo = state.boost.address
        emit()
      }, 900),
    tearDown: () =>
      later(() => {
        state.boost.hostsEntry = 'missing'
        emit()
      }),
    restartSteam: () =>
      later(() => {
        if (scenario !== 'lan') state.boost.steamUsing = true
        advice = advice.filter((a) => a.kind !== 'steam-not-using')
        emit()
        return 'restarted'
      }, 1500),
    copyDiagnostics: () => later(() => undefined),
    report: () => later(() => console.log('report')),
    openLogs: () => later(() => undefined),
    openUrl: async (url) => console.log('openUrl', url),
    gameArt: async () => art,
    installUpdate: async () => {
      const update = state.update
      if (!update) return
      if (update.install === 'ready') {
        console.log('restart to update')
        return
      }
      update.install = 'downloading'
      update.progress = 0
      emit()
      await new Promise((done) => {
        const timer = setInterval(() => {
          update.progress = Math.min(1, update.progress + 0.2)
          emit()
          if (update.progress >= 1) {
            clearInterval(timer)
            done()
          }
        }, 300)
      })
      update.install = 'ready'
      emit()
    }
  }

  setInterval(tick, 1000)
  tick()
})()
