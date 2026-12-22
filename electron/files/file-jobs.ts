import { randomUUID } from 'crypto'
import type { FileJob } from '../../src/shared/files'
import type { Progress } from './file-ops'

const KEPT = 50
const REPORT_EVERY_MS = 250
/** Speed is averaged over this long, so it does not jump about. */
const SPEED_WINDOW_MS = 3000

export interface JobContext extends Progress {
  signal: AbortSignal
  total: (files: number, bytes: number) => void
  fileDone: () => void
  problems: (errors: string[]) => void
}

/** Long file work: progress, speed, errors and a way to stop it. */
export class FileJobs {
  private jobs: FileJob[] = []
  private readonly aborts = new Map<string, AbortController>()
  private timer: NodeJS.Timeout | null = null

  constructor(
    private readonly announce: (jobs: FileJob[]) => void,
    private readonly now: () => number = Date.now
  ) {}

  list(): FileJob[] {
    return this.jobs.map((job) => ({ ...job, errors: [...job.errors] }))
  }

  private report(soon = false) {
    if (soon) {
      if (this.timer) clearTimeout(this.timer)
      this.timer = null
      this.announce(this.list())
      return
    }
    this.timer ??= setTimeout(() => {
      this.timer = null
      this.announce(this.list())
    }, REPORT_EVERY_MS)
  }

  /** Starts work and returns at once; `finished` settles when it is over. */
  start(
    title: string,
    work: (context: JobContext) => Promise<void>
  ): { id: string; finished: Promise<FileJob> } {
    const abort = new AbortController()
    const job: FileJob = {
      id: randomUUID(),
      title,
      status: 'running',
      filesDone: 0,
      filesTotal: 0,
      bytesDone: 0,
      bytesTotal: 0,
      bytesPerSecond: 0,
      errors: [],
      startedAt: new Date(this.now()).toISOString(),
    }
    this.jobs = [job, ...this.jobs].slice(0, KEPT)
    this.aborts.set(job.id, abort)
    this.report(true)

    const samples: Array<[number, number]> = [[this.now(), 0]]
    const context: JobContext = {
      signal: abort.signal,
      total: (files, bytes) => {
        job.filesTotal = files
        job.bytesTotal = bytes
        this.report()
      },
      onFile: (path) => {
        job.current = path
        this.report()
      },
      onBytes: (bytes) => {
        job.bytesDone += bytes
        const now = this.now()
        samples.push([now, job.bytesDone])
        while (samples.length > 2 && now - samples[0][0] > SPEED_WINDOW_MS) samples.shift()
        const [since, had] = samples[0]
        if (now > since) job.bytesPerSecond = ((job.bytesDone - had) * 1000) / (now - since)
        this.report()
      },
      fileDone: () => {
        job.filesDone++
        this.report()
      },
      problems: (errors) => {
        job.errors.push(...errors)
        this.report()
      },
    }

    const finished = work(context)
      .then(
        () => {
          job.status = job.errors.length > 0 ? 'failed' : 'done'
        },
        (error: unknown) => {
          if (abort.signal.aborted) {
            job.status = 'cancelled'
            return
          }
          job.status = 'failed'
          job.errors.push(error instanceof Error ? error.message : String(error))
        }
      )
      .then(() => {
        job.finishedAt = new Date(this.now()).toISOString()
        job.current = undefined
        this.aborts.delete(job.id)
        this.report(true)
        return job
      })
    return { id: job.id, finished }
  }

  cancel(id: string) {
    this.aborts.get(id)?.abort()
  }

  cancelAll() {
    for (const abort of this.aborts.values()) abort.abort()
  }

  clearFinished() {
    this.jobs = this.jobs.filter((job) => job.status === 'running')
    this.report(true)
  }
}
