import http from 'http'
import type { AddressInfo } from 'net'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  evaluate,
  isStale,
  MonitorConfigSchema,
  type Alert,
  type HealthSample,
  type MonitorConfig,
} from '../../src/shared/monitor'
import type { Profile } from '../../src/shared/types'
import { runChecks } from './checks'
import { NotUnderstoodError, parseDisks, parseFacts, parseMetrics } from './collect'
import { MonitorService, type MonitorDeps } from './monitor-service'

const METRICS = `banner text
@@uname
Linux
@@uptime
93784.12 1000.0
@@cpus
4
@@load
0.50 0.40 0.30 1/200 999
@@mem
MemTotal:       8000000 kB
MemFree:         500000 kB
MemAvailable:   2000000 kB
@@disk
Filesystem     1024-blocks      Used Available Capacity Mounted on
/dev/sda1         100000000  85000000  10000000      90% /
tmpfs               1000000         0   1000000       0% /dev/shm
/dev/loop3            55000     55000         0     100% /snap/core/1
/dev/sdb1         200000000  20000000 180000000      10% /srv/my data
@@failed
nginx.service loaded failed failed A web server
@@stat1
cpu  100 0 100 800 0 0 0 0 0 0
@@net1
    lo: 999 1 0 0 0 0 0 0 999 1 0 0 0 0 0 0
  eth0: 1000 1 0 0 0 0 0 0 2000 1 0 0 0 0 0 0
@@stat2
cpu  150 0 125 825 0 0 0 0 0 0
@@net2
    lo: 9999 1 0 0 0 0 0 0 9999 1 0 0 0 0 0 0
  eth0: 1500 1 0 0 0 0 0 0 2250 1 0 0 0 0 0 0
@@end
`

describe('reading a server', () => {
  it('works out rates, use and failures', () => {
    const metrics = parseMetrics(METRICS)
    expect(metrics).toMatchObject({
      uptimeSeconds: 93784.12,
      cpus: 4,
      load1: 0.5,
      cpuPercent: 75,
      memoryPercent: 75,
      rxBytesPerSecond: 500,
      txBytesPerSecond: 250,
      failedServices: ['nginx'],
    })
    expect(metrics.disks.map((d) => d.mount)).toEqual(['/', '/srv/my data'])
    expect(metrics.disks[0].usedBytes / metrics.disks[0].sizeBytes).toBeCloseTo(0.895, 2)
  })

  it('leaves out what a host does not say', () => {
    const metrics = parseMetrics('@@uname\nFreeBSD\n@@load\n 1:00 up 1 day, load averages: 1.25, 1.0\n@@end\n')
    expect(metrics.load1).toBe(1.25)
    expect(metrics.cpuPercent).toBeUndefined()
    expect(metrics.disks).toEqual([])
  })

  it('recognises a device that is not a shell', () => {
    expect(() => parseMetrics('Invalid input: export')).toThrow(NotUnderstoodError)
  })

  it('keeps a container root and drops its mounts', () => {
    const disks = parseDisks([
      'overlay 100 50 50 50% /',
      '/dev/sdc 100 50 50 50% /etc/hosts',
      'tmpfs 100 0 100 0% /run',
    ])
    expect(disks.map((d) => d.mount)).toEqual(['/'])
  })

  it('collects an inventory', () => {
    const facts = parseFacts(`@@hostname
web1.example.com
@@uname
Linux
6.1.0
x86_64
@@os
PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"
VERSION_ID="12"
@@cpu
model name	: Fancy CPU
@@links
2: eth0@if5: <UP> mtu 1500 \\    link/ether aa:bb:cc:dd:ee:ff brd ff:ff:ff:ff:ff:ff
@@addresses
1: lo    inet 127.0.0.1/8 scope host lo
2: eth0    inet 10.0.0.5/24 brd 10.0.0.255 scope global eth0
2: eth0    inet6 fe80::1/64 scope link
@@services
ssh.service enabled enabled
getty@.service enabled enabled
@@end`)
    expect(facts).toMatchObject({
      hostname: 'web1.example.com',
      os: 'Debian GNU/Linux 12 (bookworm)',
      version: '12',
      cpuModel: 'Fancy CPU',
      interfaces: [
        { name: 'eth0', mac: 'aa:bb:cc:dd:ee:ff', addresses: ['10.0.0.5/24', 'fe80::1/64'] },
      ],
      services: ['ssh'],
    })
  })
})

describe('judging', () => {
  const config = MonitorConfigSchema.parse({ mode: 'full', intervalSeconds: 60 })
  it('applies limits and says which thing is wrong', () => {
    const result = evaluate(config, 20, parseMetrics(METRICS), [])
    expect(result.state).toBe('warning')
    expect(result.findings.filter((f) => f.state !== 'ok').map((f) => f.key)).toEqual([
      'disk:/',
      'failed:nginx',
    ])
  })
  it('notices when checks stop arriving', () => {
    const at = new Date(0).toISOString()
    expect(isStale(config, at, 170_000)).toBe(false)
    expect(isStale(config, at, 190_000)).toBe(true)
    expect(isStale({ ...config, mode: 'off' }, at, 1e9)).toBe(false)
  })
})

