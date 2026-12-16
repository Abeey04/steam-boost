// A stand-in for the few GitHub endpoints electron-updater's GitHub provider reads, served from
// folders on disk. The app under test keeps its real provider: only app-update.yml's `host` and
// `protocol` point it here (the provider builds every URL from them; see GitHubProvider.js and
// builder-util-runtime's githubUrl). What it asks for, in order:
//
//   /<owner>/<repo>/releases.atom                       the release feed: the newest tag
//   /api/v3/repos/<owner>/<repo>/releases/latest        the tag again (GitHub Enterprise's path,
//                                                       which any host but github.com gets)
//   /<owner>/<repo>/releases/download/<tag>/latest.yml  and then the installer and its blockmap
//
// The old version's blockmap is fetched from the old tag's folder, as on GitHub. Range requests
// (the updater's differential download) are answered, one range at a time as GitHub's are.
import { createReadStream, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { basename, join } from 'node:path'

export async function startFeed({ owner, repo, tags, port = 0 }) {
  // tags: { 'v0.2.3': '<folder with the new release's files>', 'v0.2.2': '<folder with the old>' }
  const [newest] = Object.keys(tags)
  const requests = []
  let origin = ''
  const base = `/${owner}/${repo}/releases`

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://feed')
    const entry = {
      method: req.method,
      path: url.pathname,
      range: req.headers.range ?? '',
      status: 0,
      bytes: 0
    }
    requests.push(entry)
    const finish = (status, type, body) => {
      entry.status = status
      entry.bytes = Buffer.byteLength(body)
      res.writeHead(status, { 'content-type': type, 'content-length': entry.bytes })
      res.end(body)
    }

    if (url.pathname === `${base}.atom`) {
      const href = `${origin}${base}/tag/${newest}`
      return finish(
        200,
        'application/atom+xml',
        `<?xml version="1.0" encoding="UTF-8"?>\n<feed xmlns="http://www.w3.org/2005/Atom">` +
          `<entry><id>tag:github.com,2008:Repository/1/${newest}</id>` +
          `<link rel="alternate" type="text/html" href="${href}"/>` +
          `<title>Steam Boost ${newest.slice(1)}</title><content type="html">Smoke test feed</content></entry></feed>`
      )
    }
    if (url.pathname === `/api/v3/repos/${owner}/${repo}/releases/latest`) {
      return finish(200, 'application/json', JSON.stringify({ tag_name: newest }))
    }
    const prefix = `${base}/download/`
    if (url.pathname.startsWith(prefix)) {
      const [tag, name, ...rest] = decodeURIComponent(url.pathname.slice(prefix.length)).split('/')
      const folder = tags[tag]
      if (folder && name && rest.length === 0 && basename(name) === name) {
        return sendFile(join(folder, name), req, res, entry)
      }
    }
    finish(404, 'text/plain', `Not here: ${url.pathname}`)
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', resolve)
  })
  origin = `http://127.0.0.1:${server.address().port}`
  return {
    host: `127.0.0.1:${server.address().port}`,
    requests,
    close: () =>
      new Promise((resolve) => server.close(resolve)).then(() => server.closeAllConnections?.())
  }
}

function sendFile(path, req, res, entry) {
  let size
  try {
    size = statSync(path).size
  } catch {
    entry.status = 404
    res.writeHead(404).end('No such file')
    return
  }
  let start = 0
  let end = size - 1
  let status = 200
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '')
  if (range && (range[1] || range[2])) {
    // "bytes=-500" is the last 500; "bytes=500-" runs to the end.
    start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]))
    end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1
    if (start > end || start >= size) {
      entry.status = 416
      res.writeHead(416, { 'content-range': `bytes */${size}` }).end()
      return
    }
    status = 206
  }
  entry.status = status
  const headers = {
    'content-type': 'application/octet-stream',
    'content-length': end - start + 1,
    'accept-ranges': 'bytes'
  }
  if (status === 206) headers['content-range'] = `bytes ${start}-${end}/${size}`
  res.writeHead(status, headers)
  if (req.method === 'HEAD') return res.end()
  const stream = createReadStream(path, { start, end })
  stream.on('data', (chunk) => (entry.bytes += chunk.length))
  stream.on('error', () => res.destroy())
  stream.pipe(res)
}
