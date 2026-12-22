import type { DiskUse, HostFacts, HostMetrics } from '../../src/shared/monitor'

/**
 * What is asked of a server, and how the answer is read.
 *
 * One POSIX script on one channel: no terminal, no files written, nothing
 * installed, and nothing that needs more rights than signing in. Whatever a
 * host lacks is simply missing from the answer.
 */

const section = (name: string, command: string) => `echo '@@${name}'; { ${command}; } 2>/dev/null`

/** Processor and network counters are read twice, a second apart, to get rates. */
export const METRICS_SCRIPT = [
  'export LC_ALL=C PATH="$PATH:/usr/sbin:/sbin"',
  section('uname', 'uname -s'),
  section('uptime', 'cat /proc/uptime'),
  section('cpus', 'getconf _NPROCESSORS_ONLN || nproc'),
  section('load', 'cat /proc/loadavg || uptime'),
  section('mem', 'cat /proc/meminfo'),
  section('disk', 'df -kP'),
  section('failed', 'systemctl list-units --failed --type=service --no-legend --plain --no-pager'),
  section('stat1', 'head -n 1 /proc/stat'),
  section('net1', 'cat /proc/net/dev'),
  'sleep 1',
  section('stat2', 'head -n 1 /proc/stat'),
  section('net2', 'cat /proc/net/dev'),
  "echo '@@end'",
].join('\n')

export const FACTS_SCRIPT = [
  'export LC_ALL=C PATH="$PATH:/usr/sbin:/sbin"',
  section('hostname', 'hostname -f || hostname'),
  section('uname', 'uname -s; uname -r; uname -m'),
  section('os', 'cat /etc/os-release || sw_vers'),
  section('cpu', 'cat /proc/cpuinfo'),
  section('cpus', 'getconf _NPROCESSORS_ONLN || nproc'),
  section('mem', 'cat /proc/meminfo'),
  section('disk', 'df -kP'),
  section('addresses', 'ip -o addr show || ifconfig'),
  section('links', 'ip -o link show'),
  section(
    'services',
    'systemctl list-unit-files --type=service --no-legend --no-pager || ls /etc/init.d'
  ),
  "echo '@@end'",
].join('\n')

function sections(output: string): Map<string, string[]> {
  const found = new Map<string, string[]>()
  let current: string[] = []
  for (const line of output.split(/\r?\n/)) {
    if (line.startsWith('@@')) found.set(line.slice(2), (current = []))
    else if (line.trim()) current.push(line)
  }
  return found
}

/** Not storage anybody runs out of: kernel views, and images that are always full. */
const PSEUDO =
  /^(tmpfs|devtmpfs|udev|overlay|shm|none|proc|sysfs|cgroup\S*|devfs|map|efivarfs|\/dev\/loop\d+)$/

export function parseDisks(lines: string[] = []): DiskUse[] {
  const disks: DiskUse[] = []
  for (const line of lines) {
    const match = /^(.+?)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+\d+%\s+(\/.*)$/.exec(line)
    if (!match) continue
    const [, device, size, used, available, mount] = match
    if (Number(size) === 0) continue
    // A container's root is an overlay, and is still the disk it lives on.
    if (PSEUDO.test(device) && !(device === 'overlay' && mount === '/')) continue
    if (/^\/(proc|sys|dev|run|snap)(\/|$)/.test(mount)) continue
    if (/^\/etc\/(hosts|hostname|resolv\.conf)$/.test(mount)) continue
    disks.push({
      device,
      mount,
      // What people can use: root's reserve makes "full" arrive before size.
      sizeBytes: (Number(used) + Math.max(0, Number(available))) * 1024,
      usedBytes: Number(used) * 1024,
    })
  }
  return disks.filter((disk) => disk.sizeBytes > 0)
}

function parseMemory(lines: string[] = []): { total?: number; percent?: number } {
  const values = new Map<string, number>()
  for (const line of lines) {
    const match = /^(\w+):\s+(\d+) kB/.exec(line)
    if (match) values.set(match[1], Number(match[2]) * 1024)
  }
  const total = values.get('MemTotal')
  if (!total) return {}
  // Kernels before 3.14 have no MemAvailable; caches can be given back.
  const available =
    values.get('MemAvailable') ??
    (values.get('MemFree') ?? 0) + (values.get('Buffers') ?? 0) + (values.get('Cached') ?? 0)
  return { total, percent: ((total - available) / total) * 100 }
}

const cpuTimes = (line: string | undefined): { busy: number; total: number } | null => {
  // user nice system idle iowait irq softirq steal; guest time is already in user.
  const parts = line?.trim().split(/\s+/).slice(1, 9).map(Number)
  if (!parts || parts.length < 4 || parts.some(Number.isNaN)) return null
  const total = parts.reduce((sum, part) => sum + part, 0)
  return { total, busy: total - parts[3] - (parts[4] ?? 0) }
}