describe('checks from here', () => {
  const server = http.createServer((req, res) => {
    if (req.url?.startsWith('/prom/api/v1/query')) {
      res.end(JSON.stringify({ data: { resultType: 'vector', result: [{ value: [0, '7'] }] } }))
    } else {
      res.statusCode = req.url === '/bad' ? 500 : 200
      res.end('all good')
    }
  })
  let base: string
  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })
  afterAll(() => void server.close())

  it('reports web, port and Prometheus results', async () => {
    const web = { kind: 'http' as const, from: 'here' as const, id: 'a', name: 'Site' }
    const port = Number(new URL(base).port)
    const found = await runChecks(
      [
        { ...web, url: base, contains: 'good' },
        { ...web, url: base, contains: 'missing' },
        { ...web, url: `${base}/bad` },
        { ...web, url: `${base}/bad`, expectStatus: 500 },
        { kind: 'tcp', id: 'b', name: 'Port', host: '127.0.0.1', port, from: 'here' },
        { kind: 'tcp', id: 'b', name: 'Port', host: '127.0.0.1', port: 1, from: 'here' },
        { kind: 'prometheus', id: 'c', name: 'Queue', url: `${base}/prom`, query: 'x', limit: { warning: 5, critical: 9 } },
        { kind: 'command', id: 'd', name: 'Script', command: 'true' },
      ],
      null
    )
    expect(found.map((f) => f.state)).toEqual([
      'ok', 'critical', 'critical', 'ok', 'ok', 'critical', 'warning', 'critical',
    ])
    expect(found[6].message).toBe('Queue: 7')
    expect(found[7].message).toMatch(/full connection/)
  })
})

describe('MonitorService', () => {
  let now = 0
  let probe: () => Promise<number>
  let samples: HealthSample[]
  const events: string[] = []
  let saved: Map<string, Alert>
  let exists = true
  const make = (config: Partial<MonitorConfig> = {}) => {
    const deps: MonitorDeps = {
      store: {
        servers: () =>
          new Map([['a', { config: MonitorConfigSchema.parse({ mode: 'port', ...config }) }]]),
        saveConfig: vi.fn(),
        saveFacts: vi.fn(),
        connected: vi.fn(),
        addSample: (sample) => void samples.push(sample),
        latest: () => new Map(),
        history: () => samples,
        prune: vi.fn(),
        alerts: () => [...saved.values()],
        saveAlert: (alert) => void saved.set(alert.id, alert),
        forget: vi.fn(),
      },
      getProfile: () => (exists ? ({ id: 'a', name: 'Web' } as Profile) : null),
      withClient: () => Promise.reject(new Error('not used')) as never,
      probe: () => probe(),
      isRefusal: (error) => (error as Error).name === 'Refused',
      onChange: () => undefined,
      onAlert: (alert, change) => void events.push(`${change} ${alert.key} ${alert.severity}`),
      retentionDays: () => 7,
      now: () => now,
    }
    return new MonitorService(deps)
  }
  beforeEach(() => {
    now = 1_000_000
    samples = []
    events.length = 0
    saved = new Map()
    exists = true
    probe = async () => 5
  })

  it('waits for a second miss, tells once, and says when it is over', async () => {
    const monitor = make()
    await monitor.check('a')
    expect(monitor.status('a').sample?.state).toBe('ok')
    probe = () => Promise.reject(new Error('ECONNREFUSED'))
    await monitor.check('a')
    expect(monitor.status('a').sample?.state).toBe('unreachable')
    expect(events).toEqual([])
    await monitor.check('a')
    await monitor.check('a')
    expect(events).toEqual(['opened reachable critical'])
    probe = async () => 5
    await monitor.check('a')
    expect(events.at(-1)).toBe('resolved reachable critical')
    expect(monitor.openAlerts()).toEqual([])
  })

  it('says a refused sign-in is not an outage', async () => {
    const monitor = make()
    probe = () => Promise.reject(Object.assign(new Error('Rejected'), { name: 'Refused' }))
    expect((await monitor.check('a')).state).toBe('unknown')
  })

  it('reopens an accepted warning when it gets worse', async () => {
    const monitor = make()
    probe = async () => 700
    await monitor.check('a')
    monitor.acknowledge(monitor.openAlerts()[0].id)
    await monitor.check('a')
    expect(monitor.openAlerts()[0].acknowledgedAt).toBeDefined()
    probe = async () => 5000
    await monitor.check('a')
    expect(events).toEqual(['opened latency warning', 'worse latency critical'])
    expect(monitor.openAlerts()[0].acknowledgedAt).toBeUndefined()
  })

  it('remembers open alerts across a restart instead of repeating them', async () => {
    probe = async () => 700
    await make().check('a')
    await make().check('a')
    expect(events).toEqual(['opened latency warning'])
  })

  it('checks on schedule, once at a time', async () => {
    let release = () => undefined as void
    const slow = vi.fn(() => new Promise<number>((resolve) => (release = () => resolve(5))))
    probe = slow
    const monitor = make({ intervalSeconds: 60 })
    monitor.tick()
    monitor.tick()
    await vi.waitFor(() => expect(slow).toHaveBeenCalledTimes(1))
    release()
    await vi.waitFor(() => expect(samples).toHaveLength(1))
    now += 30_000
    monitor.tick()
    expect(slow).toHaveBeenCalledTimes(1)
    now += 40_000
    monitor.tick()
    expect(slow).toHaveBeenCalledTimes(2)
    release()
  })

  it('keeps nothing about a server deleted during its check', async () => {
    const monitor = make()
    probe = async () => {
      exists = false
      return 5
    }
    await monitor.check('a')
    expect(samples).toEqual([])
  })

  it('does not raise alarms for a server that is not watched', async () => {
    const monitor = make({ mode: 'off' })
    await monitor.check('a')
    await monitor.check('a')
    expect(samples.map((s) => s.state)).toEqual(['unreachable', 'unreachable'])
    expect(events).toEqual([])
  })
})
