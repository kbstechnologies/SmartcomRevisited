import net from 'net'
import { Client } from 'ssh2'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { TaskSchema, type SavedTask, type TaskRun } from '../../src/shared/automation'
import { ProfileSchema, type Profile } from '../../src/shared/types'
import { execOn } from '../remote-exec'
import { AutomationService, type AutomationDeps } from './automation-service'

let now: number
let saved: Map<string, { task: SavedTask; nextRunAt?: string }>
let runs: Map<string, TaskRun>
let profiles: Profile[]
let withClient: AutomationDeps['withClient']
let agree: boolean
let asked: string[]
let audits: Array<{ commands: string[]; output?: string; error?: string }>
let finished: TaskRun[]
let sync: ReturnType<typeof vi.fn<Parameters<AutomationDeps['sync']>, Promise<string>>>

const server = (id: string, environment?: string): Profile =>
  ProfileSchema.parse({ id, name: `srv-${id}`, host: id, username: 'u', details: { environment } })
const task = (extra: object = {}) =>
  TaskSchema.parse({
    name: 'Job',
    action: { kind: 'commands', steps: [{ command: 'echo hi' }] },
    targets: { profileIds: ['a'] },
    retryDelaySeconds: 0,
    ...extra,
  })

const make = () =>
  new AutomationService({
    store: {
      tasks: () => [...saved.values()],
      saveTask: (item, nextRunAt) => void saved.set(item.id, { task: item, nextRunAt }),
      setNextRun: (id, nextRunAt) => void Object.assign(saved.get(id)!, { nextRunAt }),
      deleteTask: (id) => void saved.delete(id),
      saveRun: (run) => void runs.set(run.id, structuredClone(run)),
      runs: (limit = 200, id) =>
        [...runs.values()].filter((run) => !id || run.taskId === id).reverse().slice(0, limit),
      run: (id) => runs.get(id) ?? null,
      prune: () => undefined,
    },
    resolve: ({ profileIds }) => profiles.filter((profile) => profileIds.includes(profile.id!)),
    withClient: (id, options, work) => withClient(id, options, work),
    isRefusal: (error) => (error as Error).message === 'refused',
    sync,
    confirm: async ({ detail }) => (asked.push(detail), agree),
    audit: (entry) => void audits.push(entry),
    onChange: () => undefined,
    onFinished: (run) => void finished.push(run),
    now: () => now,
  })
const settle = async (service: AutomationService, input: Parameters<typeof task>[0], options = {}) =>
  (await service.runTask(task(input), { trigger: 'manual', ...options })).finished

beforeEach(() => {
  now = Date.parse('2026-01-01T10:00:00Z')
  saved = new Map()
  runs = new Map()
  profiles = [server('a'), server('b'), server('c', 'production')]
  agree = true
  asked = []
  audits = []
  finished = []
  sync = vi.fn<Parameters<AutomationDeps['sync']>, Promise<string>>(async () => '3 copied')
  withClient = async () => {
    throw new Error('unreachable')
  }
})

