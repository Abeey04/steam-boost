// Holds each network to its speed limit (NetworkSettings.limitBytesPerSec). What it carries is owed,
// whichever of its connections brought it, and paid off at the limit's speed as time goes by. A
// connection that has just brought more waits until it's all paid off, which the engine does for it
// (SteamBoostOptions.take), so they take turns and the network as a whole keeps to its limit.

/** How far behind its limit a network may catch up. Timers are late, by 16 ms at a time on Windows,
 * and at 50 MB/s that's most of a megabyte each time, lost if it couldn't be made up for. */
const CATCH_UP_MS = 100

export class SpeedLimits {
  /** What each network still owed, in bytes, when it last brought something; below 0, it's behind. */
  private readonly owed = new Map<string, { at: number; bytes: number }>()

  constructor(private readonly now: () => number = () => performance.now()) {}

  /** Network `id`, held to `limit` bytes a second, brought `bytes`. How many ms the connection that
   * brought them should wait before it reads on: 0 with no limit, or while it's behind. */
  take(id: string, bytes: number, limit: number | undefined): number {
    if (limit === undefined) {
      this.owed.delete(id)
      return 0
    }
    const now = this.now()
    const before = this.owed.get(id) ?? { at: now, bytes: 0 }
    const left = before.bytes - ((now - before.at) / 1000) * limit
    const owed = Math.max(left, (-CATCH_UP_MS / 1000) * limit) + bytes
    this.owed.set(id, { at: now, bytes: owed })
    return owed > 0 ? (owed / limit) * 1000 : 0
  }
}
