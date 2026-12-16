import { spawn } from 'child_process'
import { createHash } from 'crypto'
import { existsSync, readFileSync, writeFileSync } from 'fs'
import { extname } from 'path'

/**
 * The "Run local program" button step: start a program on this computer
 * (an AutoHotkey script, another macro tool, a batch file), usually wait for
 * it to finish, then carry on with the button.
 *
 * Buttons travel: through cloud sync, exported files and shared button sets.
 * A step that runs a program here must not run anything the person at this
 * computer has not agreed to, so each distinct command needs approving once
 * per computer. The approval is keyed on the command *as written in the
 * button* (program and arguments, before {{variables}} are filled in), so
 * editing the command on any computer asks again.
 */

/** Splits an argument string the way a person reads it: spaces, "quotes". */
export function splitArgs(input: string): string[] {
  const args: string[] = []
  let current = ''
  let inQuotes = false
  let started = false

  for (const char of input) {
    if (char === '"') {
      inQuotes = !inQuotes
      started = true
    } else if (/\s/.test(char) && !inQuotes) {
      if (started) args.push(current)
      current = ''
      started = false
    } else {
      current += char
      started = true
    }
  }
  if (inQuotes) throw new Error('An argument has an opening " with no closing one')
  if (started) args.push(current)
  return args
}

/** The approval key: the command as written, not as filled in. */
export function approvalKey(program: string, args: string): string {
  return createHash('sha256').update(`${program.trim()}\u0000${args.trim()}`).digest('hex')
}

/**
 * `.bat` and `.cmd` can only be started through cmd.exe, which re-parses the
 * line, so a filled-in value containing one of these could run a second
 * command. Refused rather than escaped: escaping cmd.exe reliably is a known
 * trap, and a value like that in a button argument is almost never intended.
 */
const CMD_METACHARACTERS = /[&|<>^%"\r\n]/

export interface LocalRunResult {
  exitCode: number | null
  timedOut: boolean
}

export class LocalRunner {
  private approved: Set<string>

  constructor(private readonly approvalsPath: string) {
    this.approved = new Set(this.read())
  }

  private read(): string[] {
    try {
      if (!existsSync(this.approvalsPath)) return []
      const data = JSON.parse(readFileSync(this.approvalsPath, 'utf8'))
      return Array.isArray(data?.approved) ? data.approved.filter((k: unknown) => typeof k === 'string') : []
    } catch {
      // A damaged file means asking again, never running unasked.
      return []
    }
  }

  isApproved(program: string, args: string): boolean {
    return this.approved.has(approvalKey(program, args))
  }

  approve(program: string, args: string): void {
    this.approved.add(approvalKey(program, args))
    writeFileSync(this.approvalsPath, JSON.stringify({ approved: [...this.approved] }, null, 2), 'utf8')
  }

  /**
   * Starts the program. With `wait`, resolves when it exits or the time limit
   * passes (the program is then stopped); without, as soon as it has started.
   */
  run(
    program: string,
    args: string[],
    options: { wait: boolean; timeoutMs: number; platform?: NodeJS.Platform }
  ): Promise<LocalRunResult> {
    const platform = options.platform ?? process.platform
    const isBatch = platform === 'win32' && ['.bat', '.cmd'].includes(extname(program).toLowerCase())

    let command = program
    let argv = args
    if (isBatch) {
      const bad = [program, ...args].find((value) => CMD_METACHARACTERS.test(value))
      if (bad !== undefined) {
        return Promise.reject(
          new Error('A .bat or .cmd program cannot be given & | < > ^ % or " in its arguments')
        )
      }
      command = process.env.ComSpec || 'cmd.exe'
      argv = ['/d', '/c', program, ...args]
    }

    return new Promise((resolve, reject) => {
      let settled = false
      const child = spawn(command, argv, {
        shell: false,
        windowsHide: false,
        detached: !options.wait,
        stdio: 'ignore',
      })

      child.once('error', (error) => {
        if (settled) return
        settled = true
        reject(new Error(`Could not start ${program}: ${error.message}`))
      })

      if (!options.wait) {
        child.once('spawn', () => {
          if (settled) return
          settled = true
          child.unref()
          resolve({ exitCode: null, timedOut: false })
        })
        return
      }

      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        child.kill()
        resolve({ exitCode: null, timedOut: true })
      }, options.timeoutMs)

      child.once('exit', (code) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({ exitCode: code, timedOut: false })
      })
    })
  }
}