describe('safeguards', () => {
  it('asks before several servers or production, and stops on no', async () => {
    agree = false
    const service = make()
    await expect(settle(service, { targets: { profileIds: ['a', 'b'] } })).rejects.toThrow('Cancelled')
    await expect(settle(service, { targets: { profileIds: ['c'] } })).rejects.toThrow('Cancelled')
    expect(asked[1]).toContain('PRODUCTION')
    expect(runs.size).toBe(0)
  })

  it('skips production when nobody is watching, unless allowed', async () => {
    const seen: string[] = []
    withClient = async (id) => (seen.push(id), undefined as never)
    const service = make()
    const targets = { profileIds: ['a', 'c'] }
    const run = await settle(service, { targets }, { trigger: 'schedule' })
    expect(seen).toEqual(['a'])
    expect(run.servers[1]).toMatchObject({ status: 'skipped' })
    expect(run.status).toBe('failed')
    await settle(service, { targets, allowProduction: true }, { trigger: 'api' })
    expect(seen).toEqual(['a', 'a', 'c'])
    expect(asked).toEqual([])
  })

  it('refuses variables the task does not declare, and missing secrets', async () => {
    const service = make()
    await expect(settle(service, {}, { variables: { X: '1' } })).rejects.toThrow(/no variable/)
    await expect(settle(service, { variables: [{ name: 'T', secret: true }] })).rejects.toThrow(/Enter a value/)
  })

  it('retries failures but never a refused sign-in', async () => {
    const attempts = vi.fn()
    withClient = async () => {
      attempts()
      throw new Error('unreachable')
    }
    expect((await settle(make(), { retries: 2 })).servers[0]).toMatchObject({ attempts: 3, status: 'failed' })
    withClient = async () => {
      throw new Error('refused')
    }
    expect((await settle(make(), { retries: 2 })).servers[0].attempts).toBe(1)
    expect(attempts).toHaveBeenCalledTimes(3)
  })

  it('stops starting servers after enough failures', async () => {
    const run = await settle(make(), {
      targets: { profileIds: ['a', 'b'] },
      concurrency: 1,
      stopAfterFailures: 1,
    })
    expect(run.servers.map((s) => s.status)).toEqual(['failed', 'skipped'])
  })

  it('never exceeds its concurrency', async () => {
    let busy = 0
    let most = 0
    profiles = Array.from({ length: 9 }, (_, i) => server(String(i)))
    withClient = async () => {
      most = Math.max(most, ++busy)
      await new Promise((resolve) => setTimeout(resolve, 5))
      busy--
      return undefined as never
    }
    await settle(make(), { targets: { profileIds: profiles.map((p) => p.id) }, concurrency: 3 })
    expect(most).toBe(3)
  })
})

describe('schedules', () => {
  const ok = () => {
    withClient = async () => undefined as never
  }
  it('runs when due and then again, and survives a restart', async () => {
    ok()
    const service = make()
    const { id } = service.save(task({ schedule: { kind: 'interval', minutes: 10 } }))
    service.tick()
    expect(finished).toHaveLength(0)
    now += 10 * 60_000
    service.tick()
    await vi.waitFor(() => expect(finished).toHaveLength(1))
    now += 60_000
    make().tick()
    expect(runs.size).toBe(1)
    now += 9 * 60_000
    make().tick()
    await vi.waitFor(() => expect(finished).toHaveLength(2))
    expect(saved.get(id)?.nextRunAt).toBe(new Date(now + 10 * 60_000).toISOString())
  })

  it('catches up on a missed time only when told to', async () => {
    ok()
    const schedule = { kind: 'cron', expression: '0 * * * *' }
    make().save(task({ name: 'no', schedule }))
    make().save(task({ name: 'yes', schedule, catchUp: true }))
    now += 5 * 3600_000 + 30 * 60_000
    const service = make()
    service.start()
    await vi.waitFor(() => expect(finished.map((run) => run.taskName)).toEqual(['yes']))
    service.stop()
  })

  it('leaves disabled tasks alone', () => {
    ok()
    const service = make()
    service.save(task({ enabled: false, schedule: { kind: 'interval', minutes: 1 } }))
    now += 3600_000
    service.tick()
    expect(runs.size).toBe(0)
  })

  it('runs dependent tasks after success only, and refuses circles', async () => {
    const service = make()
    const first = service.save(task({ name: 'first' }))
    const second = service.save(task({ name: 'second', after: { taskId: first.id, when: 'success' } }))
    service.save(task({ name: 'always', after: { taskId: first.id, when: 'finish' } }))
    expect(() => service.save({ ...first, after: { taskId: second.id, when: 'finish' } })).toThrow(/wait for each other/)
    expect(() => service.delete(first.id)).toThrow(/runs after/)
    await (await service.run(first.id, { trigger: 'manual' })).finished
    await vi.waitFor(() => expect(finished.map((r) => r.taskName)).toEqual(['first', 'always']))
    ok()
    await (await service.run(first.id, { trigger: 'manual' })).finished
    await vi.waitFor(() => expect(finished.map((r) => r.taskName)).toContain('second'))
  })

  it('marks what was running when the app closed', () => {
    runs.set('x', { id: 'x', taskName: 'T', trigger: 'manual', dryRun: false, status: 'running', startedAt: '', servers: [] })
    make()
    expect(runs.get('x')).toMatchObject({ status: 'cancelled', error: /closed/ as never })
  })

  it('runs a folder sync', async () => {
    const run = await settle(make(), { action: { kind: 'sync', syncId: 's' } }, { trigger: 'schedule' })
    expect(run).toMatchObject({ status: 'success', summary: '3 copied' })
    expect(sync.mock.calls[0][1]).toMatchObject({ interactive: false, allowProduction: false })
  })
})

