import { mkdtempSync, rmSync } from 'fs'
import net, { type AddressInfo } from 'net'
import { tmpdir } from 'os'
import { join } from 'path'
import { Server, utils, type AuthContext, type Connection } from 'ssh2'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('./keychain', () => ({
  keytar: {
    getPassword: vi.fn(async (_service: string, account: string) =>
      account.endsWith(':password') ? 'testpass' : null
    ),
  },
}))

import { MacroSchema, ProfileSchema, type Profile } from '../src/shared/types'
import { HostKeyStore } from './host-keys'
import { SSHManager, type AuthPrompt } from './ssh-manager'

/**
 * How connections are made: sign-in questions and jump hosts, against small
 * SSH servers run inside the test. The last test uses the containers in
 * ../test-server, and is skipped when they are not running.
 */
const hostKey = utils.generateKeyPairSync('ed25519').private
const directory = mkdtempSync(join(tmpdir(), 'smartcom-connect-'))
const servers: Server[] = []
let count = 0
let manager: SSHManager
let store: HostKeyStore
let profiles: Map<string, Profile>
let ask: ReturnType<typeof vi.fn<Parameters<AuthPrompt>, ReturnType<AuthPrompt>>>

const listen = async (
  authenticate: (context: AuthContext) => void,
  onReady?: (connection: Connection) => void
): Promise<number> => {
  const server = new Server({ hostKeys: [hostKey] }, (connection) => {
    connection.on('error', () => undefined)
    connection.on('authentication', authenticate)
    connection.on('ready', () => onReady?.(connection))
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return (server.address() as AddressInfo).port
}

const profile = (id: string, port: number, extra: Record<string, unknown> = {}): Profile => {
  const made = ProfileSchema.parse({
    id,
    name: id,
    host: '127.0.0.1',
    port,
    username: 'testuser',
    authMethod: 'password',
    ...extra,
  })
  profiles.set(id, made)
  return made
}

const acceptPassword = (context: AuthContext) =>
  context.method === 'password' && context.password === 'testpass'
    ? context.accept()
    : context.reject(['password'])

/** A jump host: passes forwarded connections on, and records where to. */
const bastion = (reached: string[]) =>
  listen(acceptPassword, (connection) => {
    connection.on('tcpip', (accept, reject, info) => {
      reached.push(`${info.destIP}:${info.destPort}`)
      const socket = net.connect(info.destPort, info.destIP)
      socket.on('error', () => undefined)
      socket.once('connect', () => {
        const stream = accept()
        stream.on('error', () => undefined)
        stream.pipe(socket)
        socket.on('data', (data) => stream.write(data))
        // As OpenSSH does: say there is no more, then wait for the other side.
        socket.on('close', () => (stream as unknown as { eof: () => void }).eof())
      })
      socket.once('error', () => reject())
    })
  })

beforeEach(() => {
  profiles = new Map()
  ask = vi.fn<Parameters<AuthPrompt>, ReturnType<AuthPrompt>>(async () => ['123456'])
  store = new HostKeyStore(join(directory, `keys-${count++}.json`))
  manager = new SSHManager(directory)
  manager.setHostKeys(store, async () => true)
  manager.setAuthPrompt(ask)
  manager.setRoutes({
    getProfile: (id) => profiles.get(id) ?? null,
    openSsm: async () => {
      throw new Error('no AWS here')
    },
  })
})
afterEach(() => {
  manager.shutdown()
  servers.splice(0).forEach((server) => server.close())
})
afterAll(() => rmSync(directory, { recursive: true, force: true }))

describe('sign-in questions', () => {
  it('answers a second factor after the password is accepted', async () => {
    const port = await listen((context) => {
      if (context.method === 'password') return context.reject(['keyboard-interactive'], true)
      if (context.method !== 'keyboard-interactive') return context.reject(['password'])
      context.prompt([{ prompt: 'Passcode or option (1-2): ', echo: true }], 'Duo', 'Push', (a) =>
        a[0] === '123456' ? context.accept() : context.reject()
      )
    })
    expect(await manager.testConnection(profile('duo', port))).toEqual({ success: true })
    expect(ask).toHaveBeenCalledTimes(1)
    expect(ask.mock.calls[0][0]).toEqual({
      title: 'Duo',
      message: 'Push',
      prompts: [{ label: 'Passcode or option (1-2):', secret: false }],
    })
  })

  it('gives a stored password to a server that only asks questions', async () => {
    const port = await listen((context) => {
      if (context.method !== 'keyboard-interactive') return context.reject(['keyboard-interactive'])
      context.prompt([{ prompt: 'Password: ', echo: false }], (answers) =>
        answers[0] === 'testpass' ? context.accept() : context.reject()
      )
    })
    expect(await manager.testConnection(profile('appliance', port))).toEqual({ success: true })
    expect(ask).not.toHaveBeenCalled()
  })

  it('never sends a rejected password a second time', async () => {
    const attempts: string[] = []
    const port = await listen((context) => {
      if (context.method === 'password') attempts.push(context.password)
      if (context.method !== 'keyboard-interactive') {
        return context.reject(['password', 'keyboard-interactive'])
      }
      context.prompt([{ prompt: 'Password: ', echo: false }], (answers) => {
        attempts.push(answers[0])
        context.reject(['password', 'keyboard-interactive'])
      })
    })
    ask.mockResolvedValue(null)
    const result = await manager.testConnection(profile('wrong', port))
    expect(result.error).toBe('Sign-in was cancelled')
    expect(attempts).toEqual(['testpass'])
  })
})

describe('jump hosts', () => {
  it('goes through each hop in order, checking every identity', async () => {
    const [first, second]: string[][] = [[], []]
    const target = await listen(acceptPassword)
    const b = await bastion(second)
    const a = await bastion(first)
    profile('a', a)
    profile('b', b)
    const result = await manager.testConnection(
      profile('target', target, { route: { kind: 'jump', hops: ['a', 'b'] } })
    )
    expect(result).toEqual({ success: true })
    expect(first).toEqual([`127.0.0.1:${b}`])
    expect(second).toEqual([`127.0.0.1:${target}`])
    const via = `[127.0.0.1]:${b} via [127.0.0.1]:${a}`
    expect(store.list().map((key) => key.hostId)).toEqual([
      `[127.0.0.1]:${a}`,
      via,
      `[127.0.0.1]:${target} via ${via}`,
    ])
  })

  it('refuses a missing hop, a loop and an unreadable route rather than going direct', async () => {
    let reached = 0
    const target = await listen((context) => {
      reached++
      acceptPassword(context)
    })
    const test = async (id: string, route: unknown) =>
      (await manager.testConnection(profile(id, target, { route }))).error

    expect(await test('x', { kind: 'jump', hops: ['gone'] })).toMatch(/no longer exists/)
    expect(await test('y', { kind: 'jump', hops: ['y'] })).toMatch(/leads back to itself/)
    expect(await test('z', { kind: 'unsupported' })).toMatch(/does not understand/)
    expect(reached).toBe(0)
  })

  it('names the jump host when it is the one that fails', async () => {
    const port = await listen((context) => context.reject(['password']))
    profile('a', port)
    ask.mockResolvedValue(null)
    const result = await manager.testConnection(
      profile('target', 1, { route: { kind: 'jump', hops: ['a'] } })
    )
    expect(result.error).toMatch(/^Jump host "a": All configured authentication methods failed/)
  })
})

describe('losing the connection', () => {
  /** A server with a shell that can be dropped, or can say goodbye. */
  const shellServer = async (allow = () => true) => {
    const live: Connection[] = []
    const shells: Array<{ typed: string; exit: () => void }> = []
    const port = await listen(
      (context) => (allow() ? acceptPassword(context) : context.reject(['password'])),
      (connection) => {
        live.push(connection)
        connection.on('session', (accept) => {
          const session = accept()
          session.on('pty', (ok) => ok?.())
          session.on('shell', (ok) => {
            const stream = ok()
            const shell = {
              typed: '',
              exit: () => {
                stream.exit(0)
                stream.end()
              },
            }
            stream.on('data', (data: Buffer) => (shell.typed += data))
            stream.on('error', () => undefined)
            shells.push(shell)
          })
        })
      }
    )
    const drop = () => (live.at(-1) as unknown as { _sock: net.Socket })._sock.destroy()
    return { port, shells, drop }
  }
  const open = async (port: number) => {
    const ready = vi.fn()
    manager.on('session-ready', ready)
    const id = await manager.createSession(profile('host', port))
    await vi.waitFor(() => expect(ready).toHaveBeenCalled())
    return { id, ready }
  }

  beforeEach(() => manager.setAutoReconnect(() => true))

  it('reopens in the same tab, without repeating the startup script', async () => {
    const { port, shells, drop } = await shellServer()
    const { id, ready } = await open(port)
    drop()
    await vi.waitFor(() => expect(manager.getSession(id)?.status).toBe('connecting'))
    await vi.waitFor(() => expect(shells).toHaveLength(2), 6000)
    await vi.waitFor(() => expect(manager.sendToSession(id, 'x')).toBe(true))
    expect(ready).toHaveBeenCalledTimes(1)
  }, 10_000)

  it('notices a server lost behind a jump host', async () => {
    const { port, shells, drop } = await shellServer()
    profile('jump', await bastion([]))
    const ready = vi.fn()
    manager.on('session-ready', ready)
    const id = await manager.createSession(
      profile('inner', port, { route: { kind: 'jump', hops: ['jump'] } })
    )
    await vi.waitFor(() => expect(ready).toHaveBeenCalled())
    drop()
    await vi.waitFor(() => expect(manager.getSession(id)?.status).toBe('connecting'))
    await vi.waitFor(() => expect(shells).toHaveLength(2), 6000)
  }, 10_000)

  it('stops a running button instead of finishing it in the new shell', async () => {
    const { port, shells, drop } = await shellServer()
    const { id } = await open(port)
    const run = manager.runMacro(
      id,
      MacroSchema.parse({
        setId: 's',
        name: 'Two parts',
        steps: [
          { type: 'send', text: 'first', appendEnter: true },
          { type: 'delay', delayMs: 2500 },
          { type: 'send', text: 'second', appendEnter: true },
        ],
      })
    )
    await vi.waitFor(() => expect(shells[0].typed).toContain('first'))
    drop()
    expect((await run).error).toMatch(/cancelled/)
    await vi.waitFor(() => expect(shells).toHaveLength(2), 6000)
    await new Promise((resolve) => setTimeout(resolve, 1500))
    expect(shells[1].typed).not.toContain('second')
  }, 12_000)

  it('treats logging out as the end', async () => {
    const { port, shells } = await shellServer()
    const { id } = await open(port)
    shells[0].exit()
    await vi.waitFor(() => expect(manager.getSession(id)).toBeUndefined())
  })

  it('stops at a rejected sign-in, and can be reopened by hand', async () => {
    let allowed = true
    const { port, shells, drop } = await shellServer(() => allowed)
    const { id } = await open(port)
    allowed = false
    drop()
    await vi.waitFor(() => expect(manager.getSession(id)?.status).toBe('error'), 6000)
    expect(manager.getSession(id)?.error).toMatch(/Not reconnecting automatically/)
    allowed = true
    expect(manager.reconnectSession(id)).toBe(true)
    await vi.waitFor(() => expect(shells).toHaveLength(2))
  }, 10_000)
})

describe('against the test containers', () => {
  let reachable = false
  beforeAll(async () => {
    reachable = await new Promise<boolean>((resolve) => {
      const probe = net.connect(2222, '127.0.0.1')
      probe.setTimeout(2000, () => resolve(false))
      probe.once('error', () => resolve(false))
      probe.once('connect', () => {
        probe.destroy()
        resolve(true)
      })
    })
  })

  it('opens a terminal and browses files on a host only the jump host can name', async (ctx) => {
    if (!reachable && process.env.SMARTCOM_SSH_TESTS !== '1') ctx.skip()
    profile('jump', 2222)
    const statuses: string[] = []
    manager.on('session-status', (_id, status, error) => statuses.push(error ?? status))
    const ready = new Promise((resolve) => manager.once('session-ready', resolve))
    const id = await manager.createSession(
      profile('inner', 22, { host: 'smartcom-test-2', route: { kind: 'jump', hops: ['jump'] } })
    )
    await Promise.race([
      ready,
      vi.waitFor(() => expect(statuses.at(-1)).toMatch(/./), 15_000).then(() => ready),
    ])
    const listing = await manager.listRemoteDirectory(id, '/etc')
    expect(listing.entries.some((entry) => entry.name === 'ssh')).toBe(true)
    manager.closeSession(id)
    expect(manager.getSession(id)).toBeUndefined()
  }, 20_000)
})
