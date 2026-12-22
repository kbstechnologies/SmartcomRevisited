import { randomUUID } from 'crypto'
import type { Client } from 'ssh2'
import {
  nextRun,
  TaskSchema,
  type SavedTask,
  type ServerRun,
  type Task,
  type TaskRun,
  type TaskState,
  type Trigger,
} from '../../src/shared/automation'
import { redact } from '../../src/shared/redact'
import type { Profile } from '../../src/shared/types'
import { execOn, shellQuote } from '../remote-exec'
import type { AutomationStore } from './automation-store'

export interface AutomationDeps {
  store: Pick<
    AutomationStore,
    'tasks' | 'saveTask' | 'setNextRun' | 'deleteTask' | 'saveRun' | 'runs' | 'run' | 'prune'
  >
  /** The servers a task means at this moment. */
  resolve: (targets: Task['targets']) => Profile[]
  withClient: <T>(
    profileId: string,
    options: { interactive: boolean },
    work: (client: Client) => Promise<T>
  ) => Promise<T>
  /** Signing in was refused: trying again would only lock the account. */
  isRefusal: (error: unknown) => boolean
  /** Runs a saved folder sync, or with `dryRun` says what it would do. */
  sync: (
    syncId: string,
    options: { dryRun: boolean; interactive: boolean; allowProduction: boolean; signal: AbortSignal }
  ) => Promise<string>
  confirm: (question: { message: string; detail: string; action: string }) => Promise<boolean>
  audit: (entry: {
    profileId?: string
    source: string
    action: string
    commands: string[]
    error?: string
    output?: string
  }) => void
  onChange: () => void
  onFinished: (run: TaskRun, task: Task) => void
  now?: () => number
}

export interface RunOptions {
  trigger: Trigger
  dryRun?: boolean
  variables?: Record<string, string>
  requestedBy?: string
  /** Narrows the task to these of its servers. */
  only?: string[]
}

const TICK_MS = 10_000
const MAX_OUTPUT = 64 * 1024
/** Later than this and a run counts as missed, not merely late. */
const LATE_MS = 5 * 60_000

/** A script the shell reads whole before running, so no command can swallow the rest of it. */
export function buildScript(
  command: string,
  profile: Profile,
  variables: Record<string, string>
): string {
  const values: Record<string, string> = {
    SMARTCOM_SERVER: profile.name,
    SMARTCOM_HOST: profile.host,
    SMARTCOM_COMPANY: profile.details.company ?? '',
    SMARTCOM_ENVIRONMENT: profile.details.environment ?? '',
    SMARTCOM_ROLE: profile.details.role ?? '',
    ...variables,
  }
  const exports = Object.entries(values).map(
    ([name, value]) => `export ${name}=${shellQuote(value)}`
  )
  return `{\n${exports.join('\n')}\n${command.replace(/\r\n/g, '\n')}\n} </dev/null\n`
}

const SHELL = 'exec "$(command -v bash || command -v sh)" -s'
const CHECK_SHELL = 'exec "$(command -v bash || command -v sh)" -n'

const isProduction = (profile: Profile) => profile.details.environment === 'production'

export class AutomationService {
  private readonly tasks = new Map<string, { task: SavedTask; nextRunAt?: string }>()
  private readonly active = new Map<string, { run: TaskRun; abort: AbortController }>()
  private timer: NodeJS.Timeout | null = null

  constructor(private readonly deps: AutomationDeps) {
    for (const item of deps.store.tasks()) this.tasks.set(item.task.id, item)
    // Whatever was running when the app last closed did not finish.
    for (const run of deps.store.runs(50)) {
      if (run.status !== 'running') continue
      deps.store.saveRun({
        ...run,
        status: 'cancelled',
        error: 'SmartCOM closed while this was running',
        finishedAt: new Date(this.now()).toISOString(),
      })
    }
    deps.store.prune()
  }

  private now = () => this.deps.now?.() ?? Date.now()

