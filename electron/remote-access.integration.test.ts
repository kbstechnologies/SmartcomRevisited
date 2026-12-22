import { execFile } from 'child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import net from 'net'
import { tmpdir } from 'os'
import { join } from 'path'
import { promisify } from 'util'
import { Client } from 'ssh2'
import type { Duplex } from 'stream'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Tunnel } from '../src/shared/access'
import { ProfileSchema, type Profile } from '../src/shared/types'
import type { KnownHostKey } from './host-keys'
import { Tunnels } from './tunnels'
import { hostEntry, VsCodeRemote } from './vscode-remote'

/** Against the test containers: `npm run testserver:up`. */
let client: Client
let available = false

beforeAll(async () => {
  client = new Client()
  available = await new Promise<boolean>((resolve) => {
    client.once('ready', () => resolve(true)).once('error', () => resolve(false))
    client.connect({ host: '127.0.0.1', port: 2222, username: 'testuser', password: 'testpass' })
  })
  if (!available && process.env.SMARTCOM_SSH_TESTS === '1') throw new Error('No test server')
})
afterAll(() => void client.end())

const banner = (port: number): Promise<string> =>
  new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1')
    socket.once('data', (data) => {
      resolve(data.toString())
      socket.destroy()
    })
    socket.once('error', reject)
    socket.once('close', () => reject(new Error('closed')))
  })

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const probe = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as net.AddressInfo
      probe.close(() => resolve(port))
    })
  })

describe('tunnels', () => {
  let saved: Array<Tunnel & { id: string }>
  let tunnels: Tunnels
  beforeEach(() => {
    saved = []
    tunnels = new Tunnels({
      read: () => saved,
      write: (next) => void (saved = next),
      withClient: (_id, work) => work(client),
      onChange: () => undefined,
    })
  })
  afterEach(() => tunnels.closeAll())

  it('carries a port, and lets it go when closed', async (ctx) => {
    if (!available) ctx.skip()
    const localPort = await freePort()
    tunnels.save({ name: 'ssh', profileId: 'p', localPort, remoteHost: '127.0.0.1', remotePort: 22 })
    const { id } = saved[0]
    await tunnels.start(id)
    expect(tunnels.list()[0].open).toBe(true)
    expect(await banner(localPort)).toMatch(/^SSH-2\.0/)
    tunnels.close(id)
    expect(tunnels.list()[0].open).toBe(false)
    await expect(banner(localPort)).rejects.toThrow()
  })

  it('says what went wrong', async (ctx) => {
    if (!available) ctx.skip()
    const busy = net.createServer().listen(0, '127.0.0.1')
    await new Promise((resolve) => busy.once('listening', resolve))
    const { port } = busy.address() as net.AddressInfo
    tunnels.save({ name: 'a', profileId: 'p', localPort: port, remoteHost: '127.0.0.1', remotePort: 22 })
    await expect(tunnels.start(saved[0].id)).rejects.toThrow('used by another program')
    busy.close()

    const localPort = await freePort()
    tunnels.save({ name: 'b', profileId: 'p', localPort, remoteHost: '127.0.0.1', remotePort: 9 })
    await tunnels.start(saved[1].id)
    await expect(banner(localPort)).rejects.toThrow()
    expect(tunnels.list()[1].error).toContain('could not reach 127.0.0.1:9')
  })
})

