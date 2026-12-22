import type { Client } from 'ssh2'

export interface ExecResult {
  /** Null when the command was killed or the host reported none. */
  code: number | null
  signal?: string
  stdout: string
  stderr: string
  /** Output past the limit was dropped. */
  truncated: boolean
  timedOut: boolean
  durationMs: number
}

export interface ExecOptions {
  timeoutMs?: number
  /** Kept from each of stdout and stderr. */
  maxBytes?: number
  stdin?: string
  signal?: AbortSignal
  onOutput?: (text: string) => void
}

/** Quotes one argument for a POSIX shell. */
export const shellQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`

/** Runs one command on its own channel, with no terminal and no shell session. */
export function execOn(
  client: Client,
  command: string,
  options: ExecOptions = {}
): Promise<ExecResult> {
  const { timeoutMs = 30_000, maxBytes = 1024 * 1024 } = options
  const started = Date.now()

  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new Error('Cancelled'))
      return
    }
    client.exec(command, (error, stream) => {
      if (error) {
        reject(error)
        return
      }

      const out: Buffer[] = []
      const err: Buffer[] = []
      const held = { out: 0, err: 0 }
      let truncated = false
      let timedOut = false
      let code: number | null = null
      let signal: string | undefined
      let settled = false

      const keep = (list: Buffer[], which: 'out' | 'err') => (chunk: Buffer) => {
        options.onOutput?.(chunk.toString('utf8'))
        const room = maxBytes - held[which]
        if (chunk.length > room) truncated = true
        if (room <= 0) return
        const part = chunk.subarray(0, room)
        list.push(part)
        held[which] += part.length
      }

      const finish = (failure?: Error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        options.signal?.removeEventListener('abort', abort)
        client.off('close', lost)
        if (failure) {
          reject(failure)
          return
        }
        resolve({
          code,
          signal,
          stdout: Buffer.concat(out).toString('utf8'),
          stderr: Buffer.concat(err).toString('utf8'),
          truncated,
          timedOut,
          durationMs: Date.now() - started,
        })
      }

      const stop = () => {
        try {
          stream.signal('TERM')
        } catch {
          /* not every server supports signals; closing the channel follows */
        }
        stream.close()
      }
      const abort = () => {
        stop()
        finish(new Error('Cancelled'))
      }
      const lost = () => finish(new Error('The connection was lost while the command was running'))
      const timer = setTimeout(() => {
        timedOut = true
        stop()
        finish()
      }, timeoutMs)
      options.signal?.addEventListener('abort', abort, { once: true })
      client.once('close', lost)

      stream.on('data', keep(out, 'out'))
      stream.stderr.on('data', keep(err, 'err'))
      stream.on('exit', (exitCode: number | null, exitSignal?: string) => {
        code = exitCode
        signal = exitSignal
      })
      stream.on('error', finish)
      stream.on('close', () => finish())
      stream.end(options.stdin ?? '')
    })
  })
}
