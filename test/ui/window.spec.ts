import { expect, test, type Page } from '@playwright/test'

// Every state of the window, light and dark, against its screenshot in test/ui/screenshots: a
// change to styles.css or a component that moves anything shows up here. The clock is fixed and
// the made-up speeds follow it (mock.js), so each run draws the same window. After a change meant
// to show, `npm run test:ui -- --update-snapshots` takes new screenshots, to look over in the diff
// before they're committed.

const SCENARIOS = [
  'boosting',
  'ready',
  'setup',
  'restart',
  'lan',
  'error',
  'starting',
  'off',
  'single',
  'update',
  'advice',
  'drops-wifi',
  'not-using',
  'capped'
]

/** Opens the window in `scenario`, a minute of made-up downloading in, and checks it neither
 * errs nor gets wider than its window. */
async function open(
  page: Page,
  scenario: string,
  scheme: 'light' | 'dark' = 'light',
  seconds = 60
): Promise<string[]> {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text())
  })
  await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' })
  // Stopped, not just set: time moves only when runFor moves it, the same on every PC.
  await page.clock.install({ time: new Date('2026-10-29T12:00:00Z') })
  await page.clock.pauseAt(new Date('2026-10-29T12:00:01Z'))
  await page.goto(`/window?scenario=${scenario}`)
  await page.clock.runFor(seconds * 1000)
  await page.evaluate('document.fonts.ready')
  expect(await page.evaluate('document.documentElement.scrollWidth')).toBeLessThanOrEqual(480)
  return errors
}

for (const scheme of ['light', 'dark'] as const) {
  for (const scenario of SCENARIOS) {
    test(`${scenario}, ${scheme}`, async ({ page }) => {
      const errors = await open(page, scenario, scheme)
      await expect(page).toHaveScreenshot(`${scenario}-${scheme}.png`, { fullPage: true })
      expect(errors).toEqual([])
    })
  }
}

/** The made-up app takes a moment over what it's asked: lets that pass. */
const settle = (page: Page, ms = 2000): Promise<void> => page.clock.runFor(ms)

const DAILY = 'Daily cap, in gigabytes'
const MONTHLY = 'Monthly cap, in gigabytes'
const LIMIT = 'Speed limit, in megabytes a second'

test('the other adapters open from their fold, and limits are set under their row', async ({
  page
}) => {
  const errors = await open(page, 'boosting')
  await page.getByText('Other adapters').click()
  await page.getByRole('button', { name: 'Change limits for Phone' }).click()
  await expect(page.getByLabel(DAILY)).toBeFocused()
  await expect(page.getByLabel(MONTHLY)).toHaveValue('50')
  await expect(page).toHaveScreenshot('connections-open-light.png', { fullPage: true })

  await page.getByLabel(DAILY).fill('2')
  await page.getByLabel('Day the month starts').selectOption('15th')
  await expect(page.getByText('Starts again on 15 November.')).toBeVisible()
  await page.getByLabel(LIMIT).fill('1,5')
  await page.keyboard.press('Enter')
  await settle(page)
  const row = page.getByRole('listitem').filter({ hasText: 'Phone (USB tethering)' }).last()
  await expect(row).toContainText('of 2 GB today')
  await expect(row).toContainText('of 50 GB this month')
  await expect(row).toContainText('limited to 1.5 MB/s')
  await expect(page.getByRole('button', { name: 'Change limits for Phone' })).toBeFocused()
  expect(errors).toEqual([])
})

