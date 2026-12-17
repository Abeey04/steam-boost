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
  'not-using'
]

/** Opens the window in `scenario`, a minute of made-up downloading in, and checks it neither
 * errs nor gets wider than its window. */
async function open(
  page: Page,
  scenario: string,
  scheme: 'light' | 'dark' = 'light'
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
  await page.clock.runFor(60_000)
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

test('the other adapters open from their fold, and a daily cap is set in its row', async ({
  page
}) => {
  const errors = await open(page, 'boosting', 'light')
  await page.getByText('Other adapters').click()
  await page.getByRole('button', { name: 'Set daily cap' }).nth(1).click()
  await expect(page).toHaveScreenshot('connections-open-light.png', { fullPage: true })
  expect(errors).toEqual([])
})

/** The made-up app takes a moment over what it's asked: lets that pass. */
const settle = (page: Page, ms = 2000): Promise<void> => page.clock.runFor(ms)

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

test('a phone without a cap: the advice opens its editor', async ({ page }) => {
  await open(page, 'advice')
  await page.getByRole('button', { name: 'has no data cap' }).click()
  await page.getByRole('button', { name: 'Set a monthly cap' }).click()
  await expect(page.getByLabel('Daily cap')).toBeFocused()
})

test('a fix says it waits for Windows, then what to do next', async ({ page }) => {
  await open(page, 'drops-wifi')
  await page.getByRole('button', { name: 'Keep both connections' }).click()
  await expect(page.getByRole('button', { name: 'Waiting for Windows' })).toBeVisible()
  await settle(page)
  await expect(page.getByText('Windows will keep both connections')).toBeVisible()
  await expect(page.getByText('Restart Windows for that to count.')).toBeVisible()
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
})
