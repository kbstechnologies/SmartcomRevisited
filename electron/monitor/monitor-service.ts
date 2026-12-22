import { randomUUID } from 'crypto'
import type { Client } from 'ssh2'
import {
  evaluate,
  isStale,
  MonitorConfigSchema,
  type Alert,
  type Finding,
  type HealthSample,
  type HostFacts,
  type MonitorConfig,
  type ServerStatus,
} from '../../src/shared/monitor'
import type { Profile } from '../../src/shared/types'
import { execOn } from '../remote-exec'
import { runChecks, tryPort } from './checks'
import {
  FACTS_SCRIPT,
  METRICS_SCRIPT,
  NotUnderstoodError,
  parseFacts,
  parseMetrics,
} from './collect'
import type { MonitorStore } from './monitor-store'

export interface MonitorDeps {
  store: Pick<
    MonitorStore,
    | 'servers'
    | 'saveConfig'
    | 'saveFacts'
    | 'connected'
    | 'addSample'
    | 'latest'
    | 'history'
    | 'prune'
    | 'alerts'
    | 'saveAlert'
    | 'forget'
  >
  getProfile: (id: string) => Profile | null
  /** A signed-in connection. Never asks anybody anything unless told it may. */
  withClient: <T>(
    profileId: string,
    options: { interactive: boolean },
    work: (client: Client) => Promise<T>
  ) => Promise<T>
  /** Whether the server's SSH port answers, by whatever route reaches it. */
  probe: (profile: Profile) => Promise<number>
  /** The server answered and would not let us in. */
  isRefusal: (error: unknown) => boolean
  onChange: () => void
  onAlert: (alert: Alert, change: 'opened' | 'worse' | 'resolved') => void
  retentionDays: () => number
  now?: () => number
}

const TICK_MS = 5000
/** Enough to keep up with hundreds of servers, few enough to go unnoticed. */
const AT_ONCE = 6
/** One missed answer is often the network; two in a row is news. */
const MISSES_BEFORE_ALERT = 2
const FACTS_EVERY_MS = 24 * 3600_000

export class MonitorService {
  private readonly servers: ReturnType<MonitorStore['servers']>
  private readonly samples: Map<string, HealthSample>
  private readonly open = new Map<string, Alert>()
  private readonly misses = new Map<string, number>()
  private readonly running = new Map<string, Promise<HealthSample>>()
  private readonly due = new Map<string, number>()
  private timer: NodeJS.Timeout | null = null
  private pruned = 0

  constructor(private readonly deps: MonitorDeps) {
    this.servers = deps.store.servers()
    this.samples = deps.store.latest()
    for (const alert of deps.store.alerts(10_000)) {
      if (!alert.resolvedAt) this.open.set(`${alert.profileId} ${alert.key}`, alert)
    }
  }

  private now = () => this.deps.now?.() ?? Date.now()

  start() {
    this.timer ??= setInterval(() => this.tick(), TICK_MS)
    this.tick()
  }