describe('on a real server', () => {
  const client = new Client()
  let available = false
  beforeAll(async () => {
    const reachable = await new Promise<boolean>((resolve) => {
      const probe = net.connect(2222, '127.0.0.1')
      probe.once('error', () => resolve(false))
      probe.once('connect', () => {
        probe.destroy()
        resolve(true)
      })
    })
    if (!reachable && process.env.SMARTCOM_SSH_TESTS !== '1') return
    await new Promise<void>((resolve, reject) => {
      client.once('ready', () => resolve()).once('error', reject)
      client.connect({ host: '127.0.0.1', port: 2222, username: 'testuser', password: 'testpass' })
    })
    available = true
  })
  afterAll(() => void client.end())
  beforeEach((ctx) => {
    if (!available) ctx.skip()
    withClient = (_id, _options, work) => work(client)
  })
  const steps = (...items: object[]) => ({ action: { kind: 'commands', steps: items } })

  it('hands values to the shell without running them, and hides secrets', async () => {
    const evil = `'; touch /tmp/owned; echo "$(id)`
    const run = await settle(
      make(),
      {
        ...steps({ command: 'echo "[$V]" "$SMARTCOM_SERVER"; echo $T; cat; echo end' }),
        variables: [{ name: 'V' }, { name: 'T', secret: true }],
      },
      { variables: { V: evil, T: 'hunter2' } }
    )
    expect(run.servers[0].steps[0].output).toBe(`[${evil}] srv-a\n[hidden]\nend\n`)
    expect((await execOn(client, 'ls /tmp/owned')).code).not.toBe(0)
    expect(JSON.stringify([audits, [...runs.values()]])).not.toContain('hunter2')
  })

  it('stops at a failed step unless told to go on', async () => {
    const three = [{ command: 'echo 1' }, { command: 'exit 4' }, { command: 'echo 3' }]
    const stopped = await settle(make(), steps(...three))
    expect(stopped.servers[0]).toMatchObject({ status: 'failed', error: 'Step 2 ended with code 4' })
    expect(stopped.servers[0].steps).toHaveLength(2)
    three[1] = { ...three[1], continueOnError: true } as never
    const went = await settle(make(), steps(...three))
    expect(went.servers[0].steps).toHaveLength(3)
    expect(went.status).toBe('failed')
  })

  it('ends a step that takes too long, and one that is cancelled', async () => {
    const slow = await settle(make(), steps({ command: 'sleep 20', timeoutSeconds: 1 }))
    expect(slow.servers[0].error).toBe('Step 1 took longer than 1 s')
    const service = make()
    const started = await service.runTask(task(steps({ command: 'sleep 20' })), { trigger: 'manual' })
    setTimeout(() => service.cancel(started.id), 200)
    expect(await started.finished).toMatchObject({
      status: 'cancelled',
      servers: [{ status: 'cancelled' }],
    })
  })

  it('a dry run checks the script and changes nothing', async () => {
    await execOn(client, 'rm -f /tmp/dry')
    const good = await settle(make(), steps({ command: 'touch /tmp/dry' }), { dryRun: true })
    expect(good.servers[0].steps[0].output).toContain('Would run:')
    expect((await execOn(client, 'ls /tmp/dry')).code).not.toBe(0)
    const bad = await settle(make(), steps({ command: 'if true; then echo' }), { dryRun: true })
    expect(bad.status).toBe('failed')
    expect(finished).toEqual([])
  })
})
