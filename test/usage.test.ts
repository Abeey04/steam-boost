import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { dayKey, monthAround, UsageBook } from '../src/main/usage'

// What each network carried, by day: months that start on any day, the file 0.2.2 and this version
// both read, and clocks that jump.

const on = (day: string, time = '12:00:00'): Date => new Date(`${day}T${time}`)

async function withFile(run: (path: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'steam-boost-usage-'))
  try {
    await run(join(dir, 'usage.json'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('a month starts on its day, or on the last day of a month too short to have it', () => {
  const month = (day: string, start: number): string[] => {
    const { from, before } = monthAround(on(day), start)
    return [from, before]
  }
  assert.deepEqual(month('2026-12-17', 1), ['2026-12-01', '2027-01-01'])
  assert.deepEqual(month('2026-12-17', 17), ['2026-12-17', '2027-01-17'], 'it starts today')
  assert.deepEqual(month('2026-12-16', 17), ['2026-11-17', '2026-12-17'], 'its last day')
  assert.deepEqual(month('2027-01-05', 20), ['2026-12-20', '2027-01-20'], 'over the new year')
  assert.deepEqual(month('2027-03-15', 31), ['2027-02-28', '2027-03-31'])
  assert.deepEqual(month('2027-02-28', 31), ['2027-02-28', '2027-03-31'])
  assert.deepEqual(month('2027-02-27', 31), ['2027-01-31', '2027-02-28'])
  assert.deepEqual(month('2028-02-29', 30), ['2028-02-29', '2028-03-30'], 'a leap year')
  assert.deepEqual(month('2026-04-30', 31), ['2026-04-30', '2026-05-31'])
  // Every day is in one month, whichever day months start on, and the next day in the same one or the
  // one after.
  for (let start = 1; start <= 31; start++) {
    for (let day = 1; day <= 800; day++) {
      const { from, before } = monthAround(new Date(2027, 0, day), start)
      const today = dayKey(new Date(2027, 0, day))
      const tomorrow = dayKey(new Date(2027, 0, day + 1))
      assert.ok(from <= today && today < before, `${today} from day ${start}: ${from} to ${before}`)
      const next = monthAround(new Date(2027, 0, day + 1), start).from
      assert.equal(next, tomorrow < before ? from : before, `${tomorrow} from day ${start}`)
    }
  }
})

test("a month's use is the sum of its days, and right at once when it starts on another day", () => {
  let now = on('2026-11-20')
  const book = new UsageBook(null, () => now)
  book.add('phone', 100)
  now = on('2026-12-01')
  book.add('phone', 20)
  book.add('wifi', 7)
  now = on('2026-12-17')
  assert.equal(book.usedThisMonth('phone', 1), 20)
  assert.equal(book.add('phone', 3), 3)
  book.add('phone', 1)
  assert.equal(book.usedToday('phone'), 4)
  assert.equal(book.usedThisMonth('phone', 1), 24, 'what comes in today counts too')
  assert.equal(book.usedThisMonth('phone', 20), 124, 'from 20 November')
  assert.equal(book.usedThisMonth('phone', 2), 4)
  assert.equal(book.usedThisMonth('wifi', 1), 7)
  assert.equal(book.usedThisMonth('never seen', 1), 0)
  // The month goes over at midnight, as the day does.
  now = on('2026-12-19', '23:59:59')
  assert.equal(book.usedThisMonth('phone', 20), 124)
  now = on('2026-12-20', '00:00:00')
  assert.equal(book.usedThisMonth('phone', 20), 0)
  assert.equal(book.usedThisMonth('phone', 1), 24)
})

test('days survive a restart, and 0.2.2 can still read the file', async () => {
  await withFile(async (path) => {
    let now = on('2026-12-16')
    const book = new UsageBook(path, () => now)
    book.add('phone', 500)
    book.addSaved(60)
    now = on('2026-12-17')
    book.add('phone', 30)
    book.add('wifi', 9)
    await book.save()
    // What 0.2.2 reads: `day`, that day's `bytes`, and `savedSeconds`.
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), {
      day: '2026-12-17',
      bytes: { phone: 30, wifi: 9 },
      savedSeconds: 60,
      days: { '2026-12-16': { phone: 500 } }
    })
    const again = await UsageBook.load(path, () => now)
    assert.equal(again.usedToday('phone'), 30)
    assert.equal(again.usedThisMonth('phone', 1), 530)
    assert.equal(again.savedSeconds, 60)
    // Opened again the next week: what was today then is one of the days.
    now = on('2026-12-24')
    const later = await UsageBook.load(path, () => now)
    assert.equal(later.usedToday('phone'), 0)
    assert.equal(later.usedThisMonth('phone', 1), 530)
    assert.equal(later.usedThisMonth('phone', 17), 30)
  })
})

test("0.2.2's file is read: today's use and the time saved, or that day's when it's older", async () => {
  await withFile(async (path) => {
    const old = { day: '2026-12-16', bytes: { phone: 500, 'Wi-Fi': 7 }, savedSeconds: 4321.5 }
    writeFileSync(path, JSON.stringify(old))
    const same = await UsageBook.load(path, () => on('2026-12-16', '18:00:00'))
    assert.equal(same.usedToday('phone'), 500)
    assert.equal(same.savedSeconds, 4321.5)
    const next = await UsageBook.load(path, () => on('2026-12-17'))
    assert.equal(next.usedToday('phone'), 0)
    assert.equal(next.usedThisMonth('phone', 1), 500)
  })
})

test('a file with nonsense in it gives what makes sense', async () => {
  await withFile(async (path) => {
    const load = async (text: string): Promise<UsageBook> => {
      writeFileSync(path, text)
      return UsageBook.load(path, () => on('2026-12-17'))
    }
    for (const text of ['', '{', 'null', '[]', '3', '{"day":5,"bytes":[],"days":null}']) {
      const book = await load(text)
      assert.equal(book.usedThisMonth('phone', 1), 0, text)
      assert.equal(book.savedSeconds, 0, text)
    }
    const book = await load(
      JSON.stringify({
        day: '2026-12-17',
        bytes: { phone: 'lots', wifi: 5, cable: -3 },
        savedSeconds: 'ages',
        // The same day twice isn't counted twice.
        days: { '2026-12-17': { wifi: 5 }, '2026-12-02': { phone: 2 }, yesterday: { phone: 900 } }
      })
    )
    assert.equal(book.usedThisMonth('phone', 1), 2)
    assert.equal(book.usedThisMonth('wifi', 1), 5)
    assert.equal(book.usedThisMonth('cable', 1), 0)
  })
})

test('a clock set back or forward loses nothing and counts nothing twice', async () => {
  await withFile(async (path) => {
    let now = on('2026-12-16')
    let book = new UsageBook(path, () => now)
    const restart = async (): Promise<void> => {
      await book.save()
      book = await UsageBook.load(path, () => now)
    }
    book.add('phone', 100)
    now = on('2026-12-17', '00:30:00')
    book.add('phone', 10)

    // A flight west: half an hour into the 17th it's the 16th again.
    now = on('2026-12-16', '21:30:00')
    assert.equal(book.usedToday('phone'), 100)
    assert.equal(book.add('phone', 5), 105)
    assert.equal(book.usedThisMonth('phone', 1), 115, 'with the day ahead of the clock')
    await restart()
    now = on('2026-12-17', '00:00:01')
    assert.equal(book.usedToday('phone'), 10, 'the 17th goes on from where it was')

    // A flat battery: 2015, until the clock is set by the internet's.
    now = on('2015-01-01', '00:00:10')
    assert.equal(book.usedThisMonth('phone', 1), 0)
    book.add('phone', 1)
    assert.equal(book.usedToday('phone'), 1)
    await restart()
    now = on('2026-12-17')
    assert.equal(book.usedThisMonth('phone', 1), 115)

    // And one set years ahead by mistake, then put right.
    now = on('2036-06-06')
    book.add('phone', 2)
    await restart()
    now = on('2026-12-17', '13:00:00')
    book.add('phone', 1)
    assert.equal(book.usedToday('phone'), 11)
    assert.equal(book.usedThisMonth('phone', 1), 116)
  })
})

test('the last 70 days are kept, whatever the clock says', async () => {
  await withFile(async (path) => {
    let now = new Date()
    const book = new UsageBook(path, () => now)
    for (let day = 1; day <= 100; day++) {
      now = new Date(2026, 0, day, 12)
      book.add('phone', 1)
    }
    await book.save()
    const { days } = JSON.parse(readFileSync(path, 'utf8')) as { days: object }
    assert.equal(Object.keys(days).length, 69, 'and today')
    assert.equal(Object.keys(days)[0], dayKey(new Date(2026, 0, 31)))
    assert.equal(book.usedThisMonth('phone', 15), 27, 'from 15 March to 10 April')
    // A clock years behind: that day is kept while it's today, and takes none of the others along.
    now = on('2015-01-01')
    assert.equal(book.add('phone', 5), 5)
    assert.equal(book.add('phone', 5), 10)
    now = new Date(2026, 0, 100, 13)
    assert.equal(book.usedThisMonth('phone', 15), 27)
  })
})

test('counts that could not be written are written the next time', async () => {
  await withFile(async (path) => {
    const book = new UsageBook(path, () => on('2026-12-17'))
    book.add('phone', 5)
    // A folder where the file goes: it can't be written.
    mkdirSync(path)
    await assert.rejects(book.save())
    rmdirSync(path)
    await book.save()
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).bytes, { phone: 5 })
  })
})
