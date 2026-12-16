// npm run site:demo: builds the website's live demo into docs/demo/: the app's real window (the
// renderer, built from src/renderer) running on made-up data (test/ui/mock.js, the same stand-in
// for the app that `npm run ui` uses). Nothing in docs/demo/ is written by hand, so it follows the
// window: run this after a change to src/renderer or test/ui/mock.js, and commit what it writes.
import { build } from 'esbuild'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { appTargets, root } from './build.mjs'

const demo = resolve(root, 'docs/demo')
const scratch = mkdtempSync(join(tmpdir(), 'steam-boost-demo-'))

const { renderer } = appTargets(false)
await build({ ...renderer, outfile: join(scratch, 'index.js') })

rmSync(demo, { recursive: true, force: true })
mkdirSync(demo, { recursive: true })
cpSync(join(scratch, 'index.js'), join(demo, 'app.js'))
// The window's stylesheet names Archivo as fonts/archivo-latin.woff2; the website has it already,
// one folder up, so the demo uses that copy rather than shipping another.
const css = readFileSync(join(scratch, 'index.css'), 'utf8').replace(
  /url\(\s*["']?(?:\.\/)?fonts\/archivo-latin\.woff2["']?\s*\)/g,
  'url(../fonts/archivo-latin.woff2)'
)
writeFileSync(join(demo, 'app.css'), css)

// The mock, as it is, with the console quiet: the window logs the buttons that would open a page.
const mock = readFileSync(resolve(root, 'test/ui/mock.js'), 'utf8')
writeFileSync(join(demo, 'mock.js'), mock.replace(/console\.log\([^)]*\)/g, 'undefined'))

writeFileSync(
  join(demo, 'index.html'),
  `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta
      http-equiv="Content-Security-Policy"
      content="default-src 'none'; script-src 'self'; style-src 'self'; img-src data:; font-src 'self'; base-uri 'none'; form-action 'none'"
    />
    <meta name="robots" content="noindex" />
    <title>Steam Boost's window, on made-up data</title>
    <link rel="icon" href="data:," />
    <link rel="stylesheet" href="app.css" />
    <script src="mock.js"></script>
    <script defer src="app.js"></script>
  </head>
  <body>
    <div id="root"></div>
  </body>
</html>
`
)
rmSync(scratch, { recursive: true, force: true })
console.log('Wrote docs/demo/.')