  start() {
    const now = this.now()
    for (const [id, item] of this.tasks) {
      if (!item.nextRunAt || now - Date.parse(item.nextRunAt) < LATE_MS) continue
      // Its time passed while the app was closed.
      if (item.task.catchUp) this.setNext(id, new Date(now))
      else this.setNext(id, nextRun(item.task.schedule, new Date(now)))
    }
    this.timer ??= setInterval(() => this.tick(), TICK_MS)
    this.tick()
  }

  stop() {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    for (const { run, abort } of this.active.values()) {
      abort.abort()
      this.deps.store.saveRun({
        ...run,
        status: 'cancelled',
        error: 'SmartCOM closed while this was running',
        finishedAt: new Date(this.now()).toISOString(),
      })
    }
  }

  tick() {
    const now = this.now()
    for (const [id, { task, nextRunAt }] of this.tasks) {
      if (!task.enabled || !nextRunAt || Date.parse(nextRunAt) > now) continue
      this.setNext(id, nextRun(task.schedule, new Date(now), new Date(now)))
      // Still busy with the last one: this turn is missed, not queued up.
      if (this.isRunning(id)) continue
      void this.run(id, { trigger: 'schedule' }).catch((error: unknown) =>
        console.error(`[automation] ${task.name}:`, error)
      )
    }
  }

  private setNext(id: string, at: Date | null) {
    const item = this.tasks.get(id)
    if (!item) return
    item.nextRunAt = at?.toISOString()
    this.deps.store.setNextRun(id, item.nextRunAt)
    this.deps.onChange()
  }

  private isRunning = (taskId: string) =>
    [...this.active.values()].some(({ run }) => run.taskId === taskId && !run.dryRun)

  list(): TaskState[] {
    return [...this.tasks.values()]
      .map(({ task, nextRunAt }) => {
        const last = this.deps.store.runs(1, task.id)[0]
        return {
          task,
          nextRunAt: task.enabled ? nextRunAt : undefined,
          running: this.isRunning(task.id),
          lastRun: last && {
            id: last.id,
            status: last.status,
            startedAt: last.startedAt,
            finishedAt: last.finishedAt,
          },
        }
      })
      .sort((a, b) => a.task.name.localeCompare(b.task.name))
  }

  get = (id: string): SavedTask | null => this.tasks.get(id)?.task ?? null

  save(input: Task): SavedTask {
    const task: SavedTask = { ...TaskSchema.parse(input), id: input.id ?? randomUUID() }
    const seen = new Set([task.id])
    for (let next = task.after?.taskId; next; next = this.tasks.get(next)?.task.after?.taskId) {
      if (seen.has(next)) throw new Error('These tasks would wait for each other for ever')
      if (!this.tasks.has(next)) throw new Error('The task to run after no longer exists')
      seen.add(next)
    }
    const next = nextRun(task.schedule, new Date(this.now()))
    if (task.schedule.kind === 'once' && !next) throw new Error('That time has already passed')
    // A secret's value is asked for each time, and never written down.
    task.variables = task.variables.map((item) => (item.secret ? { ...item, value: '' } : item))
    this.tasks.set(task.id, { task, nextRunAt: next?.toISOString() })
    this.deps.store.saveTask(task, next?.toISOString())
    this.deps.audit({ source: 'automation', action: 'Save task', commands: [task.name] })
    this.deps.onChange()
    return task
  }

  delete(id: string) {
    const item = this.tasks.get(id)
    if (!item) return
    const waiting = [...this.tasks.values()].filter(({ task }) => task.after?.taskId === id)
    if (waiting.length > 0) {
      throw new Error(`"${waiting[0].task.name}" runs after this task. Change that first.`)
    }
    this.tasks.delete(id)
    this.deps.store.deleteTask(id)
    this.deps.audit({ source: 'automation', action: 'Delete task', commands: [item.task.name] })
    this.deps.onChange()
  }

  runs = (taskId?: string): TaskRun[] =>
    this.deps.store.runs(200, taskId).map((run) => this.active.get(run.id)?.run ?? run)

  getRun = (id: string): TaskRun | null => this.active.get(id)?.run ?? this.deps.store.run(id)

  cancel(runId: string) {
    this.active.get(runId)?.abort.abort()
  }

