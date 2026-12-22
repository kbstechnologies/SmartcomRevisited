import net from 'net'
import { Client } from 'ssh2'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { LogFollowEvent } from '../src/shared/services'
import { runChecks } from './monitor/checks'
import { FACTS_SCRIPT, METRICS_SCRIPT, parseFacts, parseMetrics } from './monitor/collect'
import { execOn } from './remote-exec'
import {
  controlService,
  describeService,
  listServices,
  LogFollower,
  readLog,
} from './service-manager'

/** Against the systemd container: `npm run testserver:up`. */
describe('a real server with systemd', () => {
  let client: Client
  let available = false

  beforeAll(async () => {
    const reachable = await new Promise<boolean>((resolve) => {
      const probe = net.connect(2225, '127.0.0.1')
      probe.once('error', () => resolve(false))
      probe.once('connect', () => {
        probe.destroy()
        resolve(true)
      })
    })
    if (!reachable && process.env.SMARTCOM_SSH_TESTS !== '1') return
    client = new Client()
    await new Promise<void>((resolve, reject) => {
      client.once('ready', () => resolve()).once('error', reject)
      client.connect({ host: '127.0.0.1', port: 2225, username: 'testuser', password: 'testpass' })
    })
    available = true
  })
  afterAll(() => void client?.end())

  it('reports health and inventory', async (ctx) => {
    if (!available) ctx.skip()
    const [metrics, facts] = await Promise.all([
      execOn(client, METRICS_SCRIPT).then((r) => parseMetrics(r.stdout)),
      execOn(client, FACTS_SCRIPT).then((r) => parseFacts(r.stdout)),
    ])
    expect(metrics.failedServices).toContain('broken')
    expect(metrics.cpuPercent).toBeGreaterThanOrEqual(0)
    expect(metrics.memoryPercent).toBeGreaterThan(0)
    expect(metrics.uptimeSeconds).toBeGreaterThan(0)
    expect(metrics.rxBytesPerSecond).toBeGreaterThanOrEqual(0)
    expect(metrics.disks.map((d) => d.mount)).toContain('/')
    expect(facts.os).toMatch(/Ubuntu 24.04/)
    expect(facts.interfaces.some((i) => i.addresses.length > 0 && i.mac)).toBe(true)
    expect(facts.services).toContain('demo')
  })

  it('lists services, failed ones first', async (ctx) => {
    if (!available) ctx.skip()
    const services = await listServices(client)
    expect(services[0]).toMatchObject({ name: 'broken', state: 'failed', startup: 'enabled' })
    expect(services.find((s) => s.name === 'demo')).toMatchObject({
      state: 'running',
      description: 'SmartCOM demo service',
    })
    const described = await describeService(client, 'demo')
    expect(described.config).toContain('ExecStart=')
    expect(described.configPath).toBe('/etc/systemd/system/demo.service')
  })

  it('controls a service only with the right password', async (ctx) => {
    if (!available) ctx.skip()
    const pid = async () =>
      (await execOn(client, 'systemctl show -p MainPID --value demo')).stdout.trim()
    const before = await pid()
    expect(await controlService(client, 'demo', 'restart')).toMatchObject({ needsPassword: true })
    expect(await controlService(client, 'demo', 'restart', 'wrong')).toMatchObject({
      ok: false,
      needsPassword: true,
    })
    expect(await pid()).toBe(before)
    expect(await controlService(client, 'demo', 'restart', 'testpass')).toMatchObject({ ok: true })
    expect(await pid()).not.toBe(before)
    expect(await controlService(client, 'nothing', 'start', 'testpass')).toMatchObject({ ok: false })
    await expect(controlService(client, 'x; reboot', 'start')).rejects.toThrow(/service name/)
    await expect(controlService(client, '--now', 'stop')).rejects.toThrow(/service name/)
  }, 20_000)

  it('follows a log and leaves nothing running afterwards', async (ctx) => {
    if (!available) ctx.skip()
    await execOn(client, 'echo first > ~/app.log')
    const events: LogFollowEvent[] = []
    const follower = new LogFollower(
      (_id, work) => work(client),
      (event) => void events.push(event)
    )
    const text = () => events.map((e) => e.text ?? '').join('')
    const until = async (test: () => boolean) => {
      for (let i = 0; i < 60 && !test(); i++) await new Promise((r) => setTimeout(r, 50))
      expect(test()).toBe(true)
    }
    const id = follower.start('x', { kind: 'file', path: '/home/testuser/app.log' })
    await until(() => text().includes('first'))
    await execOn(client, 'echo second >> ~/app.log')
    await until(() => text().includes('second'))
    follower.stop(id)
    await until(() => events.at(-1)?.ended === true)
    expect((await execOn(client, 'pgrep -c tail')).stdout.trim()).toBe('0')
    await expect(readLog(client, { kind: 'file', path: '/nope' }, 5)).rejects.toThrow(/No such file/)
  })

  it('runs checks on the server', async (ctx) => {
    if (!available) ctx.skip()
    const base = { id: 'x', name: 'n' }
    const found = await runChecks(
      [
        { ...base, kind: 'service', unit: 'demo' },
        { ...base, kind: 'service', unit: 'broken' },
        { ...base, kind: 'tcp', from: 'server', host: '127.0.0.1', port: 22 },
        { ...base, kind: 'tcp', from: 'server', host: '127.0.0.1', port: 9 },
        { ...base, kind: 'command', command: 'echo low; exit 1' },
        { ...base, kind: 'database', engine: 'postgres', host: '127.0.0.1', port: 22 },
        { ...base, kind: 'http', from: 'server', url: 'http://127.0.0.1:9/' },
      ],
      client
    )
    expect(found.map((f) => f.state)).toEqual([
      'ok', 'critical', 'ok', 'critical', 'warning', 'ok', 'critical',
    ])
    expect(found[1].message).toContain('failed')
    expect(found[4].message).toBe('n: low')
  })
})