test("what's wrong with a limit is said beside it, and nothing is saved until it's right", async ({
  page
}) => {
  await open(page, 'boosting')
  await page.getByRole('button', { name: 'Set limits for Wi-Fi' }).click()
  await page.getByLabel(DAILY).fill('two')
  await page.getByLabel(MONTHLY).fill('0')
  await page.getByLabel(LIMIT).fill('0.1')
  await page.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByLabel(DAILY)).toBeFocused()
  await expect(page.getByLabel(DAILY)).toHaveAccessibleDescription(/Type a number, like 2 or 0.5/)
  await expect(page.getByLabel(MONTHLY)).toHaveAccessibleDescription(/has to be more than 0/)
  await expect(page.getByLabel(LIMIT)).toHaveAccessibleDescription(/Type 0.25 MB\/s or more/)
  await page.getByLabel(DAILY).fill('')
  await page.getByLabel(MONTHLY).fill('1 TB')
  await page.getByLabel(LIMIT).fill('')
  await page.getByRole('button', { name: 'Save' }).click()
  await settle(page)
  await expect(page.getByLabel(DAILY)).toHaveCount(0)
  await expect(page.getByText('of 1 TB this month')).toBeVisible()
})

test("a limit that can't be saved stays open and says why; Escape closes it", async ({ page }) => {
  await open(page, 'boosting&save=fail')
  await page.getByRole('button', { name: 'Set limits for Wi-Fi' }).click()
  await page.getByLabel(MONTHLY).fill('300')
  await page.getByRole('button', { name: 'Save' }).click()
  await settle(page)
  await expect(page.locator('.editor').getByRole('alert')).toContainText("Couldn't save that")
  await expect(page.getByLabel(MONTHLY)).toHaveValue('300')
  await page.keyboard.press('Escape')
  await expect(page.getByLabel(MONTHLY)).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Set limits for Wi-Fi' })).toBeFocused()
})

test('a connection takes a name of its own, and gives it back', async ({ page }) => {
  await open(page, 'boosting')
  await page.getByRole('button', { name: 'Rename Wi-Fi' }).click()
  await page.getByLabel('Name', { exact: true }).fill(' ')
  await page.keyboard.press('Enter')
  await expect(page.getByText('Type a name for it.')).toBeVisible()
  await page.getByLabel('Name', { exact: true }).fill('Home fibre')
  await page.keyboard.press('Enter')
  await settle(page)
  await page.getByRole('button', { name: 'Rename Home fibre' }).click()
  await page.getByRole('button', { name: 'Reset name' }).click()
  await settle(page)
  await expect(page.getByRole('button', { name: 'Rename Wi-Fi' })).toBeVisible()
})

test('a window that has just opened shows the last minute', async ({ page }) => {
  await open(page, 'boosting', 'light', 1)
  for (const line of await page.locator('.chart-edge').all()) {
    const points = (await line.getAttribute('d'))!.slice(1).split('L')
    expect(points.length).toBeGreaterThanOrEqual(59)
    expect(Number(points[0].split(',')[0])).toBeLessThan(15)
    expect(points.at(-1)).toMatch(/^600\.0,/)
  }
})

test('a connection switched off keeps its name in the legend, and no share', async ({ page }) => {
  await open(page, 'boosting')
  const legend = page.locator('.legend li')
  await expect(legend).toHaveText([
    /^Phone \(USB tethering\)2\.\d\d MB\/s2\d%$/,
    /^Wi-Fi6\.\d\d MB\/s7\d%$/
  ])
  await page.getByRole('switch', { name: 'Use Phone' }).click()
  await settle(page)
  await expect(legend).toHaveText([/^Phone \(USB tethering\)Off$/, /^Wi-Fi\d\.\d\d MB\/s$/])
  await expect(page.getByText('on top of Wi-Fi')).toHaveCount(0)
  // A minute on, it has left the chart too.
  await settle(page, 60_000)
  await expect(legend).toHaveText([/^Wi-Fi\d\.\d\d MB\/s$/])
})

test("one that's unplugged is still named while the chart shows it", async ({ page }) => {
  await open(page, 'unplugged')
  await expect(page.locator('.legend li').first()).toHaveText('Phone (USB tethering)Disconnected')
  await expect(page.locator('.chart-edge')).toHaveCount(2)
})

