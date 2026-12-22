import type { Client } from 'ssh2'
import type { IpcRequest } from '../src/shared/ipc'
import type { Alert, MonitorSettings } from '../src/shared/monitor'
import type { Profile } from '../src/shared/types'
import { TaskSchema, type TaskRun } from '../src/shared/automation'
import { withDescendants } from '../src/lib/groupTree'
import type { ConnectionGroup } from '../src/shared/types'
import { AutomationService, type AutomationDeps } from './automation/automation-service'
import type { AutomationStore } from './automation/automation-store'
import type { ConnectionPool } from './connection-pool'
import type { SessionHistory } from './session-history'
import { request as httpRequest } from './monitor/checks'
import { MonitorService } from './monitor/monitor-service'
import type { MonitorStore } from './monitor/monitor-store'
import {
  controlService,
  describeService,
  listServices,
  LogFollower,
  readLog,
} from './service-manager'

export interface OperationsDeps {
  store: MonitorStore
  automation: AutomationStore
  history: SessionHistory
  listGroups: () => ConnectionGroup[]
  sync: AutomationDeps['sync']
  pool: ConnectionPool
  getProfile: (id: string) => Profile | null
  listProfiles: () => Profile[]
  probe: (profile: Profile) => Promise<number>
  isRefusal: (error: unknown) => boolean
  confirm: (question: { message: string; detail: string; action: string }) => Promise<boolean>
  audit: (entry: {
    profileId?: string
    source?: string
    action: string
    commands: string[]
    error?: string
    output?: string
  }) => void
  broadcast: (channel: string, data: unknown) => void
  notify: (title: string, body: string) => void
  settings: {
    get: <T>(key: string) => T | null
    set: (key: string, value: unknown) => void
  }
  secrets: {
    get: (account: string) => Promise<string | null>
    set: (account: string, value: string) => Promise<void>
    delete: (account: string) => Promise<void>
  }
}

const WEBHOOK = 'alert-webhook'

type Result = { success: true; data?: unknown }

/** Watching and running servers: health, inventory, services and logs. */
export class Operations {
  readonly monitor: MonitorService
  readonly logs: LogFollower
  readonly automation: AutomationService
  private readonly changed = new Map<string, NodeJS.Timeout>()
  private webhook = false

  constructor(private readonly deps: OperationsDeps) {
    this.monitor = new MonitorService({
      store: deps.store,
      getProfile: deps.getProfile,
      withClient: (id, options, work) => deps.pool.use(id, options, work),
      probe: deps.probe,
      isRefusal: deps.isRefusal,
      onChange: () => this.announce('servers-changed'),
      onAlert: (alert, change) => this.tell(alert, change),
      retentionDays: () => this.monitorSettings().retentionDays,
    })
    this.automation = new AutomationService({
      store: deps.automation,
      resolve: (targets) => this.resolve(targets),
      withClient: (id, options, work) => deps.pool.use(id, options, work),
      isRefusal: deps.isRefusal,
      sync: deps.sync,
      confirm: deps.confirm,
      audit: deps.audit,
      onChange: () => this.announce('automation-changed'),
      onFinished: (run, task) => this.reportRun(run, task.notify),
    })
    this.logs = new LogFollower(
      (id, work) => deps.pool.use(id, { interactive: true }, work),
      (event) => deps.broadcast('log-follow', event)
    )
  }

  async start() {
    this.webhook = Boolean(await this.deps.secrets.get(WEBHOOK).catch(() => null))
    this.monitor.start()
    this.automation.start()
  }

  stop() {
    this.monitor.stop()
    this.automation.stop()
    this.logs.stopAll()
    for (const timer of this.changed.values()) clearTimeout(timer)
  }

  /** Tells windows to look again, at most four times a second. */
  private announce(event: 'servers-changed' | 'automation-changed') {
    if (this.changed.has(event)) return
    this.changed.set(
      event,
      setTimeout(() => {
        this.changed.delete(event)
        this.deps.broadcast(event, null)
      }, 250)
    )
  }

