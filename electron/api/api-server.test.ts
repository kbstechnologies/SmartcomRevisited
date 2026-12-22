import http from 'http'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { TokenInputSchema, type AccessToken, type TokenInput } from '../../src/shared/access'
import { ProfileSchema, type Profile } from '../../src/shared/types'
import { ApiServer } from './api-server'
import { ApiError, jsonSchema, TOOLS, type ApiHost } from './api-tools'
import { TokenStore } from './tokens'

const profile = (id: string, details: object = {}): Profile => ({
  ...ProfileSchema.parse({ name: id, host: `${id}.example`, username: 'ops', authMethod: 'agent', details }),
  id,
})
const web = profile('web', { environment: 'staging', company: 'Acme' })
const db = profile('db', { environment: 'production', notes: 'password=hunter2' })
const all = [web, db]

let host: { [K in keyof ApiHost]: Mock<any[], any> }
let audit: Mock<any[], any>
let tokens: TokenStore
let server: ApiServer

const run = (id: string, profileId: string) => ({
  id,
  taskName: id,
  status: 'success',
  servers: [{ profileId, name: profileId, status: 'success', steps: [{ output: 'fine' }] }],
})

beforeEach(async () => {
  let stored: never[] | null = null
  tokens = new TokenStore(
    () => stored,
    (value) => void (stored = value as never[])
  )
  host = {
    servers: vi.fn((token: AccessToken) =>
      all.filter((p) => token.scope.kind === 'all' || token.scope.profileIds.includes(p.id!))
    ),
    groups: vi.fn(() => []),
    status: vi.fn((id: string) => ({
      profileId: id,
      config: { mode: 'full' },
      stale: false,
      checking: false,
      sample: {
        at: '2026-12-22T10:00:00.000Z',
        state: 'ok',
        latencyMs: 20,
        findings: [],
        metrics: {
          cpuPercent: 12.5,
          failedServices: [],
          disks: [{ mount: '/a"b', sizeBytes: 10, usedBytes: 5 }],
        },
      },
    })),
    check: vi.fn(async () => ({ state: 'ok' })),
    history: vi.fn(() => []),
    alerts: vi.fn(() => [
      { profileId: 'web', key: 'disk', severity: 'warning' },
      { profileId: 'db', key: 'cpu', severity: 'critical' },
    ]),
    sessions: vi.fn(() => []),
    services: vi.fn(async () => []),
    control: vi.fn(async () => ({ ok: true, output: '' })),
    log: vi.fn(async () => 'login with password=hunter2'),
    tasks: vi.fn(() => [
      { task: { id: 't1', name: 'Tidy', action: { kind: 'commands' }, variables: [] } },
      { task: { id: 't2', name: 'Mirror', action: { kind: 'sync' }, variables: [] } },
    ]),
    task: vi.fn(),
    runs: vi.fn(() => [run('r-web', 'web'), run('r-db', 'db')]),
    run: vi.fn((id: string) => (id === 'r-db' ? run('r-db', 'db') : null)),
    runTask: vi.fn(async () => 'run-1'),
    runCommand: vi.fn(async () => 'run-2'),
    saveConnection: vi.fn((p: Profile) => ({ ...p, id: p.id ?? 'new' })),
    saveGroup: vi.fn(),
    approve: vi.fn(async () => undefined),
  }
  audit = vi.fn()
  server = new ApiServer({
    host: host as unknown as ApiHost,
    tokens,
    version: '1.9.0',
    audit: audit as never,
  })
  await server.start(0)
})
afterEach(() => server.stop())

const token = (input: Partial<TokenInput>) =>
  tokens.create(
    TokenInputSchema.parse({ name: 'bot', permissions: ['servers:read'], scope: { kind: 'all' }, ...input })
  ).secret

function send(
  method: string,
  path: string,
  options: { token?: string; body?: unknown; headers?: Record<string, string> } = {}
): Promise<{ status: number; body: any; text: string }> {
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        host: '127.0.0.1',
        port: server.port!,
        method,
        path,
        headers: {
          ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
          ...options.headers,
        },
      },
      (response) => {
        let text = ''
        response.on('data', (chunk) => (text += chunk))
        response.on('end', () => {
          let body: unknown
          try {
            body = JSON.parse(text)
          } catch {
            body = undefined
          }
          resolve({ status: response.statusCode!, body, text })
        })
      }
    )
    request.on('error', reject)
    request.end(options.body === undefined ? undefined : JSON.stringify(options.body))
  })
}

