import { readJson, writeJson } from './jsonStore'

// What each network has carried for Steam Boost, day by day, so that a daily cap and a monthly one
// (a phone's data plan, say) hold across restarts. A day is the computer's own, from midnight to
// midnight, and a month starts on whichever day the plan does: the days are kept, not a running
// total, so it can start on another day tomorrow and be right at once. Counted as bytes arrive (the
// engine's `take`), chunks fetched twice included, since a phone plan counts those too. And the time
// the boost has saved, all told, which never starts again.
//
// Nothing is ever moved from one day to another. A clock that's wrong for a while (a flat battery
// takes it back years, and a trip by hours) puts what's carried meanwhile on the wrong day, but what
// was counted before is still there once it's right again.

/** Days kept: any month and the one before it, with some to spare. */
const KEEP_DAYS = 70
const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/

type Counts = Map<string, number>

/** The local calendar day of `date`, as YYYY-MM-DD, which sorts as the days do. */
export function dayKey(date: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** The month `date` is in when months start on `startDay`: its first day, and the next one's. In a
 * month too short to have that day, it starts on the last. */
export function monthAround(date: Date, startDay: number): { from: string; before: string } {
  const startIn = (month: number): Date => {
    // The day before the next month's first.
    const days = new Date(date.getFullYear(), month + 1, 0).getDate()
    return new Date(date.getFullYear(), month, Math.min(startDay, days))
  }
  const month = date.getMonth()
  const started = date.getDate() >= startIn(month).getDate() ? month : month - 1
  return { from: dayKey(startIn(started)), before: dayKey(startIn(started + 1)) }
}

/** The bytes by network in `value`, read from a file anyone can edit. */
function readCounts(value: unknown): Counts {
  const entries = value !== null && typeof value === 'object' ? Object.entries(value) : []
  return new Map(
    entries.filter(
      (entry): entry is [string, number] =>
        typeof entry[1] === 'number' && Number.isFinite(entry[1]) && entry[1] > 0
    )
  )
}

export class UsageBook {
  private readonly days = new Map<string, Counts>()
  private saved = 0
  private dirty = false
  /** Today, and the minute it was worked out in (see today()). */
  private day = ''
  private minute = Number.NaN
  /** What a network carried this month on other days than today, by the month's start and its id.
   * That doesn't change until the day does. */
  private readonly otherDays = new Map<string, number>()

  constructor(
    private readonly path: string | null,
    private readonly now: () => Date = () => new Date()
  ) {}

  /** The counts in `path`, and the time saved so far. 0.2.2 wrote `day`, that day's `bytes` and
   * `savedSeconds`, and reads only those: they still hold the latest day, with the others beside
   * them in `days`. */
  static async load(path: string, now?: () => Date): Promise<UsageBook> {
    const book = new UsageBook(path, now)
    const file = (await readJson(path)) as
      { day?: unknown; bytes?: unknown; days?: unknown; savedSeconds?: unknown } | null | undefined
    const days = file?.days !== null && typeof file?.days === 'object' ? file.days : {}
    const latest = typeof file?.day === 'string' ? { [file.day]: file.bytes } : {}
    for (const [day, value] of Object.entries({ ...days, ...latest })) {
      const counts = readCounts(value)
      if (DAY_KEY.test(day) && counts.size > 0) book.days.set(day, counts)
    }
    book.prune()
    const seconds = file?.savedSeconds
    if (typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0) book.saved = seconds
    return book
  }

  /** Counts time the boost saved. */
  addSaved(seconds: number): void {
    if (!(seconds > 0)) return
    this.saved += seconds
    this.dirty = true
  }

  /** All the time the boost has saved on this computer. */
  get savedSeconds(): number {
    return this.saved
  }

  /** Counts `bytes` for network `id`. Returns its total for today. */
  add(id: string, bytes: number): number {
    const day = this.today()
    let counts = this.days.get(day)
    if (!counts) {
      this.days.set(day, (counts = new Map()))
      this.prune()
    }
    const total = (counts.get(id) ?? 0) + bytes
    counts.set(id, total)
    this.dirty = true
    return total
  }

  usedToday(id: string): number {
    return this.days.get(this.today())?.get(id) ?? 0
  }

  /** What network `id` has carried since its month started, on day `monthStartDay` (1 to 31). */
  usedThisMonth(id: string, monthStartDay = 1): number {
    const today = this.today()
    const key = `${monthStartDay} ${id}`
    let others = this.otherDays.get(key)
    if (others === undefined) {
      const { from, before } = monthAround(this.now(), monthStartDay)
      others = 0
      for (const [day, counts] of this.days) {
        // Up to the month's end, not up to today: a clock set back leaves days ahead of it.
        if (day !== today && day >= from && day < before) others += counts.get(id) ?? 0
      }
      this.otherDays.set(key, others)
    }
    return others + this.usedToday(id)
  }

  /** Writes the counts if they changed since the last time. */
  async save(): Promise<void> {
    if (!this.dirty || !this.path) return
    this.dirty = false
    const today = this.today()
    const others = [...this.days].filter(([day]) => day !== today).sort()
    try {
      await writeJson(this.path, {
        day: today,
        bytes: Object.fromEntries(this.days.get(today) ?? []),
        savedSeconds: this.saved,
        ...(others.length > 0
          ? {
              days: Object.fromEntries(
                others.map(([day, counts]) => [day, Object.fromEntries(counts)])
              )
            }
          : {})
      })
    } catch (error) {
      // Still to be written: the next save tries again.
      this.dirty = true
      throw error
    }
  }

  /** Worked out once a minute at most, since it's asked for with every piece of data that arrives:
   * wherever the computer is, its midnight falls on a whole minute. */
  private today(): string {
    const now = this.now()
    const minute = Math.floor(now.getTime() / 60_000)
    if (minute !== this.minute) {
      this.minute = minute
      const day = dayKey(now)
      if (day !== this.day) this.otherDays.clear()
      this.day = day
    }
    return this.day
  }

  /** Forgets the oldest days beyond KEEP_DAYS. By how many there are, not by how long ago they
   * were: that would go by the clock, and a wrong one would have them all thrown away. */
  private prune(): void {
    const today = this.today()
    const oldest = [...this.days.keys()].filter((day) => day !== today).sort()
    for (const day of oldest.slice(0, Math.max(0, this.days.size - KEEP_DAYS))) {
      this.days.delete(day)
    }
  }
}