  /** The SSH servers meant by names, groups and tags together, each once. */
  resolve(targets: { profileIds: string[]; groupIds: string[]; tags: string[] }): Profile[] {
    const groups = this.deps.listGroups()
    const within = new Set(targets.groupIds.flatMap((id) => [...withDescendants(id, groups)]))
    const tags = new Set(targets.tags.map((tag) => tag.toLowerCase()))
    return this.deps
      .listProfiles()
      .filter(
        (profile) =>
          profile.transport === 'ssh' &&
          (targets.profileIds.includes(profile.id!) ||
            (profile.groupId ? within.has(profile.groupId) : false) ||
            (profile.tags ?? []).some((tag) => tags.has(tag.toLowerCase())))
      )
  }

  private reportRun(run: TaskRun, notify: 'never' | 'failure' | 'always') {
    if (run.status === 'cancelled' || notify === 'never') return
    if (notify === 'failure' && run.status !== 'failed') return
    const failed = run.servers.filter((server) => server.status !== 'success')
    this.deps.notify(
      `${run.taskName}: ${run.status === 'success' ? 'finished' : 'failed'}`,
      run.error ??
        run.summary ??
        (failed.length > 0
          ? `${failed.length} of ${run.servers.length} failed: ${failed.map((s) => s.name).join(', ')}`
          : `${run.servers.length} server${run.servers.length === 1 ? '' : 's'} done`)
    )
  }

  monitorSettings(): MonitorSettings {
    const saved = this.deps.settings.get<Partial<MonitorSettings>>('monitoring')
    return {
      desktop: saved?.desktop ?? true,
      retentionDays: saved?.retentionDays ?? 14,
      hasWebhook: this.webhook,
    }
  }

  private tell(alert: Alert, change: 'opened' | 'worse' | 'resolved') {
    this.deps.broadcast('servers-changed', null)
    if (!this.monitor.config(alert.profileId).notify) return
    if (this.monitorSettings().desktop && change !== 'resolved') {
      this.deps.notify(
        `${alert.severity === 'critical' ? 'Critical' : 'Warning'}: ${alert.profileName}`,
        alert.message
      )
    }
    if (this.webhook) {
      this.postWebhook(alert, change).catch((error: unknown) =>
        // The address may hold a token, so it is left out.
        console.error('[alerts] webhook failed:', error instanceof Error ? error.message : error)
      )
    }
  }

