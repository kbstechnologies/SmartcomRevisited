import { z } from 'zod'

/** Health monitoring and inventory: shared shapes and the rules for judging them. */

const Limit = z.object({
  warning: z.number().nonnegative(),
  critical: z.number().nonnegative(),
})
export type Limit = z.infer<typeof Limit>

export const ThresholdsSchema = z.object({
  /** Percent. */
  cpu: Limit.default({ warning: 85, critical: 95 }),
  memory: Limit.default({ warning: 85, critical: 95 }),
  disk: Limit.default({ warning: 80, critical: 90 }),
  /** One-minute load for each processor. */
  load: Limit.default({ warning: 1.5, critical: 3 }),
  /** Milliseconds for one round trip. */
  latency: Limit.default({ warning: 500, critical: 2000 }),
})
export type Thresholds = z.infer<typeof ThresholdsSchema>

const checkBase = {
  id: z.string().min(1),
  name: z.string().trim().min(1, 'Give the check a name'),
}
/** Whether the answer comes from this computer or from the server itself. */
const from = z.enum(['here', 'server']).default('here')

export const CustomCheckSchema = z.discriminatedUnion('kind', [
  z.object({
    ...checkBase,
    kind: z.literal('http'),
    url: z.string().url('Enter a full web address').regex(/^https?:/, 'Use http or https'),
    from,
    expectStatus: z.number().int().min(100).max(599).optional(),
    contains: z.string().optional(),
  }),
  z.object({
    ...checkBase,
    kind: z.literal('tcp'),
    host: z.string().min(1, 'Enter a host'),
    port: z.number().int().min(1).max(65535),
    from,
  }),
  z.object({ ...checkBase, kind: z.literal('service'), unit: z.string().min(1) }),
  z.object({
    ...checkBase,
    kind: z.literal('database'),
    engine: z.enum(['postgres', 'mysql', 'redis', 'mongodb', 'sqlserver']),
    host: z.string().default('127.0.0.1'),
    port: z.number().int().min(1).max(65535).optional(),
  }),
  /** Exit 0 is healthy, 1 a warning, anything else critical, as Nagios plugins do. */
  z.object({ ...checkBase, kind: z.literal('command'), command: z.string().min(1) }),
  z.object({
    ...checkBase,
    kind: z.literal('prometheus'),
    url: z.string().url().regex(/^https?:/, 'Use http or https'),
    query: z.string().min(1),
    limit: Limit,
  }),
])
export type CustomCheck = z.infer<typeof CustomCheckSchema>

export const MIN_INTERVAL = 15

export const MonitorConfigSchema = z.object({
  /** `port` only checks that the port answers, for switches and appliances. */
  mode: z.enum(['off', 'port', 'full']).default('off'),
  intervalSeconds: z.number().int().min(MIN_INTERVAL).max(86_400).default(60),
  thresholds: ThresholdsSchema.default({}),
  checks: z.array(CustomCheckSchema).default([]),
  /** Services expected to be running. Others may be stopped on purpose. */
  watchServices: z.array(z.string()).default([]),
  notify: z.boolean().default(true),
})
export type MonitorConfig = z.infer<typeof MonitorConfigSchema>

export interface DiskUse {
  mount: string
  device: string
  sizeBytes: number
  usedBytes: number
}

export interface HostMetrics {
  uptimeSeconds?: number
  cpuPercent?: number
  memoryPercent?: number
  memoryTotalBytes?: number
  load1?: number
  cpus?: number
  disks: DiskUse[]
  rxBytesPerSecond?: number
  txBytesPerSecond?: number
  failedServices: string[]
}

export interface HostFacts {
  hostname?: string
  os?: string
  version?: string
  kernel?: string
  architecture?: string
  cpuModel?: string
  cpus?: number
  memoryTotalBytes?: number
  disks: DiskUse[]
  interfaces: Array<{ name: string; mac?: string; addresses: string[] }>
  services: string[]
  collectedAt: string
}