const netTotals = (lines: string[] = []): { rx: number; tx: number } | null => {
  let rx = 0
  let tx = 0
  let seen = false
  for (const line of lines) {
    const match = /^\s*([^:\s]+):\s*(.+)$/.exec(line)
    // Virtual interfaces would count the same traffic twice.
    if (!match || /^(lo|docker|veth|br-|virbr|cni|flannel|cali|tun|tap)/.test(match[1])) continue
    const numbers = match[2].trim().split(/\s+/).map(Number)
    if (numbers.length < 16) continue
    seen = true
    rx += numbers[0]
    tx += numbers[8]
  }
  return seen ? { rx, tx } : null
}

const numberOf = (text: string | undefined): number | undefined => {
  const value = Number.parseFloat(text ?? '')
  return Number.isFinite(value) ? value : undefined
}

export class NotUnderstoodError extends Error {}

const read = (output: string) => {
  const parts = sections(output)
  // A switch's command line, a forced command or a login menu answers otherwise.
  if (!parts.has('end') || !parts.get('uname')?.length) {
    throw new NotUnderstoodError(
      'This device does not run standard shell commands. Watch only its port instead.'
    )
  }
  return parts
}

export function parseMetrics(output: string): HostMetrics {
  const parts = read(output)
  const memory = parseMemory(parts.get('mem'))
  const [before, after] = ['stat1', 'stat2'].map((name) => cpuTimes(parts.get(name)?.[0]))
  const [netBefore, netAfter] = ['net1', 'net2'].map((name) => netTotals(parts.get(name)))
  const load = parts.get('load')?.[0]
  const rate = (a?: number, b?: number) =>
    a !== undefined && b !== undefined && b >= a ? b - a : undefined

  return {
    uptimeSeconds: numberOf(parts.get('uptime')?.[0]),
    cpus: numberOf(parts.get('cpus')?.[0]),
    load1: numberOf(/averages?:\s*([\d.]+)/.exec(load ?? '')?.[1] ?? load),
    memoryPercent: memory.percent,
    memoryTotalBytes: memory.total,
    cpuPercent:
      before && after && after.total > before.total
        ? ((after.busy - before.busy) / (after.total - before.total)) * 100
        : undefined,
    disks: parseDisks(parts.get('disk')),
    rxBytesPerSecond: rate(netBefore?.rx, netAfter?.rx),
    txBytesPerSecond: rate(netBefore?.tx, netAfter?.tx),
    failedServices: (parts.get('failed') ?? [])
      .map((line) => /(\S+)\.service\s/.exec(line)?.[1])
      .filter((name): name is string => Boolean(name)),
  }
}

export function parseFacts(output: string, now: Date = new Date()): HostFacts {
  const parts = read(output)
  const release = new Map<string, string>()
  for (const line of parts.get('os') ?? []) {
    const match = /^([A-Za-z_]+)[=:]\s*"?(.*?)"?$/.exec(line)
    if (match) release.set(match[1], match[2])
  }
  const [system, kernel, architecture] = parts.get('uname') ?? []

  const interfaces = new Map<string, { name: string; mac?: string; addresses: string[] }>()
  const nic = (name: string) => {
    const known = interfaces.get(name) ?? { name, addresses: [] as string[] }
    interfaces.set(name, known)
    return known
  }
  for (const line of parts.get('links') ?? []) {
    const name = /^\d+:\s+([^:@\s]+)/.exec(line)?.[1]
    if (name) nic(name).mac = /link\/ether (\S+)/.exec(line)?.[1]
  }
  let bsdName = ''
  for (const line of parts.get('addresses') ?? []) {
    const linux = /^\d+:\s+(\S+)\s+inet6?\s+(\S+)/.exec(line)
    if (linux) {
      nic(linux[1]).addresses.push(linux[2])
      continue
    }
    bsdName = /^(\S+?):? /.exec(line)?.[1] ?? bsdName
    const address = /^\s+inet6?\s+(?:addr:)?\s*([^\s%]+)/.exec(line)?.[1]
    if (address && bsdName) nic(bsdName).addresses.push(address)
  }

  const cpuModel = (parts.get('cpu') ?? [])
    .map((line) => /^(?:model name|Model|Hardware)\s*:\s*(.+)$/.exec(line)?.[1])
    .find(Boolean)

  return {
    hostname: parts.get('hostname')?.[0]?.trim(),
    os: release.get('PRETTY_NAME') ?? release.get('NAME') ?? release.get('ProductName') ?? system,
    version: release.get('VERSION_ID') ?? release.get('ProductVersion'),
    kernel: kernel && `${system} ${kernel}`,
    architecture,
    cpuModel,
    cpus: numberOf(parts.get('cpus')?.[0]),
    memoryTotalBytes: parseMemory(parts.get('mem')).total,
    disks: parseDisks(parts.get('disk')),
    interfaces: [...interfaces.values()].filter((item) => item.name !== 'lo'),
    services: (parts.get('services') ?? [])
      .map((line) => line.trim().split(/\s+/)[0].replace(/\.service$/, ''))
      .filter((name) => name && !name.endsWith('@')),
    collectedAt: now.toISOString(),
  }
}
