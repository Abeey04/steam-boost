import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  dayMonth,
  formatShare,
  formatSize,
  nextMonthStart,
  niceTop,
  ordinal,
  parseSize,
  parseSpeed,
  sizeAmount,
  speedAmount
} from '../src/renderer/format'

// What the window reads from its fields, and says in words. What it shows is tested in test/ui.

const MB = 1024 ** 2
const GB = 1024 ** 3

test('a cap is read in GB, or in the unit typed after it', () => {
  const read: Array<[string, number | null]> = [
    ['2', 2 * GB],
    [' 0.5 ', GB / 2],
    ['0,5', GB / 2],
    ['.5', GB / 2],
    ['1,000', 1000 * GB],
    ['1 000', 1000 * GB],
    ['500 MB', 500 * MB],
    ['500mb', 500 * MB],
    ['20 gb', 20 * GB],
    ['1.5 TB', 1536 * GB],
    ['0', 0],
    ['', null],
    ['two', null],
    ['GB', null],
    ['-2', null],
    ['2..5', null],
    ['1e3', null]
  ]
  for (const [text, bytes] of read) assert.equal(parseSize(text), bytes, JSON.stringify(text))
})

test('a speed limit is read in the unit shown, or in the one typed after it', () => {
  assert.equal(parseSpeed('5', 'MB/s'), 5 * MB)
  assert.equal(parseSpeed('40', 'Mbps'), 5_000_000)
  assert.equal(parseSpeed('40 Mbps', 'MB/s'), 5_000_000)
  assert.equal(parseSpeed('5 MB/s', 'Mbps'), 5 * MB)
  assert.equal(parseSpeed('fast', 'MB/s'), null)
})

test('a field shows what was typed into it, without zeros added', () => {
  for (const text of ['2', '0.5', '50', '31.25', '1000']) {
    assert.equal(sizeAmount(parseSize(text)), text)
    assert.equal(speedAmount(parseSpeed(text, 'MB/s'), 'MB/s'), text)
  }
  for (const text of ['40', '2.5', '1000']) {
    assert.equal(speedAmount(parseSpeed(text, 'Mbps'), 'Mbps'), text)
  }
  assert.equal(sizeAmount(null), '')
  assert.equal(speedAmount(null, 'Mbps'), '')
  assert.equal(formatSize(50 * GB), '50 GB')
  assert.equal(formatSize(2.5 * GB), '2.50 GB')
  assert.equal(formatSize(500 * MB), '500 MB')
})

test('the chart has a round top, a little above the fastest second, in either unit', () => {
  const tops = (unit: 'MB/s' | 'Mbps', ...speeds: number[]): string[] =>
    speeds.map((speed) => speedAmount(niceTop(parseSpeed(String(speed), unit)!, unit), unit))
  assert.deepEqual(tops('MB/s', 0, 0.4, 2.4, 9.4, 9.8, 178, 960), [
    '1',
    '1',
    '3',
    '10',
    '12',
    '200',
    '1200'
  ])
  assert.deepEqual(tops('Mbps', 0, 4, 78, 940), ['10', '10', '100', '1000'])
})

test("a share that rounds to nothing isn't shown as none", () => {
  assert.deepEqual([0.748, 0.006, 0.002, 1].map(formatShare), ['75%', '1%', '<1%', '100%'])
})

test('a month starts again on its day, or on the last of a month too short to have it', () => {
  const next = (day: number, ...now: [number, number, number, number?]): string => {
    const date = nextMonthStart(day, new Date(...now))
    return `${dayMonth(date)} ${date.getFullYear()}`
  }
  assert.equal(next(1, 2026, 11, 17, 12), '1 January 2027')
  assert.equal(next(1, 2026, 11, 1), '1 January 2027')
  assert.equal(next(15, 2026, 9, 14, 23), '15 October 2026')
  assert.equal(next(15, 2026, 9, 15), '15 November 2026')
  assert.equal(next(31, 2027, 1, 10), '28 February 2027')
  assert.equal(next(31, 2027, 1, 28), '31 March 2027')
  assert.equal(next(30, 2028, 0, 31), '29 February 2028')
})

test('days are said as people say them', () => {
  assert.deepEqual([1, 2, 3, 4, 11, 12, 13, 21, 22, 23, 30, 31].map(ordinal), [
    '1st',
    '2nd',
    '3rd',
    '4th',
    '11th',
    '12th',
    '13th',
    '21st',
    '22nd',
    '23rd',
    '30th',
    '31st'
  ])
})