  async run(taskId: string, options: RunOptions): Promise<{ id: string; finished: Promise<TaskRun> }> {
    const task = this.get(taskId)
    if (!task) throw new Error('That task no longer exists')
    if (!options.dryRun && this.isRunning(taskId)) throw new Error(`"${task.name}" is already running`)
    return this.runTask(task, options)
  }

  /** Runs a task, saved or not. Answers once it has started. */
  async runTask(
    task: Task,
    options: RunOptions
  ): Promise<{ id: string; finished: Promise<TaskRun> }> {
    const { trigger, dryRun = false } = options
    const attended = trigger === 'manual'
    const values: Record<string, string> = {}
    for (const variable of task.variables) {
      const given = options.variables?.[variable.name]
      if (given === undefined && variable.secret && !dryRun) {
        throw new Error(`Enter a value for ${variable.label || variable.name}`)
      }
      values[variable.name] = given ?? variable.value
    }
    for (const name of Object.keys(options.variables ?? {})) {
      if (!(name in values)) throw new Error(`This task has no variable called ${name}`)
    }

    let profiles = task.action.kind === 'commands' ? this.deps.resolve(task.targets) : []
    if (options.only) profiles = profiles.filter((profile) => options.only!.includes(profile.id!))
    if (task.action.kind === 'commands' && profiles.length === 0) {
      throw new Error('No servers match. Choose at least one SSH server.')
    }

    const production = profiles.filter(isProduction)
    if (attended && !dryRun && (production.length > 0 || profiles.length > 1)) {
      const names = profiles
        .slice(0, 12)
        .map((profile) => `${profile.name}${isProduction(profile) ? '  (PRODUCTION)' : ''}`)
      if (profiles.length > 12) names.push(`and ${profiles.length - 12} more`)
      const agreed = await this.deps.confirm({
        message: `Run "${task.name}" on ${profiles.length} server${profiles.length === 1 ? '' : 's'}?`,
        detail: `${names.join('\n')}${production.length > 0 ? `\n\n${production.length} in production.` : ''}`,
        action: 'Run',
      })
      if (!agreed) throw new Error('Cancelled')
    }

    const run: TaskRun = {
      id: randomUUID(),
      taskId: task.id,
      taskName: task.name,
      trigger,
      requestedBy: options.requestedBy,
      dryRun,
      status: 'running',
      startedAt: new Date(this.now()).toISOString(),
      servers: profiles.map((profile) => ({
        profileId: profile.id!,
        name: profile.name,
        status: 'waiting',
        attempts: 0,
        steps: [],
      })),
    }
    const abort = new AbortController()
    this.active.set(run.id, { run, abort })
    this.deps.store.saveRun(run)
    this.deps.onChange()

    const hide = task.variables.filter((item) => item.secret).map((item) => values[item.name])
    const finished = this.perform(task, run, profiles, values, hide, attended, abort.signal)
      .catch((error: unknown) => {
        run.error = redact(error instanceof Error ? error.message : String(error), hide)
      })
      .then(() => this.finish(task, run, abort.signal.aborted))
    return { id: run.id, finished }
  }

  private finish(task: Task, run: TaskRun, cancelled: boolean): TaskRun {
    for (const server of run.servers) {
      if (server.status === 'waiting' || server.status === 'running') {
        server.status = cancelled ? 'cancelled' : 'skipped'
      }
    }
    const bad = run.error || run.servers.some((server) => server.status !== 'success')
    run.status = cancelled ? 'cancelled' : bad ? 'failed' : 'success'
    run.finishedAt = new Date(this.now()).toISOString()
    this.active.delete(run.id)
    this.deps.store.saveRun(run)
    this.deps.onChange()
    if (run.dryRun) return run

    this.deps.onFinished(run, task)
    if (run.taskId && !cancelled) {
      for (const { task: next } of [...this.tasks.values()]) {
        if (!next.enabled || next.after?.taskId !== run.taskId) continue
        if (next.after.when === 'success' && run.status !== 'success') continue
        if (this.isRunning(next.id)) continue
        void this.run(next.id, { trigger: 'after' }).catch((error: unknown) =>
          console.error(`[automation] ${next.name}:`, error)
        )
      }
    }
    return run
  }

