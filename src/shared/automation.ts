import { z } from 'zod'
import { nextCron, parseCron } from './cron'

/** Saved tasks: commands or folder syncs, by hand or on a schedule. */

export const TaskVariableSchema = z.object({
  /** Handed to the shell as `$NAME`. */
  name: z
    .string()
    .regex(/^[A-Z_][A-Z0-9_]*$/, 'Variable names use capital letters, digits and underscores')
    .refine(
      (name) => !/^(PATH|IFS|ENV|BASH_ENV|SHELLOPTS|PS4|LD_\w*|HOME|SHELL|SMARTCOM_\w*)$/.test(name),
      'That name is used by the system'
    ),
  label: z.string().default(''),
  value: z.string().default(''),
  /** Asked for at every run, never stored, and hidden from output. */
  secret: z.boolean().default(false),
})
export type TaskVariable = z.infer<typeof TaskVariableSchema>

export const TaskStepSchema = z.object({
  name: z.string().default(''),
  command: z.string().min(1, 'A step needs a command'),
  timeoutSeconds: z.number().int().min(1).max(86_400).default(300),
  /** Later steps run even if this one fails. */
  continueOnError: z.boolean().default(false),
})
export type TaskStep = z.infer<typeof TaskStepSchema>

export const ScheduleSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('none') }),
  z.object({ kind: z.literal('interval'), minutes: z.number().int().min(1).max(525_600) }),
  z.object({
    kind: z.literal('cron'),
    expression: z.string().superRefine((value, context) => {
      try {
        parseCron(value)
      } catch (error) {
        context.addIssue({ code: 'custom', message: (error as Error).message })
      }
    }),
  }),
  z.object({ kind: z.literal('once'), at: z.string().datetime({ offset: true }) }),
])
export type Schedule = z.infer<typeof ScheduleSchema>

export const TargetsSchema = z.object({
  profileIds: z.array(z.string()).default([]),
  /** Every server in these groups, and the groups inside them, when it runs. */
  groupIds: z.array(z.string()).default([]),
  tags: z.array(z.string()).default([]),
})
export type Targets = z.infer<typeof TargetsSchema>

export const TaskSchema = z
  .object({
    id: z.string().optional(),
    name: z.string().trim().min(1, 'Give the task a name'),
    description: z.string().default(''),
    action: z.discriminatedUnion('kind', [
      z.object({
        kind: z.literal('commands'),
        steps: z.array(TaskStepSchema).min(1, 'Add at least one step'),
      }),
      z.object({ kind: z.literal('sync'), syncId: z.string().min(1, 'Choose a folder sync') }),
    ]),
    variables: z.array(TaskVariableSchema).default([]),
    targets: TargetsSchema.default({}),
    /** Servers at the same time. */
    concurrency: z.number().int().min(1).max(50).default(5),
    /** Stops starting on more servers after this many failed. 0 never stops. */
    stopAfterFailures: z.number().int().min(0).default(0),
    retries: z.number().int().min(0).max(10).default(0),
    retryDelaySeconds: z.number().int().min(0).max(3600).default(30),
    schedule: ScheduleSchema.default({ kind: 'none' }),
    /** Runs after another task, once that has succeeded or merely ended. */
    after: z
      .object({ taskId: z.string(), when: z.enum(['success', 'finish']) })
      .nullable()
      .default(null),
    /** Whether a schedule may run it. By hand is always possible. */
    enabled: z.boolean().default(true),
    /** Someone decided this may run on production servers with nobody watching. */
    allowProduction: z.boolean().default(false),
    /** Runs at start-up if its time passed while the app was closed. */
    catchUp: z.boolean().default(false),
    notify: z.enum(['never', 'failure', 'always']).default('failure'),
  })
  .superRefine((task, context) => {
    const names = task.variables.map((variable) => variable.name)
    if (new Set(names).size !== names.length) {
      context.addIssue({ code: 'custom', message: 'Two variables have the same name' })
    }
    const unattended = task.schedule.kind !== 'none' || task.after !== null
    if (unattended && task.variables.some((variable) => variable.secret)) {
      context.addIssue({
        code: 'custom',
        message: 'A task that asks for a secret can only be run by hand',
      })
    }
  })
export type Task = z.infer<typeof TaskSchema>
export type SavedTask = Task & { id: string }

export type Trigger = 'manual' | 'schedule' | 'after' | 'api'

export interface StepResult {
  name: string
  code: number | null
  output: string
  truncated: boolean
  timedOut: boolean
  durationMs: number
}

export type ServerRunStatus = 'waiting' | 'running' | 'success' | 'failed' | 'skipped' | 'cancelled'

export interface ServerRun {
  profileId: string
  name: string
  status: ServerRunStatus
  attempts: number
  steps: StepResult[]
  error?: string
}

export interface TaskRun {
  id: string
  /** Absent for a command run once and not saved. */
  taskId?: string
  taskName: string
  trigger: Trigger
  /** Who or what asked, for runs started through the API. */
  requestedBy?: string
  dryRun: boolean
  status: 'running' | 'success' | 'failed' | 'cancelled'
  startedAt: string
  finishedAt?: string
  servers: ServerRun[]
  /** For what is not about one server, such as a sync. */
  summary?: string
  error?: string
}

export interface TaskState {
  task: SavedTask
  nextRunAt?: string
  lastRun?: Pick<TaskRun, 'id' | 'status' | 'startedAt' | 'finishedAt'>
  running: boolean
}

/** When a schedule next comes round, or null when it never does. */
export function nextRun(schedule: Schedule, after: Date, lastRun?: Date): Date | null {
  switch (schedule.kind) {
    case 'none':
      return null
    case 'once': {
      const at = new Date(schedule.at)
      return at > after ? at : null
    }
    case 'cron':
      return nextCron(schedule.expression, after)
    case 'interval': {
      const step = schedule.minutes * 60_000
      const due = (lastRun ?? after).getTime() + step
      return new Date(Math.max(due, after.getTime()))
    }
  }
}

export function describeSchedule(schedule: Schedule): string {
  switch (schedule.kind) {
    case 'none':
      return 'By hand'
    case 'interval':
      return schedule.minutes % 60 === 0
        ? `Every ${schedule.minutes / 60 === 1 ? 'hour' : `${schedule.minutes / 60} hours`}`
        : `Every ${schedule.minutes === 1 ? 'minute' : `${schedule.minutes} minutes`}`
    case 'once':
      return `Once, ${new Date(schedule.at).toLocaleString()}`
    case 'cron': {
      const daily = /^(\d+) (\d+) \* \* (\*|[\d,-]+)$/.exec(schedule.expression)
      if (!daily) return schedule.expression
      const time = `${daily[2].padStart(2, '0')}:${daily[1].padStart(2, '0')}`
      if (daily[3] === '*') return `Every day at ${time}`
      if (daily[3] === '1-5') return `Weekdays at ${time}`
      const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
      return /^[\d,]+$/.test(daily[3])
        ? `${daily[3].split(',').map((day) => days[Number(day)]).join(', ')} at ${time}`
        : schedule.expression
    }
  }
}
