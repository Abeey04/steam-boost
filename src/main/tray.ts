import { join } from 'node:path'
import { Menu, nativeImage, Tray, type NativeImage } from 'electron'
import type { AppState } from '../shared/boost'
import { PROJECT } from '../shared/project'
import { toneOf, trayTooltip, type Tone } from './trayText'

// The tray icon: Steam Boost keeps running there when its window is closed. Its colour says how
// things stand, its tooltip the speed, and its menu turns the boost on and off.

/** Windows redraws a tooltip that's open each time it changes: no more often than this. */
const TOOLTIP_EVERY_MS = 2000

export interface TrayActions {
  show: () => void
  setEnabled: (enabled: boolean) => void
  quit: () => void
}

export class AppTray {
  private readonly tray: Tray
  private readonly icons = new Map<Tone, NativeImage>()
  private shown = ''
  private tooltip = ''
  private tooltipShown = ''
  private tooltipAt = 0
  private tooltipTimer: NodeJS.Timeout | null = null

  constructor(
    private readonly assets: string,
    private readonly actions: TrayActions
  ) {
    this.tray = new Tray(this.icon('off'))
    this.tray.setToolTip(PROJECT.name)
    // Windows and Linux open the window on a click; macOS shows the menu, as its tray icons do.
    if (process.platform !== 'darwin') this.tray.on('click', () => this.actions.show())
  }

  update(state: AppState): void {
    this.showTooltip(trayTooltip(state))
    const { tone, label } = toneOf(state)
    const key = `${tone}|${label}|${state.settings.enabled}`
    if (key === this.shown) return
    this.shown = key
    this.tray.setImage(this.icon(tone))
    this.tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: `${PROJECT.name}: ${label}`, enabled: false },
        { type: 'separator' },
        {
          label: 'Boost Steam downloads',
          type: 'checkbox',
          checked: state.settings.enabled,
          click: (item) => this.actions.setEnabled(item.checked)
        },
        { label: `Open ${PROJECT.name}`, click: () => this.actions.show() },
        { type: 'separator' },
        { label: 'Quit', click: () => this.actions.quit() }
      ])
    )
  }

  destroy(): void {
    if (this.tooltipTimer) clearTimeout(this.tooltipTimer)
    this.tray.destroy()
  }

  /** The latest text, at most every TOOLTIP_EVERY_MS. */
  private showTooltip(text: string): void {
    this.tooltip = text
    if (this.tooltipTimer || text === this.tooltipShown) return
    const wait = Math.max(0, this.tooltipAt + TOOLTIP_EVERY_MS - Date.now())
    this.tooltipTimer = setTimeout(() => {
      this.tooltipTimer = null
      this.tooltipAt = Date.now()
      this.tooltipShown = this.tooltip
      this.tray.setToolTip(this.tooltip)
    }, wait)
  }

  private icon(tone: Tone): NativeImage {
    let image = this.icons.get(tone)
    if (!image) {
      // macOS draws its menu-bar icons from a black-and-clear template in the bar's own colour;
      // there the state is in the tooltip and menu. Elsewhere the icon is coloured by state. The
      // @2x files next to these are picked up on high-DPI screens.
      image =
        process.platform === 'darwin'
          ? nativeImage.createFromPath(join(this.assets, 'trayTemplate.png'))
          : nativeImage.createFromPath(join(this.assets, `tray-${tone}.png`))
      if (process.platform === 'darwin') image.setTemplateImage(true)
      this.icons.set(tone, image)
    }
    return image
  }
}