  private async perform(
    task: Task,
    run: TaskRun,
    profiles: Profile[],
    values: Record<string, string>,
    hide: string[],
    attended: boolean,
    signal: AbortSignal
  ) {
    const { action } = task
    if (action.kind === 'sync') {
      run.summary = await this.deps.sync(action.syncId, {
        dryRun: run.dryRun,
        interactive: attended,
        allowProduction: task.allowProduction,
        signal,
      })
      return
    }

    let failures = 0
    const queue = profiles.map((profile, index) => ({ profile, server: run.servers[index] }))
    const worker = async () => {
      for (let item = queue.shift(); item; item = queue.shift()) {
        const { profile, server } = item
        if (signal.aborted) return
        if (task.stopAfterFailures > 0 && failures >= task.stopAfterFailures) {
          server.status = 'skipped'
          server.error = 'Not started: too many other servers failed'
          continue
        }
        if (!attended && !run.dryRun && isProduction(profile) && !task.allowProduction) {
          server.status = 'skipped'
          server.error = 'Production server. The task is not allowed to run here unattended.'
          continue
        }
        await this.runServer(task, action.steps, run, profile, server, values, hide, attended, signal)
        if (server.status === 'failed') failures++
        this.deps.store.saveRun(run)
        this.deps.onChange()
      }
    }
    await Promise.all(Array.from({ length: Math.min(task.concurrency, queue.length) }, worker))
  }

  private async runServer(
    task: Task,
    steps: Extract<Task['action'], { kind: 'commands' }>['steps'],
    run: TaskRun,
    profile: Profile,
    server: ServerRun,
    values: Record<string, string>,
    hide: string[],
    attended: boolean,
    signal: AbortSignal
  ) {
    server.status = 'running'
    this.deps.onChange()
    for (let attempt = 0; attempt <= (run.dryRun ? 0 : task.retries); attempt++) {
      if (attempt > 0) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, task.retryDelaySeconds * 1000)
          signal.addEventListener('abort', () => (clearTimeout(timer), resolve()), { once: true })
        })
      }
      if (signal.aborted) return
      server.attempts = attempt + 1
      server.steps = []
      server.error = undefined
      let refused = false
      try {
        await this.deps.withClient(profile.id!, { interactive: attended }, async (client) => {
          for (const [index, step] of steps.entries()) {
            const result = await execOn(client, run.dryRun ? CHECK_SHELL : SHELL, {
              stdin: buildScript(step.command, profile, values),
              timeoutMs: run.dryRun ? 20_000 : step.timeoutSeconds * 1000,
              maxBytes: MAX_OUTPUT,
              signal,
            })
            const said = redact(`${result.stdout}${result.stderr}`, hide)
            server.steps.push({
              name: step.name || `Step ${index + 1}`,
              code: result.code,
              output:
                run.dryRun && result.code === 0
                  ? `Would run:\n${redact(step.command, hide)}`
                  : said,
              truncated: result.truncated,
              timedOut: result.timedOut,
              durationMs: result.durationMs,
            })
            this.deps.onChange()
            if (result.code === 0 && !result.timedOut) continue
            server.error ??= result.timedOut
              ? `${step.name || `Step ${index + 1}`} took longer than ${step.timeoutSeconds} s`
              : `${step.name || `Step ${index + 1}`} ended with code ${result.code ?? result.signal ?? 'unknown'}`
            if (!step.continueOnError) break
          }
        })
      } catch (error) {
        if (signal.aborted) {
          server.status = 'cancelled'
          break
        }
        refused = this.deps.isRefusal(error)
        server.error = redact(error instanceof Error ? error.message : String(error), hide)
      }
      if (!server.error || refused) break
    }
    if (server.status !== 'cancelled') server.status = server.error ? 'failed' : 'success'
    if (run.dryRun) return
    this.deps.audit({
      profileId: profile.id,
      source: `automation:${run.trigger}`,
      action: task.name,
      commands: steps.map((step) => redact(step.command, hide)),
      error: server.status === 'success' ? undefined : (server.error ?? 'Cancelled'),
      output: server.steps.map((step) => step.output).join('\n'),
    })
  }
}