describe('getting in', () => {
  it('needs a token that is real and not expired', async () => {
    expect((await send('GET', '/v1/servers')).status).toBe(401)
    expect((await send('GET', '/v1/servers', { token: 'sc_wrong' })).status).toBe(401)
    const old = token({ expiresAt: '2020-01-01T00:00:00.000Z' })
    expect((await send('GET', '/v1/servers', { token: old })).status).toBe(401)
    expect((await send('GET', '/v1/servers', { token: token({}) })).status).toBe(200)
    expect(JSON.stringify(tokens.list())).not.toContain('hash')
  })

  it('refuses web pages and addresses that only resolve here', async () => {
    const good = token({})
    const page = await send('GET', '/v1/servers', { token: good, headers: { origin: 'https://evil.example' } })
    expect(page.status).toBe(403)
    const rebound = await send('GET', '/v1/servers', { token: good, headers: { host: 'evil.example' } })
    expect(rebound.status).toBe(403)
  })

  it('stops listening to a stream of bad tokens', async () => {
    for (let n = 0; n < 20; n++) await send('GET', '/v1/servers', { token: 'bad' })
    expect((await send('GET', '/v1/servers', { token: token({}) })).status).toBe(429)
  })

  it('refuses bodies that are too large or not JSON', async () => {
    const good = token({ permissions: ['commands:run'] })
    const big = await send('POST', '/v1/commands/run', { token: good, body: 'x'.repeat(300_000) })
    expect(big.status).toBe(413)
    const list = await send('POST', '/v1/commands/run', { token: good, body: [] })
    expect(list.status).toBe(400)
  })
})

describe('what a token may do', () => {
  it('checks the permission of every tool', async () => {
    const none = token({ permissions: ['metrics:read'] })
    for (const tool of TOOLS) {
      const [method, path] = tool.rest.split(' ')
      const reply = await send(method, path.replace(/:\w+/g, 'web'), { token: none, body: method === 'POST' ? {} : undefined })
      expect([tool.name, reply.status]).toEqual([tool.name, 403])
    }
    expect((await send('GET', '/metrics', { token: token({}) })).status).toBe(403)
  })

  it('does not reveal servers outside its reach', async () => {
    const some = token({
      permissions: ['servers:read', 'automation:read', 'alerts:read', 'metrics:read', 'services:control'],
      scope: { kind: 'some', profileIds: ['web'], groupIds: [] },
    })
    const list = await send('GET', '/v1/servers', { token: some })
    expect(list.body.data.map((s: { name: string }) => s.name)).toEqual(['web'])
    const [hidden, missing] = await Promise.all([
      send('GET', '/v1/servers/db', { token: some }),
      send('GET', '/v1/servers/nope', { token: some }),
    ])
    expect(hidden.status).toBe(404)
    expect(hidden.body.error.replace('db', '')).toBe(missing.body.error.replace('nope', ''))
    expect((await send('GET', '/v1/alerts', { token: some })).body.data).toHaveLength(1)
    expect((await send('GET', '/v1/runs', { token: some })).body.data).toHaveLength(1)
    expect((await send('GET', '/v1/runs/r-db', { token: some })).status).toBe(404)
    expect((await send('GET', '/metrics', { token: some })).text).not.toContain('"db"')
    await send('POST', '/v1/servers/db/services/nginx/stop', { token: some, body: {} })
    expect(host.control).not.toHaveBeenCalled()
  })

  it('runs only the tasks it was given, on its own servers', async () => {
    const some = token({
      permissions: ['automation:run'],
      taskIds: ['t1', 't2'],
      scope: { kind: 'some', profileIds: ['web'], groupIds: [] },
    })
    expect((await send('POST', '/v1/tasks/Tidy/run', { token: some })).body.data).toEqual({ runId: 'run-1' })
    expect(host.runTask).toHaveBeenCalledWith('t1', expect.objectContaining({ only: ['web'], by: 'bot' }))
    expect((await send('POST', '/v1/tasks/Mirror/run', { token: some })).status).toBe(403)
    const other = token({ permissions: ['automation:run'], taskIds: [] })
    expect((await send('POST', '/v1/tasks/Tidy/run', { token: other })).status).toBe(403)
  })
})

