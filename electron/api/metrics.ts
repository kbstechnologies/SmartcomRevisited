import type { AccessToken } from '../../src/shared/access'
import type { ApiHost } from './api-tools'

const label = (value: string) =>
  value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')

/** What is known about each server, for Prometheus to collect. */
export function renderMetrics(host: ApiHost, token: AccessToken): string {
  const families = new Map<string, { help: string; lines: string[] }>()
  const add = (
    name: string,
    help: string,
    labels: Record<string, string | undefined>,
    value: number | undefined
  ) => {
    if (value === undefined || !Number.isFinite(value)) return
    const family = families.get(name) ?? { help, lines: [] }
    families.set(name, family)
    const text = Object.entries(labels)
      .filter(([, item]) => item)
      .map(([key, item]) => `${key}="${label(item!)}"`)
      .join(',')
    family.lines.push(`smartcom_${name}{${text}} ${value}`)
  }

  const names = new Map<string, string>()
  for (const profile of host.servers(token)) {
    names.set(profile.id!, profile.name)
    const { config, sample, stale } = host.status(profile.id!)
    if (config.mode === 'off' || !sample) continue
    const { company, environment, role } = profile.details
    const labels = { server: profile.name, id: profile.id, company, environment, role }
    const state = sample.state
    add('up', '1 when the server answered its last check', labels, state === 'unreachable' ? 0 : 1)
    add('stale', '1 when checks have stopped arriving', labels, stale ? 1 : 0)
    add(
      'state',
      '0 healthy, 1 warning, 2 critical, 3 unreachable, 4 cannot be checked',
      labels,
      { ok: 0, warning: 1, critical: 2, unreachable: 3, unknown: 4 }[state]
    )
    add('last_check_timestamp_seconds', 'When it was last checked', labels, Date.parse(sample.at) / 1000)
    add('latency_seconds', 'Round trip to the server', labels, sample.latencyMs && sample.latencyMs / 1000)
    // Old numbers would look current to whatever collects them.
    if (stale || !sample.metrics) continue
    const m = sample.metrics
    add('uptime_seconds', 'Time since the server started', labels, m.uptimeSeconds)
    add('cpu_percent', 'Processor use', labels, m.cpuPercent)
    add('memory_percent', 'Memory use', labels, m.memoryPercent)
    add('load1', 'Load over one minute', labels, m.load1)
    add('receive_bytes_per_second', 'Network traffic in', labels, m.rxBytesPerSecond)
    add('transmit_bytes_per_second', 'Network traffic out', labels, m.txBytesPerSecond)
    add('failed_services', 'Services that have failed', labels, m.failedServices.length)
    for (const disk of m.disks) {
      const mount = { ...labels, mount: disk.mount }
      add('disk_used_bytes', 'Storage in use', mount, disk.usedBytes)
      add('disk_size_bytes', 'Storage that can be used', mount, disk.sizeBytes)
    }
  }
  for (const alert of host.alerts()) {
    if (alert.resolvedAt || !names.has(alert.profileId)) continue
    const { key, severity } = alert
    add('alert', 'An open alert', { server: names.get(alert.profileId), check: key, severity }, 1)
  }

  return [...families]
    .map(
      ([name, { help, lines }]) =>
        `# HELP smartcom_${name} ${help}\n# TYPE smartcom_${name} gauge\n${lines.join('\n')}\n`
    )
    .join('')
}
