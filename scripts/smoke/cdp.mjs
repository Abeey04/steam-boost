// A small Chrome DevTools Protocol client, for looking at the installed app's window. Electron is
// Chromium, and --remote-debugging-port is a Chromium switch that the app's fuses (see
// electron-builder.yml) don't touch: they close Node's --inspect, not this. Node 22's own
// WebSocket is all it needs.

export async function listPages(port) {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`)
  const targets = await response.json()
  return targets.filter((target) => target.type === 'page')
}

export class Cdp {
  #socket
  #nextId = 1
  #pending = new Map()
  #listeners = []

  static async connect(url) {
    const cdp = new Cdp()
    cdp.#socket = new WebSocket(url)
    await new Promise((resolve, reject) => {
      cdp.#socket.addEventListener('open', resolve, { once: true })
      cdp.#socket.addEventListener('error', () => reject(new Error(`Couldn't open ${url}`)), {
        once: true
      })
    })
    cdp.#socket.addEventListener('message', (event) => cdp.#onMessage(String(event.data)))
    cdp.#socket.addEventListener('close', () => {
      for (const { reject } of cdp.#pending.values()) reject(new Error('DevTools closed'))
      cdp.#pending.clear()
    })
    return cdp
  }

  #onMessage(text) {
    const message = JSON.parse(text)
    if (message.id !== undefined) {
      const pending = this.#pending.get(message.id)
      this.#pending.delete(message.id)
      if (!pending) return
      if (message.error) pending.reject(new Error(`${pending.method}: ${message.error.message}`))
      else pending.resolve(message.result)
    } else {
      for (const listener of this.#listeners) listener(message.method, message.params)
    }
  }

  /** Calls `listener(method, params)` for every event from now on. */
  onEvent(listener) {
    this.#listeners.push(listener)
  }

  send(method, params = {}) {
    const id = this.#nextId++
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { method, resolve, reject })
      this.#socket.send(JSON.stringify({ id, method, params }))
    })
  }

  /** Resolves with the params of the next `method` event, or rejects after `ms`. */
  waitForEvent(method, ms) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`No ${method} within ${ms} ms`)), ms)
      this.onEvent((name, params) => {
        if (name !== method) return
        clearTimeout(timer)
        resolve(params)
      })
    })
  }

  /** Runs `expression` in the page (awaiting a promise it returns) and gives back its value. */
  async evaluate(expression) {
    const { result, exceptionDetails } = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true
    })
    if (exceptionDetails) {
      throw new Error(
        `In the page: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`
      )
    }
    return result.value
  }

  close() {
    this.#socket?.close()
  }
}