describe('VS Code', () => {
  let dir: string
  let keys: KnownHostKey[]
  let remote: VsCodeRemote
  const launch = vi.fn(async () => undefined)
  const confirm = vi.fn(async () => true)
  const inner: Profile = {
    ...ProfileSchema.parse({
      name: 'Inner box',
      host: '10.9.9.9',
      username: 'testuser',
      authMethod: 'password',
      route: { kind: 'jump', hops: ['b'] },
    }),
    id: 'abcdef123',
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'smartcom-vscode-'))
    keys = []
    launch.mockClear()
    confirm.mockReset().mockResolvedValue(true)
    remote = new VsCodeRemote({
      sshDir: dir,
      hostKeys: () => keys,
      launch,
      confirm,
      openRoute: async (profile) => ({
        hostId: profile === inner ? 'inner-id' : profile.host,
        sock:
          profile === inner
            ? await new Promise<Duplex>((resolve, reject) =>
                client.forwardOut('127.0.0.1', 0, '127.0.0.1', 22, (error, stream) =>
                  error ? reject(error) : resolve(stream)
                )
              )
            : undefined,
        close: () => undefined,
      }),
    })
  })
  afterEach(() => {
    remote.closeAll()
    rmSync(dir, { recursive: true, force: true })
  })

  it('gives OpenSSH a way through the route, with the host key it must find', async (ctx) => {
    if (!available) ctx.skip()
    await expect(remote.open(inner, undefined)).rejects.toThrow('confirm its host key')
    expect(launch).not.toHaveBeenCalled()

    // The key as the app would have saved it on the first connection.
    const key = await new Promise<Buffer>((resolve, reject) => {
      const probe = new Client()
      probe.once('error', reject)
      probe.connect({
        host: '127.0.0.1',
        port: 2222,
        username: 'x',
        hostVerifier: (found: Buffer) => {
          resolve(found)
          return false
        },
      })
      probe.on('error', () => undefined)
    })
    const type = key.subarray(4, 4 + key.readUInt32BE(0)).toString()
    keys = [{ hostId: 'inner-id', type, key: key.toString('base64'), fingerprint: '', addedAt: '' }]

    const { alias } = await remote.open(inner, '/srv/app')
    expect(alias).toBe('smartcom-inner-box-abcdef')
    expect(launch).toHaveBeenCalledWith(['--remote', `ssh-remote+${alias}`, '/srv/app'])

    // OpenSSH itself reads the file, goes through, and accepts that host key.
    const ssh = (known: string) =>
      promisify(execFile)(
        'ssh',
        [
          ...['-F', join(dir, 'smartcom_config'), '-v', '-o', 'BatchMode=yes'],
          ...['-o', `UserKnownHostsFile="${known.replace(/\\/g, '/')}"`, '-o', `HostKeyAlgorithms=${type}`],
          ...[alias, 'true'],
        ],
        { timeout: 20_000 }
      ).then(
        () => '',
        (error: { stderr: string }) => error.stderr
      )
    const log = await ssh(join(dir, 'smartcom_known_hosts'))
    expect(log).toMatch(/is known and matches/)
    expect(log).toMatch(/Permission denied/) // No password was handed over.

    const wrong = join(dir, 'wrong')
    writeFileSync(wrong, '')
    expect(await ssh(wrong)).toMatch(/Host key verification failed/)
  }, 60_000)

  it('adds one line to the config, once, and only when agreed', async () => {
    const direct: Profile = { ...inner, route: { kind: 'direct' }, host: 'web.example' } as Profile
    const own = 'Host mine\r\n  User me\r\n'
    writeFileSync(join(dir, 'config'), own)
    confirm.mockResolvedValueOnce(false)
    await expect(remote.open(direct, undefined)).rejects.toThrow('Cancelled')
    expect(readFileSync(join(dir, 'config'), 'utf8')).toBe(own)

    await remote.open(direct, undefined)
    await remote.open({ ...direct, id: 'other-id', name: 'Two' }, undefined)
    await remote.open(direct, undefined)
    expect(readFileSync(join(dir, 'config'), 'utf8')).toBe(`Include smartcom_config\r\n\r\n${own}`)
    expect(confirm).toHaveBeenCalledTimes(2)
    const written = readFileSync(join(dir, 'smartcom_config'), 'utf8')
    expect(written.match(/^Host /gm)).toHaveLength(2)
    expect(written).not.toContain('StrictHostKeyChecking no')
  })

  it('refuses values that could add settings of their own', () => {
    const entry = { alias: 'a', host: 'h', port: 22, user: 'u', known: false }
    expect(() => hostEntry({ ...entry, user: 'u\n  ProxyCommand evil' })).toThrow()
    expect(() => hostEntry({ ...entry, host: 'h -oX' })).toThrow()
    expect(() => hostEntry({ ...entry, identityFile: 'k"\nProxyCommand x' })).toThrow()
  })
})