test('speeds are shown in the unit picked, limits are typed in it, and it stays picked', async ({
  page
}) => {
  await open(page, 'boosting', 'light', 5)
  const mbps = page.getByRole('button', { name: 'Mbps', exact: true })
  await expect(page.locator('.speed p')).toHaveText(/^\d\.\d\d MB\/s$/)
  await mbps.click()
  await expect(page.locator('.speed p')).toHaveText(/^\d\d\.\d Mbps$/)
  await page.getByRole('button', { name: 'Set limits for Wi-Fi' }).click()
  await page.getByLabel('Speed limit, in megabits a second').fill('40')
  await page.keyboard.press('Enter')
  await settle(page)
  await expect(page.getByText('limited to 40 Mbps')).toBeVisible()
  await page.reload()
  await settle(page)
  await expect(mbps).toHaveAttribute('aria-pressed', 'true')
  await expect(page.locator('.speed p')).toHaveText(/Mbps$/)
})

test('settings: the everyday ones first, and notifications can be turned off', async ({ page }) => {
  const errors = await open(page, 'ready')
  await page.getByRole('heading', { name: 'Settings' }).click()
  await expect(page).toHaveScreenshot('settings-open-light.png', { fullPage: true })
  const notifications = page.getByRole('switch', { name: 'Notifications' })
  await expect(notifications).toBeChecked()
  await notifications.click()
  await settle(page)
  await expect(notifications).not.toBeChecked()
  expect(errors).toEqual([])
})

test('every control is reached with Tab, named, and shows where the keyboard is', async ({
  page
}) => {
  await open(page, 'advice')
  await page.getByRole('heading', { name: 'Settings' }).click()
  await page.getByText('Other adapters').click()
  // From the top: a click where nothing is sets where Tab starts.
  await page.mouse.click(1, 1)
  const reached: string[] = []
  for (let stop = 0; stop < 70; stop++) {
    await page.keyboard.press('Tab')
    const focused = page.locator(':focus')
    if ((await focused.count()) === 0) break
    const name = await page.evaluate(`(() => {
      const element = document.activeElement
      const style = getComputedStyle(element)
      const ring = style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) >= 2
      const named = element.getAttribute('aria-label') ?? element.textContent.trim()
      return (ring ? '' : 'NO RING ') + (named || 'NO NAME')
    })()`)
    if (reached.includes(name as string)) break
    reached.push(name as string)
  }
  expect(reached.filter((name) => /NO RING|NO NAME/.test(name))).toEqual([])
  for (const control of [
    'Steam Boost',
    'Mbps',
    'Keep it for Steam only',
    'Ethernet and Wi-Fi share one internet line',
    'Details',
    'Set limits for Wi-Fi',
    'Use Phone (USB tethering)',
    'Use NordLynx',
    'Notifications',
    'LAN address',
    'Undo setup',
    'Feedback'
  ]) {
    expect(
      reached.some((name) => name.startsWith(control)),
      `${control} in ${reached}`
    ).toBe(true)
  }
})

test('a switch keeps the keyboard while it works, and things keep their place', async ({
  page
}) => {
  await open(page, 'boosting')
  const phone = page.getByRole('switch', { name: 'Use Phone (USB tethering)' })
  await phone.focus()
  await page.keyboard.press('Space')
  await expect(phone).toHaveAttribute('aria-disabled', 'true')
  await expect(phone).toBeFocused()
  await settle(page)
  await expect(phone).not.toBeChecked()
  await expect(phone).toBeFocused()
  const details = page.getByRole('button', { name: 'Details' })
  await details.focus()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('button', { name: 'Hide' })).toBeFocused()
  await expect(page.getByRole('button', { name: 'Hide' })).toHaveAttribute('aria-expanded', 'true')
  await expect(page.getByText('Steam is pointed here')).toBeVisible()
  await page.keyboard.press('Enter')
  await expect(page.getByText('Steam is pointed here')).toBeHidden()
})

test('a change of where things stand is said once, and the speeds never are', async ({ page }) => {
  await open(page, 'capped', 'light', 30)
  await page.evaluate(`(() => {
    const said = (window.said = [])
    const region = document.querySelector('[role="status"]')
    new MutationObserver(() => region.textContent && said.push(region.textContent)).observe(region, {
      childList: true,
      subtree: true,
      characterData: true
    })
  })()`)
  await settle(page, 30_000)
  expect(await page.evaluate('window.said')).toEqual([
    'Downloading. Steam is downloading over 1 connection.'
  ])
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Steam Boost')
  await expect(page.getByRole('switch', { name: 'Steam Boost' })).toBeChecked()
})

