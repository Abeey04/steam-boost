// Why a connection isn't being read just now: Steam's side of it is full, or its network's speed
// limit says to wait. Both can be so at once, and whichever ends first mustn't undo the other, so
// reading goes on only when the last reason has gone.

export class Hold {
  private reasons = 0

  constructor(
    private readonly pause: () => void,
    private readonly resume: () => void
  ) {}

  /** Stops reading for one more reason. Call what it returns once that reason has gone. */
  add(): () => void {
    if (this.reasons++ === 0) this.pause()
    let gone = false
    return () => {
      if (gone) return
      gone = true
      if (--this.reasons === 0) this.resume()
    }
  }
}
