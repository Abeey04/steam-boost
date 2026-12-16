import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runCommand } from '../src/main/network/commands'
import { listActiveInterfaces } from '../src/main/network/interfaces'
import {
  keepBothConnections,
  keepsOneConnection,
  parseMetrics,
  putBehindOthers
} from '../src/main/network/windowsPolicy'
import { editHostsElevated } from '../src/main/steam/elevatedHosts'
import { readEntry, readHostsFile } from '../src/main/steam/hostsFile'

// The changes that need an administrator, made for real, then taken back. Only on GitHub's own
// Windows machines: each is thrown away after its run, and says yes without a prompt.

const hosted =
  process.platform === 'win32' &&
  process.env['GITHUB_ACTIONS'] === 'true' &&
  process.env['RUNNER_ENVIRONMENT'] === 'github-hosted'
const skip = !hosted && "it changes Windows' own settings, so only on GitHub's machines"

test("Windows' policy is changed to keep both connections, and back", { skip }, async () => {
  assert.equal(await keepsOneConnection(), true, 'a fresh Windows keeps one')
  await keepBothConnections(true)
  assert.equal(await keepsOneConnection(), false)
  // Again changes nothing, and is no error.
  await keepBothConnections(true)
  await keepBothConnections(false)
  assert.equal(await keepsOneConnection(), true)
  await keepBothConnections(false)
})

test('a connection is put behind the others, and back', { skip }, async () => {
  const [network] = (await listActiveInterfaces()).filter((info) => info.index)
  assert.ok(network?.index, 'the machine has a connection with a number')
  const { index } = network
  const metric = async (): Promise<number | undefined> =>
    parseMetrics(await runCommand('netsh', ['interface', 'ipv4', 'show', 'interfaces'])).get(index)
  const before = await metric()
  assert.ok(before !== undefined && before < 500, `its metric was ${before}`)
  await putBehindOthers(index, true)
  assert.equal(await metric(), 500)
  await putBehindOthers(index, false)
  assert.equal(await metric(), before)
})

test(
  "Steam Boost's line goes into the real hosts file, and comes out again",
  { skip },
  async () => {
    const before = await readHostsFile()
    assert.equal(readEntry(before), null)
    await editHostsElevated('127.0.0.1')
    assert.equal(readEntry(await readHostsFile()), '127.0.0.1')
    await editHostsElevated(null)
    assert.equal((await readHostsFile()).trimEnd(), before.trimEnd())
  }
)