test('in high contrast, switches, bars and marks still show', async ({ page }) => {
  await page.setViewportSize({ width: 480, height: 1250 })
  await page.emulateMedia({ forcedColors: 'active' })
  await open(page, 'boosting')
  await page.getByRole('heading', { name: 'Settings' }).click()
  await expect(page).toHaveScreenshot('boosting-high-contrast.png')
})

test('one piece of advice is open at a time, and one put away stays away', async ({ page }) => {
  await open(page, 'advice')
  const first = page.getByRole('button', { name: 'Everything on this PC is using' })
  const shared = page.getByRole('button', { name: 'Ethernet and Wi-Fi share one internet line' })
  await expect(first).toHaveAttribute('aria-expanded', 'true')
  await shared.click()
  await expect(first).toHaveAttribute('aria-expanded', 'false')
  await expect(page.getByText('They go through the same router')).toBeVisible()
  await page.getByRole('button', { name: "Don't show this again" }).click()
  await settle(page)
  await expect(shared).toHaveCount(0)
  await expect(first).toHaveAttribute('aria-expanded', 'true')
})

test('a phone without a cap: the advice opens its limits, and goes once it has one', async ({
  page
}) => {
  await open(page, 'advice')
  await page.getByRole('button', { name: 'has no data cap' }).click()
  await page.getByRole('button', { name: 'Set a monthly cap' }).click()
  await expect(page.getByLabel(MONTHLY)).toBeFocused()
  await page.keyboard.type('50')
  await page.keyboard.press('Enter')
  await settle(page)
  await expect(page.getByText('of 50 GB this month')).toBeVisible()
  await expect(page.getByRole('button', { name: 'has no data cap' })).toHaveCount(0)
})

test('a fix says it waits for Windows, then what to do next', async ({ page }) => {
  await open(page, 'drops-wifi')
  await page.getByRole('button', { name: 'Keep both connections' }).click()
  await expect(page.getByRole('button', { name: 'Waiting for Windows' })).toBeVisible()
  await settle(page)
  const card = page.locator('.advice')
  await expect(card.getByText('Windows will keep both connections')).toBeVisible()
  await expect(card.getByText(/^Restart Windows for that to count\./)).toBeVisible()
})

test('a fix that fails says why where it was asked for, and can be tried again', async ({
  page
}) => {
  await open(page, 'drops-wifi&fix=fail')
  await page.getByRole('button', { name: 'Keep both connections' }).click()
  await settle(page)
  await expect(page.locator('.advice').getByRole('alert')).toContainText("wasn't changed")
  await expect(page.getByRole('button', { name: 'Keep both connections' })).toBeEnabled()
})

test("a fix that's called off leaves the advice as it was", async ({ page }) => {
  await open(page, 'drops-wifi&fix=cancel')
  await page.getByRole('button', { name: 'Keep both connections' }).click()
  await settle(page, 6000)
  await expect(page.getByRole('button', { name: 'Keep both connections' })).toBeVisible()
  await expect(page.getByText('Windows will keep both connections')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Keep both connections' })).toBeFocused()
})

test('a change made to Windows can be undone from Settings', async ({ page }) => {
  await open(page, 'drops-wifi')
  await page.getByRole('button', { name: 'Keep both connections' }).click()
  await settle(page)
  await page.locator('details.settings summary').click()
  const change = page.locator('.windows-changes li')
  await expect(change).toHaveText(/Windows keeps both connections/)
  await expect(page.locator('details.settings')).toHaveScreenshot('windows-changes-light.png')
  await change.getByRole('button', { name: 'Undo: Windows keeps both connections' }).click()
  await expect(change.getByRole('button', { name: /Undo/ })).toHaveText('Undoing…')
  await settle(page)
  await expect(page.locator('.windows-changes')).toHaveCount(0)
})