export type HealthState = 'ok' | 'warning' | 'critical' | 'unreachable' | 'unknown'

export interface Finding {
  /** Stable name of what was judged, so an alert can open and later close. */
  key: string
  state: 'ok' | 'warning' | 'critical'
  message: string
}

export interface HealthSample {
  profileId: string
  at: string
  state: HealthState
  latencyMs?: number
  metrics?: HostMetrics
  findings: Finding[]
  /** Why there is nothing more to say. */
  error?: string
}

export interface Alert {
  id: string
  profileId: string
  profileName: string
  key: string
  severity: 'warning' | 'critical'
  message: string
  openedAt: string
  resolvedAt?: string
  acknowledgedAt?: string
}

export interface ServerStatus {
  profileId: string
  config: MonitorConfig
  /** The latest check. Absent when never checked. */
  sample?: HealthSample
  /** The latest check is older than it should be. */
  stale: boolean
  checking: boolean
  facts?: HostFacts
  lastConnectedAt?: string
  lastHealthyAt?: string
}

export interface MonitorSettings {
  /** Desktop notifications for new alerts. */
  desktop: boolean
  /** Alerts are also posted here, for a NOC or chat system. Held in the keychain. */
  hasWebhook: boolean
  retentionDays: number
}

const worst = (states: Array<'ok' | 'warning' | 'critical'>): 'ok' | 'warning' | 'critical' =>
  states.includes('critical') ? 'critical' : states.includes('warning') ? 'warning' : 'ok'

export const judge = (value: number, limit: Limit): 'ok' | 'warning' | 'critical' =>
  value >= limit.critical ? 'critical' : value >= limit.warning ? 'warning' : 'ok'

/** What the numbers mean against the limits set for a server. */
export function evaluate(
  config: MonitorConfig,
  latencyMs: number | undefined,
  metrics: HostMetrics | undefined,
  checks: Finding[]
): { state: 'ok' | 'warning' | 'critical'; findings: Finding[] } {
  const { thresholds } = config
  const findings: Finding[] = []
  const add = (key: string, value: number | undefined, limit: Limit, message: string) => {
    if (value !== undefined) findings.push({ key, state: judge(value, limit), message })
  }

  add('latency', latencyMs, thresholds.latency, `Answers in ${Math.round(latencyMs ?? 0)} ms`)
  if (metrics) {
    const { cpuPercent, memoryPercent, load1, cpus } = metrics
    add('cpu', cpuPercent, thresholds.cpu, `CPU at ${Math.round(cpuPercent ?? 0)}%`)
    add('memory', memoryPercent, thresholds.memory, `Memory at ${Math.round(memoryPercent ?? 0)}%`)
    if (load1 !== undefined && cpus) {
      add('load', load1 / cpus, thresholds.load, `Load ${load1} on ${cpus} processors`)
    }
    for (const disk of metrics.disks) {
      const percent = (disk.usedBytes / disk.sizeBytes) * 100
      const message = `${disk.mount} is ${Math.round(percent)}% full`
      add(`disk:${disk.mount}`, percent, thresholds.disk, message)
    }
    const watched = new Set(config.watchServices)
    for (const unit of metrics.failedServices) {
      if (watched.has(unit)) continue // Judged by its own check, more severely.
      findings.push({ key: `failed:${unit}`, state: 'warning', message: `${unit} has failed` })
    }
  }
  findings.push(...checks)
  return { state: worst(findings.map((finding) => finding.state)), findings }
}

/** A check is stale after missing two turns, with a minute's grace. */
export const isStale = (config: MonitorConfig, at: string | undefined, now: number): boolean =>
  config.mode !== 'off' &&
  at !== undefined &&
  now - Date.parse(at) > config.intervalSeconds * 2000 + 60_000

export function formatUptime(seconds: number): string {
  const days = Math.floor(seconds / 86_400)
  const hours = Math.floor((seconds % 86_400) / 3600)
  if (days > 0) return `${days}d ${hours}h`
  const minutes = Math.floor((seconds % 3600) / 60)
  return hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`
}
