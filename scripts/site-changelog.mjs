// npm run site:changelog: writes docs/changelog/index.html from CHANGELOG.md, so the website's changelog page can't drift
// from the file the releases are written in. Run it when CHANGELOG.md changes (before tagging a
// release, once its tag is pushed, since each version links to its release) and commit the result. The page's header, footer and head follow the site's other
// pages (docs/troubleshooting/index.html); change the template below if those change.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { format, resolveConfig } from 'prettier'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const REPO = 'https://github.com/Abeey04/steam-boost'

const escape = (text) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/** The inline Markdown the changelog uses: `code`, **bold** and [links](https://...). */
function inline(text) {
  const parts = []
  const stash = (html) => `\u0000${parts.push(html) - 1}\u0000`
  let out = escape(text)
    .replace(/`([^`]+)`/g, (_, code) => stash(`<code>${code}</code>`))
    .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, (_, label, url) =>
      stash(`<a href="${url}">${label}</a>`)
    )
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
  out = out.replace(/\u0000(\d+)\u0000/g, (_, i) => parts[Number(i)])
  return out
}

/** CHANGELOG.md as releases: a version, a summary paragraph, and a list of changes. */
function parse(markdown) {
  const releases = []
  let release = null
  let block = null
  const close = () => {
    if (release && block) release.blocks.push(block)
    block = null
  }
  for (const line of markdown.split(/\r?\n/)) {
    const heading = /^##\s+(\S+)\s*$/.exec(line)
    if (heading) {
      close()
      release = { version: heading[1], blocks: [] }
      releases.push(release)
    } else if (!release) {
      continue
    } else if (/^-\s+/.test(line)) {
      if (block?.kind !== 'list') {
        close()
        block = { kind: 'list', items: [] }
      }
      block.items.push(line.replace(/^-\s+/, ''))
    } else if (/^\s+\S/.test(line) && block?.kind === 'list') {
      block.items[block.items.length - 1] += ` ${line.trim()}`
    } else if (line.trim() === '') {
      if (block?.kind === 'paragraph') close()
    } else {
      if (block?.kind !== 'paragraph') {
        close()
        block = { kind: 'paragraph', text: '' }
      }
      block.text += `${block.text ? ' ' : ''}${line.trim()}`
    }
  }
  close()
  return releases
}

function body(releases) {
  return releases
    .map((release) => {
      const id = `v${release.version.replace(/\./g, '-')}`
      const parts = release.blocks.map((block) =>
        block.kind === 'paragraph'
          ? `<p>${inline(block.text)}</p>`
          : `<ul>\n${block.items.map((item) => `<li>${inline(item)}</li>`).join('\n')}\n</ul>`
      )
      return `<section class="release" aria-labelledby="${id}">