  stop() {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /** Starts whatever is due, never the same server twice at once. */
  tick() {
    const now = this.now()
    if (now - this.pruned > 3600_000) {
      this.pruned = now
      this.deps.store.prune(new Date(now - this.deps.retentionDays() * 86_400_000).toISOString())
    }
    const waiting = [...this.servers]
      .filter(([id, { config }]) => config.mode !== 'off' && !this.running.has(id))
      .map(([id]) => ({ id, due: this.due.get(id) ?? 0 }))
      .filter(({ due }) => due <= now)
      .sort((a, b) => a.due - b.due)
    for (const { id } of waiting.slice(0, Math.max(0, AT_ONCE - this.running.size))) {
      if (this.deps.getProfile(id)) void this.check(id)
    }
  }

  config(profileId: string): MonitorConfig {
    return this.servers.get(profileId)?.config ?? MonitorConfigSchema.parse({})
  }

  private entry(profileId: string) {
    const known = this.servers.get(profileId) ?? { config: MonitorConfigSchema.parse({}) }
    this.servers.set(profileId, known)
    return known
  }

  configure(profileId: string, config: MonitorConfig) {
    this.entry(profileId).config = config
    this.deps.store.saveConfig(profileId, config)
    this.due.delete(profileId)
    this.misses.delete(profileId)
    if (config.mode === 'off') this.resolveAll(profileId)
    this.deps.onChange()
    if (this.timer) this.tick()
  }

  status(profileId: string): ServerStatus {
    const known = this.servers.get(profileId)
    const config = known?.config ?? MonitorConfigSchema.parse({})
    const sample = this.samples.get(profileId)
    return {
      profileId,
      config,
      sample,
      stale: isStale(config, sample?.at, this.now()),
      checking: this.running.has(profileId),
      facts: known?.facts,
      lastConnectedAt: known?.lastConnectedAt,
      lastHealthyAt: known?.lastHealthyAt,
    }
  }

  /** Checks a server now. Joins a check already under way. */
  check(profileId: string, options = { interactive: false }): Promise<HealthSample> {
    const existing = this.running.get(profileId)
    if (existing) return existing
    const work = this.measure(profileId, options)
      .then((sample) => {
        // Deleted while it was being checked: record nothing.
        if (!this.deps.getProfile(profileId)) return sample
        this.record(sample)
        return sample
      })
      .finally(() => {
        this.running.delete(profileId)
        const seconds = this.config(profileId).intervalSeconds
        // Spread out, so servers added together do not stay in step.
        this.due.set(profileId, this.now() + seconds * 1000 * (0.95 + Math.random() * 0.1))
        this.deps.onChange()
      })
    this.running.set(profileId, work)
    this.deps.onChange()
    return work
  }

  private async measure(
    profileId: string,
    options: { interactive: boolean }
  ): Promise<HealthSample> {
    const profile = this.deps.getProfile(profileId)
    if (!profile) throw new Error('That connection no longer exists')
    const config = this.config(profileId)
    const base = { profileId, at: new Date(this.now()).toISOString() }

    try {
      if (config.mode === 'port') {
        const latencyMs = await this.deps.probe(profile)
        const checks = await runChecks(config.checks, null)
        return { ...base, latencyMs, ...evaluate(config, latencyMs, undefined, checks) }
      }
      return await this.deps.withClient(profileId, options, async (client) => {
        const started = performance.now()
        await execOn(client, 'exit 0', { timeoutMs: 15_000 })
        const latencyMs = performance.now() - started
        const watched = config.watchServices.map((unit) => ({
          kind: 'service' as const,
          id: `service:${unit}`,
          name: 'Service',
          unit,
        }))
        const [output, checks] = await Promise.all([
          execOn(client, METRICS_SCRIPT, { timeoutMs: 20_000 }),
          runChecks([...config.checks, ...watched], client),
        ])
        const metrics = parseMetrics(output.stdout)
        await this.refreshFactsIfOld(profileId, client)
        return { ...base, latencyMs, metrics, ...evaluate(config, latencyMs, metrics, checks) }
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      // Refusing us is an answer: the server is up, and we know nothing more.
      const refused = error instanceof NotUnderstoodError || this.deps.isRefusal(error)
      return { ...base, state: refused ? 'unknown' : 'unreachable', findings: [], error: message }
    }
  }

  private async refreshFactsIfOld(profileId: string, client: Client) {
    const known = this.servers.get(profileId)?.facts
    if (known && this.now() - Date.parse(known.collectedAt) < FACTS_EVERY_MS) return
    await this.collectFacts(profileId, client).catch(() => undefined)
  }

  private async collectFacts(profileId: string, client: Client): Promise<HostFacts> {
    const output = await execOn(client, FACTS_SCRIPT, { timeoutMs: 20_000 })
    const facts = parseFacts(output.stdout, new Date(this.now()))
    this.entry(profileId).facts = facts
    this.deps.store.saveFacts(profileId, facts)
    return facts
  }

  /** Collects the inventory again because somebody asked. */
  async refreshFacts(profileId: string, interactive: boolean): Promise<HostFacts> {
    const facts = await this.deps.withClient(profileId, { interactive }, (client) =>
      this.collectFacts(profileId, client)
    )
    this.deps.onChange()
    return facts
  }

  noteConnected(profileId: string) {
    const at = new Date(this.now()).toISOString()
    this.entry(profileId).lastConnectedAt = at
    this.deps.store.connected(profileId, at)
    this.deps.onChange()
  }

  private record(sample: HealthSample) {
    this.samples.set(sample.profileId, sample)
    this.deps.store.addSample(sample)
    if (sample.state !== 'unreachable' && sample.state !== 'unknown') {
      this.entry(sample.profileId).lastHealthyAt = sample.at
    }
    // A check somebody ran by hand on an unwatched server is not an alarm.
    if (this.config(sample.profileId).mode === 'off') return

    if (sample.state === 'unreachable' || sample.state === 'unknown') {
      const misses = (this.misses.get(sample.profileId) ?? 0) + 1
      this.misses.set(sample.profileId, misses)
      if (misses >= MISSES_BEFORE_ALERT) {
        this.raise(sample.profileId, {
          key: 'reachable',
          state: sample.state === 'unreachable' ? 'critical' : 'warning',
          message:
            sample.state === 'unreachable'
              ? `Cannot be reached: ${sample.error}`
              : `Cannot be checked: ${sample.error}`,
        })
      }
      // Nothing was measured, so nothing else is known to have ended.
      return
    }

    this.misses.delete(sample.profileId)
    const bad = new Map(
      sample.findings
        .filter((finding) => finding.state !== 'ok')
        .map((finding) => [finding.key, finding])
    )
    for (const finding of bad.values()) this.raise(sample.profileId, finding)
    for (const alert of [...this.open.values()]) {
      if (alert.profileId === sample.profileId && !bad.has(alert.key)) this.resolve(alert)
    }
  }

  private raise(profileId: string, finding: Finding) {
    const severity = finding.state === 'critical' ? 'critical' : 'warning'
    const key = `${profileId} ${finding.key}`
    const existing = this.open.get(key)
    const alert: Alert = {
      id: existing?.id ?? randomUUID(),
      profileId,
      profileName: this.deps.getProfile(profileId)?.name ?? existing?.profileName ?? profileId,
      key: finding.key,
      severity,
      message: finding.message,
      openedAt: existing?.openedAt ?? new Date(this.now()).toISOString(),
      acknowledgedAt: existing?.acknowledgedAt,
    }
    const worse = existing?.severity === 'warning' && severity === 'critical'
    // Somebody accepted the warning, not what it has become.
    if (worse) alert.acknowledgedAt = undefined
    this.open.set(key, alert)
    this.deps.store.saveAlert(alert)
    if (!existing) this.deps.onAlert(alert, 'opened')
    else if (worse) this.deps.onAlert(alert, 'worse')
  }

  private resolve(alert: Alert) {
    this.open.delete(`${alert.profileId} ${alert.key}`)
    const closed = { ...alert, resolvedAt: new Date(this.now()).toISOString() }
    this.deps.store.saveAlert(closed)
    this.deps.onAlert(closed, 'resolved')
  }

  /** Closes alerts nobody will be told about any more, without announcing it. */
  private resolveAll(profileId: string) {
    for (const [key, alert] of [...this.open]) {
      if (alert.profileId !== profileId) continue
      this.open.delete(key)
      this.deps.store.saveAlert({ ...alert, resolvedAt: new Date(this.now()).toISOString() })
    }
  }

  alerts = (): Alert[] => this.deps.store.alerts()
  openAlerts = (): Alert[] => [...this.open.values()]

  acknowledge(id: string) {
    const found = [...this.open].find(([, alert]) => alert.id === id)
    if (!found) return
    const alert = { ...found[1], acknowledgedAt: new Date(this.now()).toISOString() }
    this.open.set(found[0], alert)
    this.deps.store.saveAlert(alert)
    this.deps.onChange()
  }

  history = (profileId: string, hours: number): HealthSample[] =>
    this.deps.store.history(profileId, new Date(this.now() - hours * 3600_000).toISOString())

  forget(profileId: string) {
    for (const [key, alert] of [...this.open]) {
      if (alert.profileId === profileId) this.open.delete(key)
    }
    this.servers.delete(profileId)
    this.samples.delete(profileId)
    this.misses.delete(profileId)
    this.due.delete(profileId)
    this.deps.store.forget(profileId)
    this.deps.onChange()
  }
}

/** A port on this network. Other routes are opened by the caller. */
export const probeDirect = (profile: Profile): Promise<number> =>
  tryPort(profile.host, profile.port)
