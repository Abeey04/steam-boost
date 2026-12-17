// The channels between the window (preload/index.ts) and the main process (main/index.ts).

export const IPC = {
  getState: 'state:get',
  /** Main to window: the new AppState. */
  state: 'state:changed',
  updateSettings: 'settings:update',
  setNetwork: 'network:set',
  getHistory: 'history:get',
  dismissAdvice: 'advice:dismiss',
  fixAdvice: 'advice:fix',
  undoChange: 'change:undo',
  retry: 'boost:retry',
  setUp: 'hosts:set-up',
  tearDown: 'hosts:tear-down',
  restartSteam: 'steam:restart',
  copyDiagnostics: 'diagnostics:copy',
  report: 'report:open',
  openLogs: 'logs:open',
  openUrl: 'url:open',
  gameArt: 'game:art',
  installUpdate: 'update:install'
} as const