<h2 id="${id}">${escape(release.version)}</h2>
${parts.join('\n')}
<p><a href="${REPO}/releases/tag/v${escape(release.version)}">Release ${escape(release.version)} on GitHub</a></p>
</section>`
    })
    .join('\n')
}

const releases = parse(readFileSync(resolve(root, 'CHANGELOG.md'), 'utf8'))
if (releases.length === 0) throw new Error('No "## version" headings found in CHANGELOG.md.')

const TEMPLATE = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta
      http-equiv="Content-Security-Policy"
      content="default-src 'none'; style-src 'self'; img-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'"
    />
    <title>Steam Boost changelog: every version and what changed</title>
    <meta name="description" content="What changed in each version of Steam Boost, from the project&#x27;s CHANGELOG.md: new features, fixes and the reasons for them." />
    <link rel="canonical" href="https://abeey04.github.io/steam-boost/changelog/" />
    <link rel="icon" href="../favicon.svg" type="image/svg+xml" />
    <link rel="apple-touch-icon" href="../assets/apple-touch-icon.png" />
    <meta property="og:type" content="website" />
    <meta property="og:site_name" content="Steam Boost" />
    <meta property="og:url" content="https://abeey04.github.io/steam-boost/changelog/" />
    <meta property="og:title" content="Steam Boost changelog: every version and what changed" />
    <meta property="og:description" content="What changed in each version of Steam Boost, from the project&#x27;s CHANGELOG.md: new features, fixes and the reasons for them." />
    <meta property="og:image" content="https://abeey04.github.io/steam-boost/assets/og.png?v=2" />
    <meta property="og:image:width" content="1200" />
    <meta property="og:image:height" content="630" />
    <meta property="og:image:alt" content="Steam Boost's window downloading over Wi-Fi and a phone at 8.4 MB/s together, beside the words: Every connection you have, on one Steam download." />
    <meta name="twitter:card" content="summary_large_image" />
    <meta name="theme-color" content="#f6f7f9" media="(prefers-color-scheme: light)" />
    <meta name="theme-color" content="#0b0d11" media="(prefers-color-scheme: dark)" />
    <link rel="preload" href="../fonts/archivo-latin.woff2" as="font" type="font/woff2" crossorigin />
    <link rel="stylesheet" href="../theme.css" />
    <link rel="stylesheet" href="../styles.css" />
    <script type="application/ld+json">
      {
        "@context": "https://schema.org",
        "@type": "BreadcrumbList",
        "itemListElement": [
          { "@type": "ListItem", "position": 1, "name": "Steam Boost", "item": "https://abeey04.github.io/steam-boost/" },
          { "@type": "ListItem", "position": 2, "name": "Changelog", "item": "https://abeey04.github.io/steam-boost/changelog/" }
        ]
      }
    </script>
  </head>
  <body>
    <a class="skip" href="#main">Skip to content</a>

    <header class="site-header">
      <div class="container header-row">
        <a class="brand" href="../" aria-label="Steam Boost, home">
          <img src="../favicon.svg" width="28" height="28" alt="" />
          <span>Steam Boost</span>
        </a>
        <nav class="nav" aria-label="Pages">
          <a href="../how-it-works/">How it works</a>
          <a href="../troubleshooting/">Troubleshooting</a>
          <a href="../changelog/" aria-current="page">Changelog</a>
          <a href="https://github.com/Abeey04/steam-boost">GitHub</a>
        </nav>
        <a class="btn btn-small btn-primary header-cta" href="../#download">Download</a>
      </div>
    </header>

    <main id="main">
      <div class="container page-head">
        <p class="eyebrow">Changelog</p>
        <h1>What changed, version by version.</h1>
        <p class="lede">Each release, newest first. The same text is in CHANGELOG.md in the source, and each version links to its release on GitHub, with the installers and their checksums.</p>
        <svg class="rule" viewBox="0 0 640 36" preserveAspectRatio="none" aria-hidden="true">
          <path class="r-wifi" d="M0 6 H150 C230 6 230 18 310 18 H640" />
          <path class="r-eth" d="M0 18 H310" />
          <path class="r-phone" d="M0 30 H150 C230 30 230 18 310 18" />
          <path class="r-steam" d="M310 18 H640" />
        </svg>
      </div>
      <div class="container doc doc-single">
        <div class="prose">
%%BODY%%
        </div>
      </div>
    </main>

    <footer class="site-footer">
      <div class="container footer-grid">
        <div class="footer-brand">
          <a class="brand" href="../">
            <img src="../favicon.svg" width="24" height="24" alt="" />
            <span>Steam Boost</span>
          </a>
          <p>
            Free software under the MIT License, built on networking code from
            <a href="https://github.com/anmolkapil/plexo">Plexo</a> by Anmol Kapil.
          </p>
        </div>
        <nav class="footer-pages" aria-label="Pages">
          <a href="../how-it-works/">How it works</a>
          <a href="../troubleshooting/">Troubleshooting</a>
          <a href="../changelog/">Changelog</a>
          <a href="../steam-deck/">Steam Deck and Linux</a>
        </nav>
        <nav class="footer-links" aria-label="Project">
          <a href="https://github.com/Abeey04/steam-boost">Source on GitHub</a>
          <a href="https://github.com/Abeey04/steam-boost/releases">Releases</a>
          <a href="https://github.com/Abeey04/steam-boost/issues">Report a problem</a>
          <a href="https://github.com/Abeey04/steam-boost/blob/main/LICENSE">License</a>
        </nav>
        <p class="footer-legal">
          Steam Boost isn't affiliated with Valve Corporation. Steam and the Steam logo are
          trademarks of Valve Corporation.
        </p>
      </div>
    </footer>
  </body>
</html>
`

mkdirSync(resolve(root, 'docs/changelog'), { recursive: true })
// Formatted as Prettier has the rest of the project, so the checks take it as it is.
const target = resolve(root, 'docs/changelog/index.html')
const html = TEMPLATE.replace('%%BODY%%', body(releases))
writeFileSync(target, await format(html, { ...(await resolveConfig(target)), filepath: target }))
console.log(
  `Wrote docs/changelog/index.html: ${releases.length} releases, newest ${releases[0].version}.`
)