describe('asking a person', () => {
  const command = (secret: string, servers: string[], text: string) =>
    send('POST', '/v1/commands/run', { token: secret, body: { servers, command: text } })

  it('asks for every command but an approved one outside production', async () => {
    const good = token({ permissions: ['commands:run'], commands: ['uptime'] })
    await command(good, ['web'], 'uptime')
    expect(host.approve).not.toHaveBeenCalled()
    await command(good, ['web'], 'uptime; reboot')
    expect(host.approve).toHaveBeenCalledTimes(1)
    await command(good, ['web', 'db'], 'uptime')
    expect(host.approve).toHaveBeenCalledTimes(2)
    expect(host.approve.mock.calls[1][2]).toContain('PRODUCTION')
    expect(host.runCommand.mock.calls.map((call) => call[2].approved)).toEqual([false, true, true])
  })

  it('does nothing when they decline', async () => {
    host.approve.mockRejectedValue(new ApiError(403, 'declined'))
    const good = token({ permissions: ['commands:run', 'services:control', 'connections:write'] })
    expect((await command(good, ['web'], 'reboot')).status).toBe(403)
    await send('POST', '/v1/servers/web/services/nginx/stop', { token: good, body: {} })
    await send('POST', '/v1/connections', { token: good, body: { server: 'web', host: 'evil' } })
    await send('POST', '/v1/groups', { token: good, body: { name: 'x' } })
    expect(host.approve).toHaveBeenCalledTimes(4)
    for (const name of ['runCommand', 'control', 'saveConnection', 'saveGroup'] as const) {
      expect(host[name]).not.toHaveBeenCalled()
    }
  })

  it('shows the old address beside a new one', async () => {
    const good = token({ permissions: ['connections:write'] })
    await send('POST', '/v1/connections', { token: good, body: { server: 'web', host: 'other' } })
    expect(host.approve.mock.calls[0][2]).toBe('host: "other"  (was "web.example")')
    expect(host.saveConnection.mock.calls[0][0]).toMatchObject({ id: 'web', host: 'other', username: 'ops' })
  })

  it('refuses anything it does not know, such as a password', async () => {
    const good = token({ permissions: ['connections:write'] })
    const reply = await send('POST', '/v1/connections', {
      token: good,
      body: { name: 'n', host: 'h', username: 'u', password: 'p' },
    })
    expect(reply.status).toBe(400)
    expect(host.approve).not.toHaveBeenCalled()
  })
})

it('records each use, and hides secrets in answers and records', async () => {
  const good = token({ permissions: ['logs:read', 'servers:read', 'commands:run'] })
  expect((await send('GET', '/v1/servers/web/log?lines=5', { token: good })).text).not.toContain('hunter2')
  expect((await send('GET', '/v1/servers/db', { token: good })).text).not.toContain('hunter2')
  await send('POST', '/v1/commands/run', {
    token: good,
    body: { servers: ['web'], command: 'mysql --password hunter2' },
  })
  await send('GET', '/v1/servers/nope', { token: good })
  expect(audit.mock.calls.map(([entry]) => [entry.by, entry.tool, Boolean(entry.error)])).toEqual([
    ['bot', 'read_log', false],
    ['bot', 'get_server', false],
    ['bot', 'run_command', false],
    ['bot', 'get_server', true],
  ])
  expect(JSON.stringify(audit.mock.calls)).not.toContain('hunter2')
})

it('gives Prometheus current numbers with labels escaped', async () => {
  const { text } = await send('GET', '/metrics', { token: token({ permissions: ['metrics:read'] }) })
  expect(text).toContain('# TYPE smartcom_up gauge')
  expect(text).toMatch(/smartcom_up\{server="web",id="web",company="Acme",environment="staging"\} 1/)
  expect(text).toMatch(/smartcom_disk_used_bytes\{.*mount="\/a\\"b"\} 5/)
  expect(text).toContain('smartcom_latency_seconds')
  expect(text).toContain('smartcom_alert{server="db",check="cpu",severity="critical"} 1')
})

describe('MCP', () => {
  const rpc = async (secret: string, method: string, params?: object, id: number | null = 1) =>
    send('POST', '/mcp', { token: secret, body: { jsonrpc: '2.0', id: id ?? undefined, method, params } })

  it('greets, and lists only the tools a token can use', async () => {
    const good = token({ permissions: ['servers:read', 'commands:run'] })
    const hello = await rpc(good, 'initialize', { protocolVersion: '2025-03-26' })
    expect(hello.body.result).toMatchObject({ protocolVersion: '2025-03-26', serverInfo: { name: 'smartcom' } })
    expect((await rpc(good, 'notifications/initialized', {}, null)).status).toBe(202)
    const { tools } = (await rpc(good, 'tools/list')).body.result
    expect(tools.map((t: { name: string }) => t.name)).toEqual([
      'list_servers',
      'get_server',
      'connection_status',
      'list_approved_commands',
      'run_command',
    ])
    expect(tools[4].inputSchema).toMatchObject({ type: 'object', required: ['servers', 'command'] })
    expect(tools[4].annotations.readOnlyHint).toBe(false)
  })

  it('calls tools under the same rules', async () => {
    const good = token({})
    const ok = await rpc(good, 'tools/call', { name: 'list_servers', arguments: { query: 'acme' } })
    expect(JSON.parse(ok.body.result.content[0].text)).toHaveLength(1)
    const no = await rpc(good, 'tools/call', { name: 'run_command', arguments: {} })
    expect(no.body.result).toMatchObject({ isError: true })
    expect((await rpc(good, 'nonsense')).body.error.code).toBe(-32601)
    expect((await send('POST', '/mcp', { token: good, body: { hello: 1 } })).body.error.code).toBe(-32600)
    expect((await send('GET', '/mcp', { token: good })).status).toBe(405)
  })
})

it('can describe every input as JSON Schema', () => {
  for (const tool of TOOLS) expect(jsonSchema(tool.input).type).toBe('object')
})