  private async postWebhook(alert: Alert, change: string) {
    const url = await this.deps.secrets.get(WEBHOOK)
    if (!url) return
    const status = change === 'resolved' ? 'resolved' : 'firing'
    const { status: code } = await httpRequest(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        // Read by chat systems; the rest is for a NOC to sort by.
        text: `[${status === 'resolved' ? 'Resolved' : alert.severity}] ${alert.profileName}: ${alert.message}`,
        source: 'smartcom',
        status,
        severity: alert.severity,
        server: alert.profileName,
        check: alert.key,
        message: alert.message,
        openedAt: alert.openedAt,
        resolvedAt: alert.resolvedAt,
        id: alert.id,
      }),
    })
    if (code >= 300) throw new Error(`It answered ${code}`)
  }

  private with<T>(profileId: string, work: (client: Client) => Promise<T>): Promise<T> {
    return this.deps.pool.use(profileId, { interactive: true }, work)
  }

  private profile(profileId: string): Profile {
    const profile = this.deps.getProfile(profileId)
    if (!profile) throw new Error('That connection no longer exists')
    return profile
  }

  /** Answers a request from a window, or null when it is not one of these. */
  async handle(request: IpcRequest): Promise<Result | null> {
    const ok = (data?: unknown): Result => ({ success: true, data })

    switch (request.channel) {
      case 'servers:status':
        return ok(
          this.deps
            .listProfiles()
            .filter((profile) => profile.transport === 'ssh')
            .map((profile) => this.monitor.status(profile.id!))
        )

      case 'servers:configure':
        for (const id of request.data.profileIds) this.monitor.configure(id, request.data.config)
        return ok()

      case 'servers:check':
        return ok(await this.monitor.check(request.data.profileId, { interactive: true }))

      case 'servers:refresh-facts':
        return ok(await this.monitor.refreshFacts(request.data.profileId, true))

      case 'servers:history':
        return ok(this.monitor.history(request.data.profileId, request.data.hours))

      case 'alerts:list':
        return ok(this.monitor.alerts())

      case 'alerts:acknowledge':
        this.monitor.acknowledge(request.data.id)
        return ok()

      case 'monitor:settings':
        return ok(this.monitorSettings())

      case 'monitor:save-settings': {
        const { webhook, ...settings } = request.data
        this.deps.settings.set('monitoring', settings)
        if (webhook === null) await this.deps.secrets.delete(WEBHOOK)
        else if (webhook) await this.deps.secrets.set(WEBHOOK, webhook)
        if (webhook !== undefined) this.webhook = webhook !== null
        return ok(this.monitorSettings())
      }

      case 'monitor:test-webhook':
        await this.postWebhook(
          {
            id: 'test',
            profileId: '',
            profileName: 'SmartCOM',
            key: 'test',
            severity: 'warning',
            message: 'This is a test alert',
            openedAt: new Date().toISOString(),
          },
          'opened'
        )
        return ok()

      case 'services:list':
        return ok(await this.with(request.data.profileId, listServices))

      case 'services:describe': {
        const { profileId, unit } = request.data
        return ok(await this.with(profileId, (client) => describeService(client, unit)))
      }

      case 'services:control': {
        const { profileId, unit, action, password } = request.data
        const profile = this.profile(profileId)
        const production = profile.details.environment === 'production'
        // Asked once: a second round only brings the sudo password.
        if (password === undefined && (production || action === 'stop' || action === 'restart')) {
          const name = `${action[0].toUpperCase()}${action.slice(1)}`
          const agreed = await this.deps.confirm({
            message: `${name} ${unit} on ${profile.name}?`,
            detail: production ? `${profile.name} is a PRODUCTION server.` : '',
            action: name,
          })
          if (!agreed) throw new Error('Cancelled')
        }
        const result = await this.with(profileId, (client) =>
          controlService(client, unit, action, password)
        )
        if (!result.needsPassword) {
          this.deps.audit({
            profileId,
            action: `Service ${action}`,
            commands: [`${action} ${unit}`],
            error: result.ok ? undefined : result.output || 'Failed',
          })
        }
        return ok(result)
      }

      case 'server-logs:read': {
        const { profileId, source, lines } = request.data
        return ok(await this.with(profileId, (client) => readLog(client, source, lines)))
      }

      case 'server-logs:follow':
        return ok({ id: this.logs.start(request.data.profileId, request.data.source) })

      case 'server-logs:stop':
        this.logs.stop(request.data.id)
        return ok()

      case 'automation:list':
        return ok(this.automation.list())

      case 'automation:save':
        return ok(this.automation.save(request.data))

      case 'automation:delete':
        this.automation.delete(request.data.id)
        return ok()

      case 'automation:run': {
        const { taskId, dryRun, variables } = request.data
        const { id } = await this.automation.run(taskId, { trigger: 'manual', dryRun, variables })
        return ok({ id })
      }

      case 'automation:run-once': {
        const { command, profileIds, timeoutSeconds } = request.data
        const task = TaskSchema.parse({
          name: command.split('\n')[0].slice(0, 80),
          action: { kind: 'commands', steps: [{ command, timeoutSeconds }] },
          targets: { profileIds },
          notify: 'never',
        })
        const { id } = await this.automation.runTask(task, { trigger: 'manual' })
        return ok({ id })
      }

      case 'automation:runs':
        return ok(this.automation.runs(request.data.taskId))

      case 'automation:get-run':
        return ok(this.automation.getRun(request.data.id))

      case 'automation:cancel':
        this.automation.cancel(request.data.id)
        return ok()

      case 'session-history:search':
        return ok(await this.deps.history.search(request.data.query, request.data.inLogs))

      default:
        return null
    }
  }
}
