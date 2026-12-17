import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

// How this folder asks the OS things: a small program, run hidden, its output read whole. Passed in
// wherever it's used, so the tests hand over what a real PC printed instead.

const execFileAsync = promisify(execFile)
const TIMEOUT_MS = 5000

/** Runs a program and gives what it printed. Rejects when it can't be run or exits with an error. */
export type CommandRunner = (file: string, args: string[]) => Promise<string>

export const runCommand: CommandRunner = async (file, args) => {
  const { stdout } = await execFileAsync(file, args, {
    windowsHide: true,
    timeout: TIMEOUT_MS,
    encoding: 'utf8'
  })
  return stdout
}
